// Real Ops manager and Leave Management pages; synthetic DB/RPC backing store.
// This verifies DOM -> actual callbacks/hooks/engine -> RPC, not full DB E2E.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { before, after, test } from "node:test";
import { chromium } from "@playwright/test";
import { context, ids } from "../trainer-reallocation/fixtures.mjs";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const result = await build({
  entryPoints: ["tests/phase0/workflows-harness.tsx"],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  resolveExtensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"],
  alias: { "@": path.resolve("src") },
  define: {
    "process.env.NODE_ENV": '"test"',
    "import.meta.env": "{}",
    "import.meta.env.VITE_SUPABASE_URL": '"http://127.0.0.1:54321"',
    "import.meta.env.VITE_SUPABASE_ANON_KEY": '"synthetic"',
    "import.meta.env.VITE_SMTP_FROM": '"test@example.invalid"',
  },
  plugins: [
    {
      name: "no-real-io",
      setup(b) {
        b.onResolve({ filter: /supabaseClient$/ }, () => ({
          path: "client",
          namespace: "fixture",
        }));
        b.onResolve({ filter: /auth-context$/ }, () => ({
          path: "auth",
          namespace: "fixture",
        }));
        b.onResolve({ filter: /phone-visibility-context$/ }, () => ({
          path: "phones",
          namespace: "fixture",
        }));
        b.onResolve({ filter: /adminPermissions$/ }, () => ({
          path: "admin",
          namespace: "fixture",
        }));
        b.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => ({
          contents:
            args.path === "client"
              ? readFileSync("tests/phase0/workflow-client.mjs", "utf8")
              : args.path === "auth"
                ? 'export const useAuth=()=>({user:{id:"synthetic",phone:"910000000001"}}),useUser=()=>({phone:"910000000001",role:"admin"}); export const supabase={},supabaseAdmin={};'
                : args.path === "phones"
                  ? "export const usePhoneVisibility=()=>({canViewUnmaskedPhoneNumbers:false});"
                  : 'export const useCurrentAdmin=()=>({data:{name:"Synthetic Ops"}}),useUserPermissions=()=>({data:[]}),useHasPermission=()=>true;',
        }));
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
async function pageFor(mode = "manager", extra = {}) {
  const browserContext = await browser.newContext();
  await browserContext.route("**/*", (route) => route.abort());
  const page = await browserContext.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) =>
    console.error("Synthetic page error:", error.message),
  );
  await page.setContent('<div id="root"></div>');
  const ctx = context();
  const instructors = ctx.instructors.map((i) => ({
    ...i,
    enabled: true,
    unavailability: [],
    phone: "910000000001",
  }));
  const schedules = [
    {
      ...ctx.schedule,
      lesson_id: "synthetic-lesson-1",
      calendar_uid: "original-uid",
      calendar_sequence: 4,
    },
    {
      ...ctx.schedule,
      id: 102,
      date: "2030-01-03",
      lesson_id: "synthetic-lesson-2",
      calendar_uid: "second-uid",
      calendar_sequence: 2,
    },
  ];
  const state = {
    mode,
    learnerId: ids.learner,
    instructors,
    schedules,
    context: ctx,
    leave: {
      id: "synthetic-leave",
      instructor_id: ids.source,
      leave_type: "planned",
      from_date: ctx.schedule.date,
      to_date: ctx.schedule.date,
      all_day: true,
      status: "approved",
      reason: "Synthetic leave",
      unavailability_applied: true,
    },
    calls: [],
    ...extra,
  };
  await page.evaluate((s) => (window.__workflow = s), state);
  await page.addScriptTag({
    content: result.outputFiles.find(
      (f) => f.path.endsWith(".js") || f.path === "<stdout>",
    ).text,
  });
  await page
    .getByText(
      mode === "manager"
        ? "Synthetic Ops learner's Schedule"
        : "Leave Management",
      { exact: true },
    )
    .first()
    .waitFor();
  return { browserContext, page };
}
async function openChange(page) {
  await page
    .getByRole("button", { name: "Actions", exact: true })
    .first()
    .click();
  await page
    .getByRole("menuitem", { name: "Change Instructor", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").first().click();
  await page.getByRole("option", { name: "Replacement", exact: true }).click();
  return dialog;
}
test("actual manager changes an entire lesson range in one audited RPC; IDs/UIDs/lesson links are retained", async () => {
  const p = await pageFor();
  try {
    const d = await openChange(p.page);
    await d.getByRole("button", { name: "All remaining" }).click();
    await d.getByLabel("Change reason").selectOption("trainer_unavailable");
    await d.getByRole("button", { name: "Confirm", exact: true }).click();
    await d.waitFor({ state: "hidden" });
    const state = await p.page.evaluate(() => window.__workflow);
    const calls = state.calls.filter(
      (c) => c.name === "ops_apply_schedule_changes",
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.p_changes.length, 2);
    assert.equal(calls[0].args.p_responsible_party, "unknown");
    assert.deepEqual(
      state.schedules.map((s) => [
        s.id,
        s.instructor_id,
        s.lesson_id,
        s.calendar_uid,
        s.calendar_sequence,
      ]),
      [
        [101, ids.candidate, "synthetic-lesson-1", "original-uid", 5],
        [102, ids.candidate, "synthetic-lesson-2", "second-uid", 3],
      ],
    );
    assert(!state.calls.some((c) => c.kind === "provider"));
  } finally {
    await p.browserContext.close();
  }
});
test("actual manager shows stale-server failure, keeps the dialog and makes no notification or data change", async () => {
  const p = await pageFor("manager", { reject: true });
  try {
    const d = await openChange(p.page);
    await d.getByLabel("Change reason").selectOption("trainer_unavailable");
    await d.getByRole("button", { name: "Confirm", exact: true }).click();
    await p.page
      .getByText("Class changed. Refresh before retrying", { exact: true })
      .waitFor();
    assert(await d.isVisible());
    const state = await p.page.evaluate(() => window.__workflow);
    assert.equal(state.schedules[0].instructor_id, ids.source);
    assert(!state.calls.some((c) => c.kind === "provider"));
  } finally {
    await p.browserContext.close();
  }
});
test("actual manager reschedule preserves calendar sequence and defers its manual notification until after commit", async () => {
  const p = await pageFor();
  try {
    await p.page
      .getByRole("button", { name: "Actions", exact: true })
      .first()
      .click();
    await p.page
      .getByRole("menuitem", { name: "Reschedule", exact: true })
      .click();
    const d = p.page.getByRole("dialog");
    await d.locator('input[type="date"]').fill("2030-01-05");
    await d.getByLabel("Change reason").selectOption("ops_reschedule");
    await d.getByRole("button", { name: "Save Changes", exact: true }).click();
    await d.waitFor({ state: "hidden" });
    let state = await p.page.evaluate(() => window.__workflow);
    assert.equal(state.schedules[0].date, "2030-01-05");
    assert.equal(state.schedules[0].calendar_uid, "original-uid");
    assert.equal(state.schedules[0].calendar_sequence, 5);
    assert(!state.calls.some((c) => c.kind === "provider"));
    await p.page
      .getByRole("button", { name: /Send Reschedule Notification/ })
      .click();
    await p.page
      .getByText("Notification Sent", { exact: true })
      .first()
      .waitFor();
    state = await p.page.evaluate(() => window.__workflow);
    const write = state.calls.findIndex(
        (c) => c.name === "ops_apply_schedule_changes",
      ),
      message = state.calls.findIndex((c) => c.kind === "provider");
    assert(message > write);
  } finally {
    await p.browserContext.close();
  }
});
test("actual Leave Management searches the shared exact-slot engine and sends expected original identity/reason in automatic mode", async () => {
  const p = await pageFor("leave");
  try {
    await p.page.getByRole("button", { name: "View", exact: true }).click();
    await p.page
      .getByRole("button", { name: /Replacement.*verified area/ })
      .click();
    await p.page
      .getByText("Reassigned to Replacement", { exact: true })
      .first()
      .waitFor();
    const state = await p.page.evaluate(() => window.__workflow);
    const call = state.calls.find(
      (c) => c.name === "ops_apply_schedule_changes",
    );
    assert.equal(call.args.p_automatic, true);
    assert.equal(call.args.p_reason_code, "trainer_unavailable");
    assert.equal(call.args.p_changes[0].expected.id, 101);
    assert.equal(call.args.p_changes[0].expected.instructor_id, ids.source);
  } finally {
    await p.browserContext.close();
  }
});
test("actual leave page surfaces a blocked learner decision instead of an empty/retryable candidate list", async () => {
  const p = await pageFor("leave", { searchFailure: true });
  try {
    await p.page.getByRole("button", { name: "View", exact: true }).click();
    await p.page
      .getByRole("alert")
      .filter({
        hasText: /Learner decision does not permit replacement search/,
      })
      .waitFor();
    const state = await p.page.evaluate(() => window.__workflow);
    assert(!state.calls.some((c) => c.name === "ops_apply_schedule_changes"));
  } finally {
    await p.browserContext.close();
  }
});
