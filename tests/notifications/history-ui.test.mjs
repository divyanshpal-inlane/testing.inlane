/* eslint-env es2020 */
// node --test tests/notifications/history-ui.test.mjs
// Real modal/viewer/query callbacks in an offline browser. Synthetic transport.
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
  entryPoints: ["tests/notifications/history-ui-harness.tsx"],
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  alias: { "@": path.resolve("src") },
  define: { "process.env.NODE_ENV": '"test"', "import.meta.env": "{}" },
  plugins: [
    {
      name: "no-real-io",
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
          path: "admin",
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
                    "tests/notifications/history-ui-client.mjs",
                    "utf8",
                  )
                : name === "auth"
                  ? "export const useAuth=()=>({user:window.__history.user});"
                  : name === "admin"
                    ? "export const ADMIN_PERMISSIONS={}; export const useCurrentAdmin=()=>({data:window.__history.admin,isLoading:false});"
                    : "export const useCurrentUser=()=>({data:window.__history.member,isLoading:false});",
          }),
        );
      },
    },
  ],
});
let browser;
const learner = "00000000-0000-4000-8000-000000000020";
const instructor = "00000000-0000-4000-8000-000000000040";
const base = {
  channel: "whatsapp",
  related_schedule_id: 100,
  schedule: {
    id: 100,
    date: "2035-05-15",
    start_time: "09:00:00",
    end_time: "10:00:00",
  },
  created_at: "2035-05-15T00:00:00Z",
  sent_at: null,
  error_message: null,
  provider_ref: null,
};
const rows = [
  {
    ...base,
    id: "row-3",
    learner_id: learner,
    instructor_id: null,
    learner: { id: learner, name: "Mira Ops" },
    instructor: null,
    message_type: "REASSIGNMENT_CUSTOMER",
    status: "pending",
  },
  {
    ...base,
    id: "row-2",
    learner_id: null,
    instructor_id: instructor,
    learner: null,
    instructor: { id_instructor: instructor, name: "Ravi Ops" },
    message_type: "REASSIGNMENT_TRAINER",
    status: "sent",
    sent_at: "2035-05-15T00:01:00Z",
    provider_ref: "synthetic-provider-ref-123",
  },
  {
    ...base,
    id: "row-1",
    learner_id: learner,
    instructor_id: null,
    learner: { id: learner, name: "Mira Ops" },
    instructor: null,
    message_type: "LEGACY_MESSAGE",
    status: "failed",
    error_message:
      'Synthetic HTTP 429 <img src=x onerror="window.hacked=true">',
  },
];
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
  page.on("pageerror", (err) => errors.push(err.message));
  await page.setContent('<div id="root"></div>');
  await page.evaluate(
    (state) => {
      window.__history = state;
    },
    {
      user: { id: "synthetic-ops", user_metadata: { user_role: "admin" } },
      admin: {
        id: "synthetic-ops",
        is_admin: true,
        is_super_admin: false,
        permissions: ["schedule_management"],
      },
      rows,
      calls: [],
      ...extra,
    },
  );
  await page.addScriptTag({ content: built.outputFiles[0].text });
  if (extra.mode !== "home" && !extra.closed)
    await page
      .getByRole("button", { name: "Notification History", exact: true })
      .click();
  return {
    page,
    close: async () => {
      await context.close();
      assert.deepEqual(errors, []);
    },
  };
}
async function search(page, value) {
  await page
    .getByLabel("Learner or instructor name, ID or phone", { exact: true })
    .fill(value);
  await page.getByRole("button", { name: "Search", exact: true }).click();
}
async function callState(page) {
  return page.evaluate(() => window.__history.calls);
}

