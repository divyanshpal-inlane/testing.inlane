/* eslint-env es2020 */
// Actual queue/query/gates/resolution in an offline browser. No real API writes.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, test } from "node:test";

import { chromium, expect } from "@playwright/test";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const built = await build({
  entryPoints: [
    "tests/trainer-coverage-permissions/escalation-queue-harness.tsx",
  ],
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  alias: { "@": path.resolve("src") },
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
        api.onResolve({ filter: /auth-context$/ }, () => ({
          path: "auth",
          namespace: "fixture",
        }));
        api.onResolve({ filter: /queries\/adminPermissions$/ }, () => ({
          path: "permissions",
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
                    "tests/trainer-coverage-permissions/escalation-queue-ui-client.mjs",
                    "utf8",
                  )
                : name === "auth"
                  ? "export const useAuth=()=>({user:window.__queue.user});"
                  : name === "permissions"
                    ? "export const useHasPermission=(key)=>({hasPermission:window.__queue.permissions.includes(key),isSuperAdmin:window.__queue.superAdmin,isLoading:false});"
                    : "export const useCurrentUser=()=>({data:null,isLoading:false});",
          }),
        );
      },
    },
  ],
});
const rows = [3, 2, 1, null].map((level, index) => ({
  id: `00000000-0000-4000-8000-00000000007${index}`,
  learner_id: `learner-${index}`,
  learner_name: `Learner ${level ?? "General"}`,
  source_instructor_id: "source",
  previous_trainer_name: "Canonical trainer",
  schedule_id: 100 + index,
  class_date: "2035-05-15",
  start_time: "09:00:00",
  end_time: "10:00:00",
  class_status: "booked",
  level,
  owner: {
    name:
      level === 1
        ? "Sourabh"
        : level === 2
          ? "Austin"
          : level === 3
            ? "Abhishek"
            : null,
    role:
      level === 1
        ? "Support Lead"
        : level === 2
          ? "Operations Manager"
          : level === 3
            ? "Operations Head"
            : "Support Agent",
  },
  status: "no_replacement",
  unresolved: true,
  no_replacement: true,
  reason: "Canonical existing reason",
  created_at: "2035-05-10T00:00:00Z",
  age_seconds: 432000,
  escalated_to_level_at: level ? "2035-05-14T00:00:00Z" : null,
  next_level: level === 3 ? null : (level ?? 0) + 1,
  next_due_at: level === 3 ? null : "2035-05-12T00:00:00Z",
  next_due_seconds: level === 3 ? null : -43200,
}));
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
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setContent(
    '<style>body{margin:0}section[aria-label="Escalation Queue"]{position:absolute;top:15px;bottom:15px;right:15px;width:650px;display:flex;flex-direction:column}header,footer{flex-shrink:0}div[aria-label="Escalation queue results"]{flex:1;overflow-y:scroll;min-height:0}article{padding:12px;border:1px solid #ddd}header{height:auto;padding:8px}h2,p{margin:0}header>div{margin-bottom:8px}header>[role="status"]{height:20px;overflow:hidden;white-space:nowrap}button{margin:4px}</style><div id="root"></div>',
  );
  await page.evaluate(
    (state) => {
      window.__queue = state;
    },
    {
      user: { id: "viewer-1" },
      permissions: ["trainer_coverage_view", "trainer_coverage_escalations"],
      superAdmin: false,
      calls: [],
      rows: structuredClone(rows),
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
test("authorized coverage escalation user sees the actual queue and all four persisted levels", async () => {
  const p = await pageFor();
  try {
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(4);
    await expect(
      p.page.getByText("General Queue · Not yet escalated"),
    ).toBeVisible();
    await expect(p.page.getByText("L3 · Highest escalation")).toBeVisible();
    assert(
      !(
        await p.page
          .getByLabel("Escalation Queue", { exact: true })
          .textContent()
      ).match(/[a-f0-9]{8}-[a-f0-9]{4}-/),
    );
  } finally {
    await p.close();
  }
});
for (const permissions of [
  [],
  ["trainer_coverage_view"],
  ["trainer_coverage_escalations"],
])
  test(`component boundary denies ${JSON.stringify(permissions)} without fetching protected data`, async () => {
    const p = await pageFor({ permissions });
    try {
      await expect(
        p.page.getByText("Access Denied", { exact: true }),
      ).toBeVisible();
      assert.equal(await p.page.evaluate(() => window.__queue.calls.length), 0);
    } finally {
      await p.close();
    }
  });
test("existing super-admin bypass admits the component without grant rows", async () => {
  const p = await pageFor({ permissions: [], superAdmin: true });
  try {
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(4);
  } finally {
    await p.close();
  }
});
for (const [value, label, count] of [
  ["all", "All", 4],
  ["general", "General", 1],
  ["l1", "1", 1],
  ["l2", "2", 1],
  ["l3", "3", 1],
])
  test(`filter ${value} uses the backend-filtered result without page remount`, async () => {
    const p = await pageFor();
    try {
      await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(4);
      await p.page.getByLabel("Unrelated map state").fill("Kept map state");
      await p.page.evaluate(() => {
        window.__originalQueueNode = document.querySelector(
          '[data-testid="escalation-queue-panel"]',
        );
      });
      await p.page
        .getByLabel("Escalation level", { exact: true })
        .selectOption(value);
      await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(
        count,
      );
      await expect(
        p.page.getByRole("heading", {
          name: `Learner ${label === "All" ? 3 : label}`,
          exact: true,
        }),
      ).toBeVisible();
      assert(
        await p.page.evaluate(
          () =>
            window.__originalQueueNode ===
            document.querySelector('[data-testid="escalation-queue-panel"]'),
        ),
      );
      await expect(p.page.getByLabel("Unrelated map state")).toHaveValue(
        "Kept map state",
      );
    } finally {
      await p.close();
    }
  });
test("L2 and L3 have distinct accessible priority text and non-identical styling", async () => {
  const p = await pageFor();
  try {
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(4);
    const l2 = p.page.getByTestId("escalation-level").filter({ hasText: "L2" }),
      l3 = p.page.getByTestId("escalation-level").filter({ hasText: "L3" });
    await expect(l2).toContainText("High priority");
    await expect(l3).toContainText("Highest escalation");
    assert.notEqual(
      await l2.getAttribute("class"),
      await l3.getAttribute("class"),
    );
  } finally {
    await p.close();
  }
});
test("each level displays the configured owner, canonical class, trainer and reason", async () => {
  const p = await pageFor();
  try {
    for (const text of [
      "Sourabh · Support Lead",
      "Austin · Operations Manager",
      "Abhishek · Operations Head",
      "Support Agent",
    ])
      await expect(p.page.getByText(text, { exact: true })).toBeVisible();
    await expect(
      p.page.getByText("Canonical existing reason", { exact: true }),
    ).toHaveCount(4);
    await expect(
      p.page.getByText("Canonical trainer", { exact: true }),
    ).toHaveCount(4);
    await expect(
      p.page.getByText("No replacement found · Unresolved", { exact: true }),
    ).toHaveCount(4);
  } finally {
    await p.close();
  }
});
test("filter replacement preserves old rows, surrounding geometry and result node until the response arrives", async () => {
  const p = await pageFor();
  try {
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(4);
    const before = await p.page
      .getByTestId("escalation-queue-panel")
      .boundingBox();
    await p.page.evaluate(() => {
      window.__queue.hold = true;
      window.__oldResults = document.querySelector(
        '[aria-label="Escalation queue results"]',
      );
    });
    await p.page
      .getByLabel("Escalation level", { exact: true })
      .selectOption("l2");
    await expect(p.page.getByText(/Updating queue/)).toBeVisible();
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(4);
    assert.deepEqual(
      await p.page.getByTestId("escalation-queue-panel").boundingBox(),
      before,
    );
    assert(
      await p.page.evaluate(
        () =>
          window.__oldResults ===
          document.querySelector('[aria-label="Escalation queue results"]'),
      ),
    );
    await p.page.evaluate(() => {
      window.__queue.hold = false;
      window.__queue.release();
    });
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(1);
    await expect(
      p.page.getByRole("heading", { name: "Learner 2", exact: true }),
    ).toBeVisible();
  } finally {
    await p.close();
  }
});
test("refresh displays the new persisted level and configured owner without inferring from old timestamps", async () => {
  const p = await pageFor({ rows: [rows[3]] });
  try {
    await expect(
      p.page.getByText("General Queue · Not yet escalated"),
    ).toBeVisible();
    await p.page.evaluate(() => {
      window.__queue.rows[0].level = 2;
      window.__queue.rows[0].owner = {
        name: "Updated configured owner",
        role: "Operations Manager",
      };
    });
    await p.page
      .getByRole("button", { name: "Refresh queue", exact: true })
      .click();
    await expect(
      p.page.getByText("Updated configured owner · Operations Manager"),
    ).toBeVisible();
    await expect(
      p.page.getByText("L2 · High priority", { exact: true }),
    ).toBeVisible();
    await expect(
      p.page.getByText("General Queue · Not yet escalated"),
    ).toHaveCount(0);
  } finally {
    await p.close();
  }
});
test("resolved cases disappear after revalidation", async () => {
  const p = await pageFor({ rows: [rows[0]] });
  try {
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(1);
    await p.page.evaluate(() => {
      window.__queue.rows = [];
    });
    await p.page
      .getByRole("button", { name: "Refresh queue", exact: true })
      .click();
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(0);
    await expect(
      p.page.getByText("No active unresolved cases for this escalation level."),
    ).toBeVisible();
  } finally {
    await p.close();
  }
});
test("initial loading, empty and useful error states keep the map shell mounted", async () => {
  const p = await pageFor({ hold: true, rows: [] });
  try {
    await expect(p.page.getByText("Loading escalation cases…")).toBeVisible();
    await p.page.getByLabel("Unrelated map state").fill("Unchanged");
    await p.page.evaluate(() => {
      window.__queue.hold = false;
      window.__queue.release();
    });
    await expect(
      p.page.getByText("No active unresolved cases for this escalation level."),
    ).toBeVisible();
    await p.page.evaluate(() => {
      window.__queue.error = 503;
    });
    await p.page
      .getByRole("button", { name: "Refresh queue", exact: true })
      .click();
    await expect(p.page.getByRole("alert")).toContainText(
      "Local queue unavailable",
    );
    await expect(p.page.getByLabel("Unrelated map state")).toHaveValue(
      "Unchanged",
    );
  } finally {
    await p.close();
  }
});
test("403 refresh hides retained case data instead of exposing stale rows", async () => {
  const p = await pageFor();
  try {
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(4);
    await p.page.evaluate(() => {
      window.__queue.error = 403;
    });
    await p.page
      .getByRole("button", { name: "Refresh queue", exact: true })
      .click();
    await expect(p.page.getByRole("alert")).toContainText(
      "permission required",
    );
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(0);
  } finally {
    await p.close();
  }
});
test("account changes never carry another account's successful placeholder rows", async () => {
  const p = await pageFor();
  try {
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(4);
    await p.page.evaluate(() => {
      window.__queue.user = { id: "other-account" };
      window.__queue.rows = [];
      window.__queue.hold = true;
      window.__queueRender();
    });
    await expect(p.page.getByText("Loading escalation cases…")).toBeVisible();
    await expect(p.page.getByTestId("escalation-queue-case")).toHaveCount(0);
  } finally {
    await p.close();
  }
});
test("review mounts the existing escalation resolution component and preserves independent normal-reassign permissions", async () => {
  const p = await pageFor({ rows: [rows[0]] });
  try {
    await p.page
      .getByRole("button", { name: "Review case", exact: true })
      .click();
    await expect(p.page.getByTestId("escalation-resolution")).toBeVisible();
    await expect(
      p.page.getByText("Existing replacement", { exact: false }).first(),
    ).toBeVisible();
    await p.page.getByRole("button", { name: /Existing replacement/ }).click();
    await p.page
      .getByLabel("Override reason", { exact: true })
      .fill("Existing canonical resolution reason");
    await p.page
      .getByRole("button", { name: /Confirm Manual Override/i })
      .click();
    await expect(
      p.page.getByText("No active unresolved cases for this escalation level."),
    ).toBeVisible();
    assert.equal(
      await p.page.evaluate(
        () =>
          window.__queue.calls.filter((c) => c.action === "overrideAssign")
            .length,
      ),
      1,
    );
    assert(await p.page.evaluate(() => window.__queue.resolved));
    assert.equal(
      await p.page.evaluate(
        () =>
          window.__queue.calls.find((c) => c.action === "overrideAssign")
            .caseId,
      ),
      rows[0].id,
    );
  } finally {
    await p.close();
  }
});
test("other case statuses can open the original coverage workflow without a second case creation path", async () => {
  const p = await pageFor({
    rows: [{ ...rows[0], no_replacement: false, status: "pending" }],
  });
  try {
    await p.page
      .getByRole("button", { name: "Review case", exact: true })
      .click();
    await expect(p.page.getByTestId("escalation-case-review")).toBeVisible();
    await expect(p.page.getByTestId("escalation-resolution")).toHaveCount(0);
    await p.page
      .getByRole("button", {
        name: "Open existing coverage workflow",
        exact: true,
      })
      .click();
    assert.equal(
      await p.page.evaluate(() => window.__queue.opened.id),
      rows[0].id,
    );
    assert(
      !(await p.page.evaluate(() => window.__queue.calls)).some((c) =>
        /create|assign|advance/i.test(c.action),
      ),
    );
  } finally {
    await p.close();
  }
});
