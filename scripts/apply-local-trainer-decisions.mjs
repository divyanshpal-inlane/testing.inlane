// Explicit LOCAL-only application. No Supabase CLI link/push/deploy commands.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadEnv } from "vite";

if (process.argv.slice(2).some((arg) => arg !== "--apply"))
  throw Error(
    "Unsupported option. Only --apply installs the base learner-decision schema; decision messaging has been removed.",
  );

const env = loadEnv("development", process.cwd(), "");
const url = new URL(env.VITE_SUPABASE_URL);
if (
  !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
  url.port !== "54321"
)
  throw Error(
    "STOP: development API is not the expected local Supabase instance",
  );
const db = "supabase_db_csnzgfzxnscumvjefpon";
const inspect = (name) =>
  JSON.parse(
    execFileSync("docker", ["inspect", name], { encoding: "utf8" }),
  )[0];
if (
  !inspect(db).NetworkSettings.Ports["5432/tcp"]?.some(
    (p) => p.HostPort === "54322",
  )
)
  throw Error("STOP: expected local DB port binding is absent");
const runtime = inspect("supabase_edge_runtime_csnzgfzxnscumvjefpon");
const runtimeEnv = Object.fromEntries(
  runtime.Config.Env.map((s) => {
    const n = s.indexOf("=");
    return [s.slice(0, n), s.slice(n + 1)];
  }),
);
if (
  runtimeEnv.SUPABASE_URL !== "http://kong:8000" ||
  runtimeEnv.TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS !== "true"
)
  throw Error(
    "STOP: runtime is not verified local with notifications disabled",
  );
console.log(
  `Verified LOCAL development API ${url.origin}, DB container ${db}, notifications disabled.`,
);
if (!process.argv.includes("--apply")) {
  console.log(
    "Verification only. Use --apply for the local-only base decision migration.",
  );
} else {
  const exists = execFileSync(
    "docker",
    [
      "exec",
      db,
      "psql",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-At",
      "-c",
      "SELECT to_regclass('public.trainer_reallocation_decision') IS NOT NULL;",
    ],
    { encoding: "utf8" },
  ).trim();
  if (exists === "t")
    throw Error(
      "Decision schema already exists; refusing blind reapplication.",
    );
  const dir = mkdtempSync(
    path.join(tmpdir(), "trainer-local-before-decisions-"),
  );
  const file = path.join(dir, "local-db.dump");
  const fd = openSync(file, "w");
  try {
    execFileSync(
      "docker",
      ["exec", db, "pg_dump", "-U", "postgres", "-d", "postgres", "-Fc"],
      { stdio: ["ignore", fd, "pipe"] },
    );
  } finally {
    closeSync(fd);
  }
  console.log("Local database backup:", file);
  const sql = readFileSync(
    new URL(
      "../supabase/migrations/20261009_100000_trainer_learner_decisions.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const result = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      db,
      "psql",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    { input: sql, encoding: "utf8" },
  );
  if (result.status !== 0) throw Error(result.stderr);
  console.log(result.stdout.trim());
  console.log(
    "Applied learner decision schema to LOCAL DB only. No learner/class data seeded or updated.",
  );
}
