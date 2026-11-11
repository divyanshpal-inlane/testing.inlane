import path from "node:path";

import { defineConfig, devices } from "@playwright/test";

// Fully mocked API/auth/Maps. No production login, writes, or fixture records.
export default defineConfig({
  testDir: ".",
  testMatch: [
    "map.spec.ts",
    "reallocation-tab.spec.ts",
    "reallocation-overview.spec.ts",
    "affected-detail.spec.ts",
    "manual-notification.spec.ts",
    "decisions.spec.ts",
  ],
  fullyParallel: false,
  use: {
    ...devices["Desktop Chrome"],
    channel: process.env.TRAINER_PLAYWRIGHT_CHANNEL,
    baseURL: "http://localhost:4175",
    trace: "retain-on-failure",
  },
  webServer: {
    cwd: path.resolve(__dirname, "../.."),
    command:
      "node node_modules/vite/bin/vite.js preview --port 4175 --strictPort",
    url: "http://localhost:4175",
    reuseExistingServer: false,
    timeout: 30000,
  },
});