test("loading state precedes real history, no fake records shown", async () => {
  const p = await pageFor({ hold: true });
  try {
    await p.page
      .getByText("Loading notification history…", { exact: true })
      .waitFor();
    assert.equal(await p.page.getByRole("table").count(), 0);
    await p.page.evaluate(() => {
      window.__history.hold = false;
    });
    await p.page.getByRole("table").waitFor();
    assert.equal(await p.page.locator("tbody tr").count(), 3);
  } finally {
    await p.close();
  }
});
for (const [label, value, expectedStatus] of [
  ["Status", "failed", "failed"],
  ["Recipient type", "instructor", "sent"],
]) {
  test(`${label} refresh retains the same modal, viewer, table and pagination until rows arrive`, async () => {
    const p = await pageFor();
    try {
      const table = p.page.getByRole("table");
      await table.waitFor();
      const originalTable = await table.evaluateHandle((element) => element);
      const dialog = p.page.getByRole("dialog", {
        name: "Notification History",
        exact: true,
      });
      const originalDialog = await dialog.evaluateHandle((element) => element);
      const viewer = p.page.getByLabel("Notification history viewer", {
        exact: true,
      });
      const originalViewer = await viewer.evaluateHandle((element) => element);
      await p.page.evaluate(() => {
        window.__history.hold = true;
      });
      const control = p.page.getByLabel(label, { exact: true });
      await control.focus();
      await control.selectOption(value);
      await p.page.getByText("Updating history…", { exact: true }).waitFor();
      assert.equal(await p.page.locator("tbody tr").count(), 3);
      assert.equal(
        await p.page
          .getByText("Loading notification history…", { exact: true })
          .count(),
        0,
      );
      assert(
        await p.page
          .getByRole("navigation", {
            name: "Notification history pages",
            exact: true,
          })
          .isVisible(),
      );
      assert.equal(
        await p.page
          .getByRole("region", { name: "Notification results", exact: true })
          .getAttribute("aria-busy"),
        "true",
      );
      assert(
        await table.evaluate(
          (element, original) => element === original,
          originalTable,
        ),
      );
      assert(
        await dialog.evaluate(
          (element, original) => element === original,
          originalDialog,
        ),
      );
      assert(
        await viewer.evaluate(
          (element, original) => element === original,
          originalViewer,
        ),
      );
      assert(
        await control.evaluate((element) => document.activeElement === element),
      );
      await p.page.evaluate(() => {
        window.__history.hold = false;
      });
      await p.page.waitForFunction(
        () => document.querySelectorAll("tbody tr").length === 1,
      );
      assert(
        await p.page
          .getByRole("cell", { name: expectedStatus, exact: true })
          .isVisible(),
      );
      assert.equal(
        await p.page.getByText("Updating history…", { exact: true }).count(),
        0,
      );
      assert(
        await table.evaluate(
          (element, original) => element === original,
          originalTable,
        ),
      );
      assert(
        await dialog.evaluate(
          (element, original) => element === original,
          originalDialog,
        ),
      );
      assert(
        await control.evaluate((element) => document.activeElement === element),
      );
    } finally {
      await p.close();
    }
  });
}

