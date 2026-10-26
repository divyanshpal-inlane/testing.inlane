/* eslint-env es2020 */
// node --test tests/trainer-coverage-permissions/ui.test.mjs
// Actual Admin hooks, permission registry/management and feature gate; no network.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, test } from "node:test";

import { chromium, expect } from "@playwright/test";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const keys = [
  "trainer_coverage_view",
  "trainer_coverage_reassign",
  "trainer_coverage_escalations",
  "trainer_coverage_config",
];
const built = await build({
  entryPoints: ["tests/trainer-coverage-permissions/harness.tsx"],
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  alias: { "@": path.resolve("src") },
  // Match Vite: an old empty use-toast.tsx must not shadow use-toast.ts.
  resolveExtensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"],
  define: { "process.env.NODE_ENV": '"test"', "import.meta.env": "{}" },
  plugins: [
    {
      name: "offline",
      setup(api) {
        api.onResolve({ filter: /supabaseClient$/ }, () => ({
          path: "client",
          namespace: "fixture",
        }));
        api.onResolve({ filter: /queries\/userManagement$/ }, () => ({
          path: "member",
          namespace: "fixture",
        }));
        api.onLoad(
          { filter: /.*/, namespace: "fixture" },
          ({ path: name }) => ({
            contents:
              name === "client"
                ? readFileSync(
                    "tests/trainer-coverage-permissions/client.mjs",
                    "utf8",
                  )
                : "export const useCurrentUser=()=>({data:window.__permissions.member,isLoading:false});",
          }),
        );
      },
    },
  ],
});
let browser;
before(async () => {
  browser = await chromium.launch(
    existsSync("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
      ? { channel: "msedge" }
      : {},
  );
});
after(async () => {
  await browser?.close();
});
async function pageFor(extra = {}) {
  const context = await browser.newContext();
  await context.route("**/*", (route) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setContent('<div id="root"></div>');
  await page.evaluate(
    (state) => {
      window.__permissions = state;
    },
    {
      permission: keys[0],
      permissions: [],
      superAdmin: false,
      member: null,
      targetPermissions: ["schedule_management"],
      calls: [],
      mounted: 0,
      ...extra,
    },
  );
  await page.addScriptTag({ content: built.outputFiles[0].text });
  return {
    page,
    close: async () => {
      await context.close();
      assert.deepEqual(errors, []);
    },
  };
}
for (const permission of keys) {
  test(`${permission} is registered with its canonical future route`, async () => {
    const p = await pageFor();
    try {
      const entry = await p.page.evaluate(
        (key) => window.__permissionDefinitions[key],
        permission,
      );
      assert.equal(entry.key, permission);
      assert.equal(
        entry.route,
        "/admin/trainer-coverage" +
          {
            trainer_coverage_view: "",
            trainer_coverage_reassign: "/reassign",
            trainer_coverage_escalations: "/escalations",
            trainer_coverage_config: "/config",
          }[permission],
      );
      assert(entry.label && entry.description);
    } finally {
      await p.close();
    }
  });
  for (const allowed of [false, true]) {
    test(`actual useHasPermission enforces ${permission}: ${allowed}`, async () => {
      const p = await pageFor({
        permission,
        permissions: allowed ? [permission] : ["schedule_management"],
      });
      try {
        await expect(
          p.page.getByText(
            allowed ? "Protected coverage content" : "Access Denied",
            { exact: true },
          ),
        ).toBeVisible();
        assert.equal(
          await p.page.evaluate(() => window.__permissions.mounted),
          allowed ? 1 : 0,
        );
        if (!allowed)
          await expect(
            p.page.getByText("Protected coverage content", { exact: true }),
          ).toHaveCount(0);
      } finally {
        await p.close();
      }
    });
  }
  test(`super admin bypasses missing ${permission}, even with a secondary unpermitted team row`, async () => {
    const p = await pageFor({
      permission,
      superAdmin: true,
      member: { id: "synthetic-team", permissions: [] },
    });
    try {
      await expect(
        p.page.getByText("Protected coverage content", { exact: true }),
      ).toBeVisible();
    } finally {
      await p.close();
    }
  });
}
test("loading/error never mount protected content", async () => {
  const p = await pageFor({ permissions: keys, hold: true });
  try {
    await expect(
      p.page.getByText("Checking permissions…", { exact: true }),
    ).toBeAttached();
    assert.equal(await p.page.evaluate(() => window.__permissions.mounted), 0);
    await p.page.evaluate(() => {
      window.__permissions.error = true;
      window.__permissions.hold = false;
    });
    await expect(
      p.page.getByText("Access Denied", { exact: true }),
    ).toBeVisible();
    assert.equal(await p.page.evaluate(() => window.__permissions.mounted), 0);
  } finally {
    await p.close();
  }
});
test("existing team-member permissions remain usable without creating another role model", async () => {
  const p = await pageFor({
    member: { id: "synthetic-team", permissions: [keys[0]] },
  });
  try {
    await expect(
      p.page.getByText("Protected coverage content", { exact: true }),
    ).toBeVisible();
  } finally {
    await p.close();
  }
});
test("unrelated Schedule Management permission is neither required nor removed by the new view gate", async () => {
  for (const permission of [true, false]) {
    const p = await pageFor({
      permissions: [keys[0], ...(permission ? ["schedule_management"] : [])],
    });
    try {
      await expect(
        p.page.getByText("Protected coverage content", { exact: true }),
      ).toBeVisible();
      await expect(
        p.page.getByLabel("Unrelated schedule access", { exact: true }),
      ).toHaveText(permission ? "allowed" : "denied");
    } finally {
      await p.close();
    }
  }
});
test("existing Admin permission management lists and saves all four keys without changing unrelated assignments", async () => {
  const p = await pageFor({ mode: "management", superAdmin: true });
  try {
    await p.page
      .getByRole("button", { name: "Edit Permissions", exact: true })
      .last()
      .click();
    const dialog = p.page.getByRole("dialog");
    for (const name of [
      "Trainer Coverage — View",
      "Trainer Coverage — Reassign",
      "Trainer Coverage — Escalations",
      "Trainer Coverage — Configuration",
    ])
      await dialog.getByLabel(name, { exact: true }).click();
    await dialog.getByRole("button", { name: /Save/ }).click();
    await expect(dialog).toBeHidden();
    const saved = await p.page.evaluate(
      () => window.__permissions.targetPermissions,
    );
    assert.deepEqual(
      [...saved].sort(),
      ["schedule_management", ...keys].sort(),
    );
  } finally {
    await p.close();
  }
});
