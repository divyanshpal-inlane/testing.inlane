// Fully mocked browser tests with LOCAL dummy credentials only. Never edits env
// files; always restores the development bundle after the test run.
import { spawnSync } from "node:child_process";

const run = (args, env = process.env) => {
  const r = spawnSync(process.execPath, args, { env, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`Command failed: ${args.join(" ")}`);
};
run(["scripts/apply-local-trainer-decisions.mjs"]); // Verification only, no DB writes.
const mockEnv = {
  ...process.env,
  VITE_SUPABASE_URL: "http://127.0.0.1:54321",
  VITE_SUPABASE_ANON_KEY: "local-test-dummy",
  VITE_SUPABASE_KEY: "local-test-dummy",
  VITE_SUPABASE_SERVICE_ROLE_KEY: "local-test-dummy",
  VITE_BACKEND_API: "http://127.0.0.1:1/local-go-disabled",
  VITE_GOOGLE_MAPS_API_KEY: "local-test-dummy",
};
try {
  run(["scripts/build-trainer-reallocation.mjs"]);
  run(
    ["node_modules/vite/bin/vite.js", "build", "--mode", "development"],
    mockEnv,
  );
  run(
    [
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config",
      "tests/trainer-reallocation/playwright.config.ts",
    ],
    mockEnv,
  );
} finally {
  run(["node_modules/vite/bin/vite.js", "build", "--mode", "development"]);
}