test("required fields, current class, timestamps, errors/provider details and status disclaimer render safely", async () => {
  const p = await pageFor();
  try {
    await p.page.getByRole("table").waitFor();
    for (const label of [
      "Message type",
      "Recipient",
      "Related class (IST)",
      "Status",
      "Created (IST)",
      "Sent (IST)",
      "Error",
      "Provider reference",
    ])
      assert(
        await p.page
          .getByRole("columnheader", { name: label, exact: true })
          .isVisible(),
      );
    for (const text of [
      "REASSIGNMENT_CUSTOMER",
      "REASSIGNMENT_TRAINER",
      "LEGACY_MESSAGE",
      learner,
      instructor,
      "Mira Ops",
      "Ravi Ops",
      "#100",
      "2035-05-15",
      "09:00 – 10:00",
      "synthetic-provider-ref-123",
    ])
      assert(
        await p.page.getByText(text, { exact: true }).first().isVisible(),
        text,
      );
    assert.equal(
      await p.page.locator('time[datetime="2035-05-15T00:00:00Z"]').count(),
      3,
    );
    assert.equal(
      await p.page.locator('time[datetime="2035-05-15T00:01:00Z"]').count(),
      1,
    );
    assert(
      await p.page
        .getByText(rows[2].error_message, { exact: true })
        .isVisible(),
    );
    assert.equal(await p.page.locator("tbody img").count(), 0);
    assert(
      await p.page.getByText(/not a delivery or read receipt/).isVisible(),
    );
  } finally {
    await p.close();
  }
});
for (const [term, expected] of [
  ["miRA", 2],
  [learner, 2],
  ["RAVI", 1],
  [instructor, 1],
]) {
  test(`recipient search executes real query callback: ${term}`, async () => {
    const p = await pageFor();
    try {
      await p.page.getByRole("table").waitFor();
      await search(p.page, term);
      await p.page.waitForFunction(
        (n) => document.querySelectorAll("tbody tr").length === n,
        expected,
      );
      const calls = await callState(p.page);
      assert.equal(calls.at(-1).name, "notification-history");
      assert.equal(calls.at(-1).body.search, term);
      assert.equal(calls.at(-1).body.page, 0);
    } finally {
      await p.close();
    }
  });
}
for (const status of ["pending", "sent", "failed"]) {
  test(`status dropdown filters ${status} and returns to all`, async () => {
    const p = await pageFor();
    try {
      await p.page.getByRole("table").waitFor();
      await p.page.getByLabel("Status", { exact: true }).selectOption(status);
      await p.page.waitForFunction(
        () => document.querySelectorAll("tbody tr").length === 1,
      );
      assert(
        await p.page
          .getByRole("cell", { name: status, exact: true })
          .isVisible(),
      );
      assert.equal((await callState(p.page)).at(-1).body.status, status);
      await p.page.getByLabel("Status", { exact: true }).selectOption("all");
      await p.page.waitForFunction(
        () => document.querySelectorAll("tbody tr").length === 3,
      );
      assert.equal((await callState(p.page)).at(-1).body.status, "all");
    } finally {
      await p.close();
    }
  });
}
test("recipient filter and pagination issue bounded reads; changing filters resets the page", async () => {
  const many = Array.from({ length: 31 }, (_, index) => ({
    ...rows[0],
    id: `row-${String(index).padStart(3, "0")}`,
  }));
  const p = await pageFor({ rows: many });
  try {
    await p.page.getByRole("table").waitFor();
    assert.equal(await p.page.locator("tbody tr").count(), 25);
    assert(
      await p.page
        .getByRole("button", { name: "Previous", exact: true })
        .isDisabled(),
    );
    await p.page.getByRole("button", { name: "Next", exact: true }).click();
    await p.page.waitForFunction(
      () => document.querySelectorAll("tbody tr").length === 6,
    );
    assert.equal((await callState(p.page)).at(-1).body.page, 1);
    assert(
      await p.page
        .getByRole("button", { name: "Next", exact: true })
        .isDisabled(),
    );
    await p.page.getByRole("button", { name: "Previous", exact: true }).click();
    await p.page.waitForFunction(
      () => document.querySelectorAll("tbody tr").length === 25,
    );
    await p.page.getByRole("button", { name: "Next", exact: true }).click();
    await p.page
      .getByLabel("Recipient type", { exact: true })
      .selectOption("learner");
    await p.page.waitForFunction(
      () => document.querySelectorAll("tbody tr").length === 25,
    );
    assert.equal((await callState(p.page)).at(-1).body.page, 0);
    assert.equal((await callState(p.page)).at(-1).body.recipient, "learner");
    await p.page
      .getByLabel("Recipient type", { exact: true })
      .selectOption("instructor");
    await p.page
      .getByText("No notifications match these filters.", { exact: true })
      .waitFor();
  } finally {
    await p.close();
  }
});
test("empty states have no fabricated table or next page", async () => {
  const p = await pageFor({ rows: [] });
  try {
    await p.page
      .getByText("No notifications match these filters.", { exact: true })
      .waitFor();
    assert.equal(await p.page.getByRole("table").count(), 0);
    assert(
      await p.page
        .getByRole("button", { name: "Next", exact: true })
        .isDisabled(),
    );
  } finally {
    await p.close();
  }
});
for (const status of [401, 403, 503]) {
  test(`HTTP ${status} shows access/error state with no cached records`, async () => {
    const p = await pageFor({ error: status });
    try {
      await p.page.getByRole("alert").waitFor();
      assert.equal(await p.page.getByRole("table").count(), 0);
      assert.match(
        await p.page.getByRole("alert").innerText(),
        status === 401
          ? /Sign in required/
          : status === 403
            ? /Trainer Operations access required/
            : /Unable to load notification history/,
      );
    } finally {
      await p.close();
    }
  });
}
test("Refresh only repeats the read, including recovery after a read error; no mutation controls exist", async () => {
  const p = await pageFor({ error: 503 });
  try {
    await p.page.getByRole("alert").waitFor();
    await p.page.evaluate(() => {
      window.__history.error = undefined;
    });
    await p.page
      .getByRole("button", { name: "Refresh history", exact: true })
      .click();
    await p.page.getByRole("table").waitFor();
    assert(
      (await callState(p.page)).every(
        (c) =>
          c.name === "notification-history" && !Object.hasOwn(c.body, "action"),
      ),
    );
    assert.equal(
      await p.page
        .getByRole("button", {
          name: /resend|retry|send message|create|edit|delete/i,
        })
        .count(),
      0,
    );
    await search(p.page, "No synthetic match");
    await p.page
      .getByText("No notifications match these filters.", { exact: true })
      .waitFor();
    await p.page
      .getByRole("button", { name: "Clear filters", exact: true })
      .click();
    await p.page.getByRole("table").waitFor();
  } finally {
    await p.close();
  }
});
test("nullable recipient name/class/delivery metadata render honest fallbacks", async () => {
  const p = await pageFor({
    rows: [
      { ...rows[0], learner: null, related_schedule_id: null, schedule: null },
    ],
  });
  try {
    await p.page.getByRole("table").waitFor();
    assert(
      await p.page.getByText("Name unavailable", { exact: true }).isVisible(),
    );
    assert(await p.page.getByText(learner, { exact: true }).isVisible());
    assert.equal(await p.page.getByText("#100", { exact: true }).count(), 0);
    assert.equal(
      await p.page.getByRole("cell", { name: "—", exact: true }).count(),
      4,
    );
  } finally {
    await p.close();
  }
});
test("revoked access and account changes never display a previous authorized response", async () => {
  const p = await pageFor();
  try {
    await p.page.getByRole("table").waitFor();
    await p.page.evaluate(() => {
      window.__history.error = 403;
    });
    await p.page
      .getByRole("button", { name: "Refresh history", exact: true })
      .click();
    await p.page.getByRole("alert").waitFor();
    assert.equal(await p.page.getByRole("table").count(), 0);
    await p.page.evaluate(() => {
      window.__history.hold = true;
      window.__history.user = {
        id: "different-account",
        user_metadata: { user_role: "user" },
      };
      window.__renderHistory();
    });
    await p.page.waitForFunction(() => window.__history.calls.length >= 3);
    assert.equal(await p.page.getByRole("table").count(), 0);
    await p.page
      .getByText("Loading notification history…", { exact: true })
      .waitFor();
    await p.page.evaluate(() => {
      window.__history.hold = false;
    });
    await p.page.getByRole("alert").waitFor();
    assert.equal(await p.page.getByRole("table").count(), 0);
    await p.page.evaluate(() => {
      window.__history.user = null;
      window.__renderHistory();
    });
    await p.page
      .getByText("Sign in required to view notification history.", {
        exact: true,
      })
      .waitFor();
    assert.equal(await p.page.getByRole("table").count(), 0);
  } finally {
    await p.close();
  }
});
test("anonymous UI makes no history request", async () => {
  const p = await pageFor({ user: null });
  try {
    await p.page.getByRole("alert").waitFor();
    assert.deepEqual(await callState(p.page), []);
    assert.equal(await p.page.getByRole("table").count(), 0);
  } finally {
    await p.close();
  }
});
for (const [permissions, superAdmin] of [
  [["schedule_management"], false],
  [[], true],
  [["instructor_management"], false],
  [[], false],
]) {
  test(`Admin navigation has no standalone history module (${permissions}/${superAdmin})`, async () => {
    const p = await pageFor({
      mode: "home",
      admin: {
        id: "synthetic-ops",
        is_admin: true,
        is_super_admin: superAdmin,
        permissions,
      },
    });
    try {
      await p.page
        .getByRole("heading", { name: "Admin Dashboard", exact: true })
        .waitFor();
      assert.equal(
        await p.page.locator('a[href="/admin/notification-history"]').count(),
        0,
      );
      assert.deepEqual(await callState(p.page), []);
    } finally {
      await p.close();
    }
  });
}
test("history exists only in the Polygon Map header, not as a standalone route", () => {
  const app = readFileSync("src/App.tsx", "utf8");
  assert(!app.includes('path="notification-history"'));
  assert(!app.includes("routes/admin/NotificationHistory"));
  const map = readFileSync("src/routes/admin/InstructorZoneMap.tsx", "utf8");
  const header = map.slice(map.indexOf("<header"), map.indexOf("</header>"));
  assert(
    header.indexOf("<NotificationHistoryDialog />") >
      header.indexOf('aria-label="Search this address"'),
  );
  assert(
    header.indexOf("<NotificationHistoryDialog />") <
      header.indexOf("<DropdownMenu>"),
  );
});
test("closed history modal does not fetch; close/Escape restore focus without navigation", async () => {
  const p = await pageFor({ closed: true });
  try {
    const trigger = p.page.getByRole("button", {
      name: "Notification History",
      exact: true,
    });
    await trigger.waitFor();
    assert.deepEqual(await callState(p.page), []);
    assert.equal(await p.page.getByRole("dialog").count(), 0);
    await trigger.click();
    const dialog = p.page.getByRole("dialog", {
      name: "Notification History",
      exact: true,
    });
    await dialog.getByRole("table").waitFor();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await expect(trigger).toBeFocused();
    const count = (await callState(p.page)).length;
    await trigger.click();
    await dialog.getByRole("table").waitFor();
    await dialog
      .getByLabel("Learner or instructor name, ID or phone", { exact: true })
      .focus();
    await p.page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await expect(trigger).toBeFocused();
    assert.equal((await callState(p.page)).length, count + 1);
    assert.equal(p.page.url(), "about:blank");
  } finally {
    await p.close();
  }
});
