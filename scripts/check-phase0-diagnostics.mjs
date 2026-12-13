// Read-only comparison against the preserved Git INDEX. This is a diagnostic
// aid, not proof of the pre-task worktree (it contained unstaged work as well).
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
const files = [
  ...new Set(
    [
      ...readFileSync("scripts/verify-phase0-local.mjs", "utf8").matchAll(
        /"(src\/[^"\s]+\.[jt]sx?)"/g,
      ),
    ].map((m) => m[1]),
  ),
];
const old = new Map();
for (const f of files) {
  const r = spawnSync("git", ["show", `:${f}`], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  old.set(f, r.status === 0 ? r.stdout : null);
}
const eslint = new ESLint({ fix: false });
let beforeLint = 0,
  afterLint = 0;
const lintDelta = [];
for (const f of files) {
  const current = (await eslint.lintFiles(f))[0].messages.filter(
    (m) => m.severity === 2,
  );
  const baseline =
    old.get(f) == null
      ? []
      : (await eslint.lintText(old.get(f), { filePath: f }))[0].messages.filter(
          (m) => m.severity === 2,
        );
  beforeLint += baseline.length;
  afterLint += current.length;
  const count = new Map();
  for (const m of baseline) {
    const k = `${m.ruleId}|${m.message}`;
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  for (const m of current) {
    const k = `${m.ruleId}|${m.message}`;
    if (count.get(k) > 0) count.set(k, count.get(k) - 1);
    else lintDelta.push(`${f}:${m.line}: ${m.ruleId} ${m.message}`);
  }
}
console.log(
  `Touched-file lint: indexed baseline ${beforeLint}; current ${afterLint}.`,
);
for (const d of lintDelta) console.log(`Additional lint diagnostic: ${d}`);
if (process.argv.includes("--lint-only"))
  process.exitCode = lintDelta.length ? 1 : 0;
else {
  const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    process.cwd(),
  );
  // In-memory createProgram has no tsconfig build-info path; incremental
  // otherwise invents TS5074, which is not a repository `tsc` diagnostic.
  parsed.options.incremental = false;
  const normalized = (f) => path.resolve(f).replaceAll("\\", "/").toLowerCase();
  const overlay = new Map([...old].map(([f, text]) => [normalized(f), text]));
  function diagnostics(baseline) {
    const host = ts.createCompilerHost(parsed.options);
    const read = host.readFile.bind(host),
      exists = host.fileExists.bind(host);
    if (baseline) {
      host.readFile = (f) =>
        overlay.has(normalized(f))
          ? (overlay.get(normalized(f)) ?? undefined)
          : read(f);
      host.fileExists = (f) =>
        overlay.has(normalized(f))
          ? overlay.get(normalized(f)) !== null
          : exists(f);
    }
    host.getSourceFile = (f, language) => {
      const text = host.readFile(f);
      return text === undefined
        ? undefined
        : ts.createSourceFile(f, text, language, true);
    };
    const roots = parsed.fileNames.filter(
      (f) =>
        !baseline ||
        !overlay.has(normalized(f)) ||
        overlay.get(normalized(f)) !== null,
    );
    return ts.getPreEmitDiagnostics(
      ts.createProgram(roots, parsed.options, host),
    );
  }
  const baseline = diagnostics(true),
    current = diagnostics(false);
  const counts = new Map();
  const key = (d) =>
    `${d.file ? path.relative(process.cwd(), d.file.fileName).replaceAll("\\", "/") : "config"}|TS${d.code}`;
  for (const d of baseline) counts.set(key(d), (counts.get(key(d)) ?? 0) + 1);
  const extras = new Map();
  for (const d of current) {
    const k = key(d);
    if (counts.get(k) > 0) counts.set(k, counts.get(k) - 1);
    else extras.set(k, (extras.get(k) ?? 0) + 1);
  }
  console.log(
    `Whole-program types: indexed overlay ${baseline.length}; current ${current.length}.`,
  );
  for (const [k, n] of extras)
    console.log(`Additional type diagnostic count: ${k}: +${n}`);
  console.log(
    "Counts do not establish every diagnostic's ownership; the full repo gates remain red.",
  );
  process.exitCode = lintDelta.length || extras.size ? 1 : 0;
}
