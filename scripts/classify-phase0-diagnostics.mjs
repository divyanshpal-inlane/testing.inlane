// Read-only attribution aid. Counts and changed-line proximity are NOT ownership.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";

const option = (name, fallback) =>
  process.argv
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.slice(name.length + 3) ?? fallback;
const dir = option("output-dir", join(tmpdir(), "phase0-followup-start"));
mkdirSync(dir, { recursive: true });
const hashes = {};
function snapshot(p) {
  for (const e of readdirSync(p, { withFileTypes: true })) {
    if (["node_modules", ".git", "dist"].includes(e.name)) continue;
    const f = `${p}/${e.name}`;
    if (e.isDirectory()) snapshot(f);
    else if (/\.(tsx?|jsx?|mjs|sql|md|json)$/.test(f))
      hashes[f] = createHash("sha256").update(readFileSync(f)).digest("hex");
  }
}
if (process.argv.includes("--snapshot")) {
  for (const p of ["src", "scripts", "tests", "supabase", "docs"]) snapshot(p);
  hashes["package.json"] = createHash("sha256")
    .update(readFileSync("package.json"))
    .digest("hex");
  writeFileSync(join(dir, "hashes.json"), JSON.stringify(hashes));
  writeFileSync(
    join(dir, "index.sha256"),
    createHash("sha256")
      .update(
        spawnSync("git", ["diff", "--cached", "--binary"], {
          maxBuffer: 64 * 1024 * 1024,
        }).stdout,
      )
      .digest("hex"),
  );
}
const own = new Set(
  [
    ...readFileSync("scripts/verify-phase0-local.mjs", "utf8").matchAll(
      /"(src\/[^"\s]+\.[jt]sx?)"/g,
    ),
  ].map((m) => m[1]),
);
const log = option("log", join(tmpdir(), "phase0-current-verification.log"));
const text = readFileSync(log, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
let file = "";
const lint = [],
  types = [];
for (const l of text.split(/\r?\n/)) {
  if (/^[A-Z]:\\.*\.(tsx?|jsx?)$/.test(l))
    file = l.replaceAll("\\", "/").split("/inlane-web-app/")[1];
  const m = l.match(/^\s+(\d+):(\d+)\s+error\s+(.+?)\s{2,}(\S+)\s*$/);
  if (m) lint.push({ file, line: +m[1], message: m[3], rule: m[4] });
  const t = l.match(/^(src\/.*?)\((\d+),(\d+)\): error TS(\d+): (.*)/);
  if (t) types.push({ file: t[1], line: +t[2], code: +t[4], message: t[5] });
}
const counts = (xs, key) =>
  Object.fromEntries(
    [
      ...xs.reduce(
        (m, d) => m.set(d[key], (m.get(d[key]) || 0) + 1),
        new Map(),
      ),
    ].sort((a, b) => b[1] - a[1]),
  );
const ranges = new Map();
for (const f of own) {
  const baseline = spawnSync("git", ["show", `:${f}`], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  const diff = spawnSync("git", ["diff", "--unified=0", "--", f], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  }).stdout;
  ranges.set(
    f,
    baseline.status !== 0
      ? [[1, Infinity]]
      : [...diff.matchAll(/^@@ .*\+(\d+)(?:,(\d+))? @@/gm)].map((m) => [
          +m[1],
          +m[1] + +(m[2] ?? 1) - 1,
        ]),
  );
}
const inEdit = (d) =>
  (ranges.get(d.file) ?? []).some(([a, b]) => d.line >= a && d.line <= b);
console.log(
  "Recorded post-format/fix lint:",
  lint.length,
  counts(lint, "rule"),
);
console.log("Recorded CLI type errors:", types.length, counts(types, "code"));
console.log("Outside Phase 0 inventory:", {
  lint: lint.filter((d) => !own.has(d.file)).length,
  types: types.filter((d) => !own.has(d.file)).length,
});
console.log(
  "Phase 0 file lint:",
  counts(
    lint.filter((d) => own.has(d.file)),
    "file",
  ),
);
console.log(
  "Phase 0 file types:",
  counts(
    types.filter((d) => own.has(d.file)),
    "file",
  ),
);
for (const d of [...lint, ...types].filter(inEdit))
  console.log(
    `CHANGED-LINE candidate ${d.file}:${d.line}: ${d.rule ?? `TS${d.code}`} ${d.message}`,
  );

// Recompute exact current-source lint positions (the historical pipeline had
// temporarily formatted unrelated files, then restored them).
const eslint = new ESLint({ fix: false });
const currentLint = [];
for (const f of own) {
  for (const m of (await eslint.lintFiles(f))[0].messages.filter(
    (m) => m.severity === 2,
  )) {
    const d = { file: f, line: m.line, rule: m.ruleId, message: m.message };
    if (inEdit(d)) currentLint.push(d);
  }
}
console.log("CURRENT changed-line lint candidates:");
for (const d of currentLint)
  console.log(`${d.file}:${d.line}: ${d.rule} ${d.message}`);
const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(
  config.config,
  ts.sys,
  process.cwd(),
);
const program = ts.createProgram({
  rootNames: parsed.fileNames,
  options: { ...parsed.options, incremental: false },
  projectReferences: parsed.projectReferences,
});
const currentTypes = ts.getPreEmitDiagnostics(program).map((d) => ({
  file: d.file?.fileName.replaceAll("\\", "/").split("/inlane-web-app/").pop(),
  line:
    d.file && d.start != null
      ? d.file.getLineAndCharacterOfPosition(d.start).line + 1
      : 0,
  code: d.code,
  message: ts.flattenDiagnosticMessageText(d.messageText, " "),
}));
console.log("CURRENT compiler diagnostics:", currentTypes.length);
console.log("CURRENT changed-line type candidates:");
for (const d of currentTypes.filter(inEdit))
  console.log(`${d.file}:${d.line}: TS${d.code} ${d.message}`);
writeFileSync(
  join(dir, "classification.json"),
  JSON.stringify(
    {
      lint,
      types,
      currentLint,
      currentTypes,
      counts: { lint: counts(lint, "rule"), types: counts(types, "code") },
      caveat:
        "Changed-line proximity is a review candidate; staged index excludes pre-existing unstaged work.",
    },
    null,
    2,
  ),
);
