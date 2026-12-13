// Run the required lint -> type-check -> build order without formatting away
// other people's pending work or baking real environment credentials into dist.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

if (!process.versions.node.startsWith("22."))
  throw new Error("Use the project's Node 22 runtime for verification.");
const ownFiles = new Set([
  "package.json",
  "src/components/admin/InstructorAnalytics.tsx",
  "src/components/instructor/ScheduleList.tsx",
  "src/components/lesson/CreateSchedule.tsx",
  "src/components/lesson/RescheduleConfirmationSheet.tsx",
  "src/components/lesson/RescheduleSelector.tsx",
  "src/hooks/useSalesData.ts",
  "src/lib/sales-dashboard/availability.ts",
  "src/lib/sales-dashboard/conflict.ts",
  "src/lib/trainer-reallocation/rules.ts",
  "src/lib/trainer-reallocation/types.ts",
  "src/queries/instructorEarnings.ts",
  "src/queries/instructorMatrix.ts",
  "src/queries/leave.ts",
  "src/queries/noShow.ts",
  "src/queries/preferences.ts",
  "src/routes/admin/InstructorLessonLog.tsx",
  "src/routes/admin/LeaveManagement.tsx",
  "src/routes/admin/LessonsDashboard.tsx",
  "src/routes/admin/schedules.tsx",
  "src/routes/schedule.tsx",
  "src/types/database.types.ts",
  "src/utils/scheduleConflict.ts",
  "src/components/scheduling/ScheduleChangeReason.tsx",
  "src/components/scheduling/ScheduleOperationsHealth.tsx",
  "src/constants/cancelReasons.ts",
  "src/constants/scheduleStatus.ts",
  "src/lib/scheduling/operations.ts",
  "supabase/functions/trainer-reallocation/types.generated.ts",
  "docs/phase0-implementation.md",
  "tests/phase0/ui-harness.tsx",
  "tests/phase0/auth-harness.tsx",
  "tests/phase0/workflows-harness.tsx",
  "tests/phase0/installed-workflows-harness.tsx",
]);
const backups = new Map();
function snapshot(dir = ".") {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (
      [
        ".git",
        "node_modules",
        "dist",
        ".vercel",
        "playwright-report",
        "test-results",
      ].includes(e.name)
    )
      continue;
    const path = `${dir}/${e.name}`.replace(/^\.\//, "");
    if (e.isDirectory()) snapshot(path);
    else if (
      /\.(js|jsx|ts|tsx|css|md|json)$/.test(path) &&
      (!ownFiles.has(path) || process.argv.includes("--preserve-all"))
    )
      backups.set(path, readFileSync(path));
  }
}
const hash = (value) => createHash("sha256").update(value).digest("hex");
const indexBefore = hash(
  spawnSync("git", ["diff", "--cached", "--binary"], {
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  }).stdout,
);
// Values are never printed or copied from .env into the child process. Only
// variable NAMES are inspected and replaced with dummy/local build-time values.
const env = { ...process.env };
for (const key of Object.keys(env))
  if (key.startsWith("VITE_")) env[key] = "local-test-only";
for (const f of readdirSync(".").filter((f) => /^\.env($|\.)/.test(f))) {
  for (const m of readFileSync(f, "utf8").matchAll(
    /^\s*(?:export\s+)?(VITE_[A-Za-z0-9_]+)\s*=/gm,
  ))
    env[m[1]] = "local-test-only";
}
Object.assign(env, {
  VITE_SUPABASE_URL: "http://127.0.0.1:54321",
  VITE_SUPABASE_KEY: "local-test-only",
  VITE_SUPABASE_ANON_KEY: "local-test-only",
  VITE_SUPABASE_SERVICE_ROLE_KEY: "local-test-only",
  VITE_BACKEND_API: "http://127.0.0.1:8080/v1",
  VITE_GO_AUTH_URL: "http://127.0.0.1:8080/v1",
  TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS: "true",
});
// The Author/nvm pnpm shim on this machine is broken. Use the installed pnpm
// CLI and the current Node binary, also for pnpm's nested package scripts.
const npmDir =
  process.platform === "win32" ? join(process.env.APPDATA, "npm") : null;
const cli = npmDir && join(npmDir, "node_modules/pnpm/bin/pnpm.mjs");
const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
const oldPath = env[pathKey] ?? "";
for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k];
env.PATH = [dirname(process.execPath), npmDir, oldPath]
  .filter(Boolean)
  .join(process.platform === "win32" ? ";" : ":");
function run(name) {
  console.log(`Local verification: pnpm run ${name}`);
  const useCli = cli && existsSync(cli);
  return (
    spawnSync(
      useCli ? process.execPath : "pnpm",
      useCli ? [cli, "run", name] : ["run", name],
      {
        stdio: "inherit",
        env,
      },
    ).status ?? 1
  );
}
snapshot();
let lint;
try {
  lint = run("lint");
} finally {
  let restored = 0;
  for (const [path, bytes] of backups) {
    if (!readFileSync(path).equals(bytes)) {
      writeFileSync(path, bytes);
      restored++;
    }
  }
  console.log(
    `Preserved unrelated pending files (${restored} formatter-only rewrites restored).`,
  );
  const indexAfter = hash(
    spawnSync("git", ["diff", "--cached", "--binary"], {
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
    }).stdout,
  );
  if (indexBefore !== indexAfter)
    throw new Error("STOP: staged work changed during verification");
}
// Report all three gates in order even when the existing repo lint is red.
const typed = run("type-check");
const built = run("build");
process.exitCode = lint || typed || built;
