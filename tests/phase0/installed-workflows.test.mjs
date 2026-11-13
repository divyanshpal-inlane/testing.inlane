// Joint real AuthProvider/SDK/UI -> actual isolated GoTrue/PostgREST -> installed
// PostgreSQL RPCs. Feature flags/phone display/shadow providers alone are stubbed.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "@playwright/test";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "./installed-sandbox.mjs";
import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
const { findExactSlotReplacements } = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const date = (days) =>
  new Date(Date.now() + (days * 24 + 5.5) * 3600000).toISOString().slice(0, 10);
const firstDate = date(2),
  secondDate = date(3),
  raceDate = date(4);
const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const actor = "00000000-0000-4000-8000-000000000001",
  source = "00000000-0000-4000-8000-000000000040",
  replacement = "00000000-0000-4000-8000-000000000041";
let sandbox, server, browser, origin, bundle, authorisedToken;
const requests = [];
const providerAttempts = [];
let failPostCommitInstructorRead = false;
let blockSecondRequestSlot = false;
const query = (text) => sql(sandbox.db, text, { readOnly: true });
const rows = () =>
  JSON.parse(
    query(
      `SELECT jsonb_agg(jsonb_build_object('id',id,'instructor_id',instructor_id,'date',date,'lesson_id',lesson_id,'uid',calendar_uid,'sequence',calendar_sequence) ORDER BY id) FROM "Schedule";`,
    )
      .split(/\r?\n/)
      .find((s) => s.startsWith("[")),
  );
function reset() {
  sql(
    sandbox.db,
    `TRUNCATE "Schedule",schedule_change_event,reschedule_requests CASCADE;
    DELETE FROM enrollment WHERE id='00000000-0000-4000-8000-000000000031';
    UPDATE enrollment SET payment_status='half_paid',course_id='00000000-0000-4000-8000-000000000010',progress='{}' WHERE id='00000000-0000-4000-8000-000000000030';
    UPDATE "Instructor" SET email=NULL;
    UPDATE cancel_reasons SET active=true;
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",calendar_uid,calendar_sequence) VALUES
    (100,'00000000-0000-4000-8000-000000000020','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${firstDate}','09:00','10:00','booked',false,'synthetic-kept-uid',4),
    (101,'00000000-0000-4000-8000-000000000020','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000012','00000000-0000-4000-8000-000000000030','${secondDate}','09:00','10:00','booked',false,'synthetic-second-uid',2);`,
  );
  requests.length = 0;
  providerAttempts.length = 0;
  failPostCommitInstructorRead = false;
  blockSecondRequestSlot = false;
}
before(async () => {
  sandbox = await installedSandbox();
  const boundary = () =>
    query(`SELECT jsonb_build_object('id',oid,'owner',proowner,'acl',proacl::text,'definer',prosecdef,'config',proconfig)
      FROM pg_proc WHERE oid='public.ops_fulfill_schedule_request(uuid,uuid,jsonb,text,text,text)'::regprocedure;`);
  const originalBoundary = boundary();
  const followup = readFileSync(
    "supabase/migrations/20261022120000_new_schedule_without_change_reason.sql",
    "utf8",
  );
  sql(sandbox.db, followup);
  sql(sandbox.db, followup); // Metadata-only repeat preserves the same OID/ACL.
  assert.equal(boundary(), originalBoundary);
  sql(
    sandbox.db,
    readFileSync("tests/phase0/new-schedule-reason-contracts.sql", "utf8"),
  );
  console.log(
    "PASS: new requests need no reason/catalog; reschedules retain reason/audit, retries and payment/overlap guards; RPC owner/ACL preserved",
  );
  const login = sandbox.request("/auth/v1/token?grant_type=password", {
    method: "POST",
    body: { phone: "+910000000001", password: "phase0-only-password" },
  });
  assert.equal(
    login.status,
    200,
    `Synthetic GoTrue login failed: ${JSON.parse(login.text).error_code ?? "unknown"}`,
  );
  console.log(
    "PASS: actual isolated GoTrue password login supplies an authenticated session",
  );
  console.log(
    sql(
      sandbox.db,
      readFileSync("tests/phase0/installed-verification.sql", "utf8"),
    ),
  );
  server = createServer((req, res) => {
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html");
      return res.end('<div id="root"></div>');
    }
    if (
      [
        "/functions/v1/send-message",
        "/functions/v1/send-schedule-emails",
      ].includes(req.url)
    ) {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        providerAttempts.push({
          path: req.url,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          committed: query(
            "SELECT count(*)=1 FROM schedule_request_execution;",
          ).includes("\nt\n"),
        });
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(
          '{"message":"Synthetic provider failure; no provider contacted"}',
        );
      });
      return;
    }
    if (!req.url.startsWith("/rest/v1/") && !req.url.startsWith("/auth/v1/")) {
      res.writeHead(403);
      return res.end("Provider/unexpected path blocked");
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const token = req.headers.authorization?.replace(/^Bearer /, "");
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.url.startsWith("/rest/v1/")) {
          if (token && token !== sandbox.anon) authorisedToken = token;
          requests.push({
            path: req.url,
            method: req.method,
            body: body ? JSON.parse(body) : null,
          });
        }
        const headers = {};
        for (const k of [
          "accept",
          "prefer",
          "accept-profile",
          "content-profile",
          "range",
          "range-unit",
        ])
          if (req.headers[k]) headers[k] = req.headers[k];
        if (
          failPostCommitInstructorRead &&
          req.url.startsWith("/rest/v1/Instructor?") &&
          query("SELECT count(*)=1 FROM schedule_request_execution;").includes(
            "\nt\n",
          )
        ) {
          res.writeHead(500, { "Content-Type": "application/json" });
          return res.end(
            '{"message":"Synthetic post-commit instructor read failure"}',
          );
        }
        if (
          blockSecondRequestSlot &&
          req.url === "/rest/v1/rpc/ops_fulfill_schedule_request"
        ) {
          blockSecondRequestSlot = false;
          const slot = JSON.parse(body).p_slots[1];
          assert(
            slot &&
              /^\d{4}-\d{2}-\d{2}$/.test(slot.date) &&
              /^\d{2}:\d{2}:\d{2}$/.test(slot.start_time) &&
              /^\d{2}:\d{2}:\d{2}$/.test(slot.end_time),
          );
          assert.equal(slot.instructor_id, replacement);
          sql(
            sandbox.db,
            `INSERT INTO "Schedule"(id,instructor_id,date,start_time,end_time,status,"isTentative") VALUES(102,'${replacement}','${slot.date}','${slot.start_time}','${slot.end_time}','hold',true);`,
          );
        }
        const result = sandbox.request(req.url, {
          method: req.method,
          body: body || undefined,
          token,
          headers,
        });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(result.text);
      } catch {
        res.writeHead(500);
        res.end('{"message":"Isolated transport failed"}');
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  bundle = await build({
    entryPoints: ["tests/phase0/installed-workflows-harness.tsx"],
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
      "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(origin),
      "import.meta.env.VITE_SUPABASE_ANON_KEY": JSON.stringify(sandbox.anon),
      "import.meta.env.VITE_SUPABASE_SERVICE_ROLE_KEY": JSON.stringify(
        sandbox.anon,
      ),
      "import.meta.env.VITE_BACKEND_API": '"http://127.0.0.1:1"',
      "import.meta.env.VITE_SMTP_FROM": '"fixture@example.invalid"',
    },
    plugins: [
      {
        name: "no-providers",
        setup(b) {
          for (const [filter, name] of [
            [/featureFlagService$/, "flags"],
            [/shadowAuth$/, "shadow"],
            [/phone-visibility-context$/, "phones"],
            [/adminPermissions$/, "display-permissions"],
            [/mapWithRoute$/, "maps"],
          ])
            b.onResolve({ filter }, () => ({
              path: name,
              namespace: "fixture",
            }));
          b.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path: p }) => ({
            contents:
              p === "flags"
                ? "export const isFeatureEnabled=async()=>false;"
                : p === "shadow"
                  ? "export const triggerShadowAuth=()=>{};"
                  : p === "maps"
                    ? "export default function Map(){return null;}"
                    : p === "phones"
                      ? "export const usePhoneVisibility=()=>({canViewUnmaskedPhoneNumbers:false});"
                      : 'export const useCurrentAdmin=()=>({data:{name:"Synthetic Ops"}}),useUserPermissions=()=>({data:[]}),useHasPermission=()=>true;',
          }));
        },
      },
    ],
  });
  browser = await chromium.launch(
    existsSync("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
      ? { channel: "msedge" }
      : {},
  );
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((r) => server.close(r));
  await sandbox?.cleanup();
});
async function pageFor(mode = "manager", prepare = () => {}) {
  reset();
  prepare();
  const context = await browser.newContext();
  await context.route("**/*", (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => console.error("Sandbox UI error:", e.message));
  await page.goto(origin);
  await page.evaluate((mode) => {
    window.__installedWorkflow = { mode };
  }, mode);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page
    .getByRole("button", { name: "Login local Ops", exact: true })
    .click();
  await page
    .getByLabel("Authenticated actor")
    .filter({ hasText: actor })
    .waitFor();
  await page
    .getByText(
      mode === "leave"
        ? "Leave Management"
        : mode === "requests"
          ? "Schedule Management"
          : "Phase0 synthetic learner's Schedule",
      { exact: true },
    )
    .first()
    .waitFor();
  return { context, page };
}
async function change(page) {
  await page
    .getByRole("button", { name: "Actions", exact: true })
    .first()
    .click();
  await page
    .getByRole("menuitem", { name: "Change Instructor", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").first().click();
  await page
    .getByRole("option", { name: "Phase0 replacement", exact: true })
    .click();
  await dialog.getByRole("button", { name: "All remaining" }).click();
  await dialog.getByLabel("Change reason").selectOption("trainer_unavailable");
  return dialog;
}
test("real local Supabase login -> actual Ops UI -> authenticated PostgREST RPC commits two classes and immutable actor history", async () => {
  const p = await pageFor();
  try {
    const d = await change(p.page);
    await d.getByRole("button", { name: "Confirm", exact: true }).click();
    await d.waitFor({ state: "hidden" });
    const result = rows();
    assert.deepEqual(
      result.map((r) => [r.id, r.instructor_id, r.uid, r.sequence]),
      [
        [100, replacement, "synthetic-kept-uid", 5],
        [101, replacement, "synthetic-second-uid", 3],
      ],
    );
    assert.equal(result[0].lesson_id, "00000000-0000-4000-8000-000000000011");
    assert(
      query(
        `SELECT count(*)=2 AND bool_and(actor_id='${actor}' AND initiator='operations' AND previous_instructor_id='${source}' AND responsible_party='unknown') FROM schedule_change_event;`,
      ).includes("\nt\n"),
    );
    assert.equal(
      requests.filter((r) => r.path.includes("/rpc/ops_apply_schedule_changes"))
        .length,
      1,
    );
    const history = sandbox.request(
      "/rest/v1/schedule_change_event?select=actor_id,initiator,previous_instructor_id",
      { token: authorisedToken },
    );
    assert.equal(history.status, 200);
    assert.equal(JSON.parse(history.text).length, 2);
  } finally {
    await p.context.close();
  }
});
test("actual second-class stale rejection rolls back the first change/history and keeps Ops dialog open", async () => {
  const p = await pageFor();
  try {
    const d = await change(p.page);
    const race = sandbox.request("/rest/v1/rpc/ops_apply_schedule_changes", {
      method: "POST",
      token: authorisedToken,
      body: {
        p_changes: [
          {
            id: 101,
            date: raceDate,
            expected: {
              instructor_id: source,
              date: secondDate,
              start_time: "09:00:00",
              end_time: "10:00:00",
              status: "booked",
            },
          },
        ],
        p_reason_code: "ops_reschedule",
        p_responsible_party: "unknown",
      },
    });
    assert.equal(race.status, 200);
    await d.getByRole("button", { name: "Confirm", exact: true }).click();
    await p.page
      .getByText("Class changed. Refresh before retrying", { exact: true })
      .waitFor();
    assert(await d.isVisible());
    assert.deepEqual(
      rows().map((r) => [r.id, r.instructor_id, r.date, r.sequence]),
      [
        [100, source, firstDate, 4],
        [101, source, raceDate, 3],
      ],
    );
    assert(
      query("SELECT count(*)=1 FROM schedule_change_event;").includes("\nt\n"),
    );
  } finally {
    await p.context.close();
  }
});
test("actual authenticated Leave page uses shared exact matcher and server-validates the committed original interval", async () => {
  sql(
    sandbox.db,
    `INSERT INTO instructor_leave_request(id,instructor_id,leave_type,from_date,to_date,all_day,status,reason,unavailability_applied) VALUES('00000000-0000-4000-8000-000000000060','${source}','planned','${firstDate}','${firstDate}',true,'approved','Synthetic local leave',true);`,
  );
  const p = await pageFor("leave");
  try {
    const response = sandbox.request(
      "/rest/v1/rpc/get_ops_replacement_context",
      { method: "POST", token: authorisedToken, body: { p_schedule_id: 100 } },
    );
    assert.equal(response.status, 200);
    const matches = findExactSlotReplacements(
      JSON.parse(response.text).context,
    );
    assert.equal(matches.candidates.length, 1, JSON.stringify(matches.reasons));
    await p.page.getByRole("button", { name: "View", exact: true }).click();
    await p.page
      .getByRole("button", { name: /Phase0 replacement.*verified area/ })
      .click();
    await p.page
      .getByText("Reassigned to Phase0 replacement", { exact: true })
      .first()
      .waitFor();
    assert.equal(rows()[0].instructor_id, replacement);
    const call = requests.find((r) =>
      r.path.includes("/rpc/ops_apply_schedule_changes"),
    );
    assert.equal(call.body.p_automatic, true);
    assert.equal(call.body.p_changes[0].expected.instructor_id, source);
  } finally {
    await p.context.close();
  }
});
test("actual missed closeout renders a final Ops row, rejects replacements and does not enable cron", async () => {
  const p = await pageFor("manager", () =>
    sql(
      sandbox.db,
      `BEGIN;
    UPDATE app_settings SET value=jsonb_set(value,'{enabled}','true') WHERE key='phase0_closeout';
    SELECT close_out_stale_classes(('${firstDate}'::date+'10:00:01'::time) AT TIME ZONE 'Asia/Kolkata');
    UPDATE app_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key='phase0_closeout'; COMMIT;`,
    ),
  );
  try {
    const status = p.page.getByText("Status: missed", { exact: true });
    await status.waitFor();
    const row = status.locator("..").locator("..");
    assert.equal(
      await row.getByRole("button", { name: "Actions", exact: true }).count(),
      0,
    );
    // The other booked class retains normal controls; this isn't a global hide.
    assert.equal(
      await p.page
        .getByRole("button", { name: "Actions", exact: true })
        .count(),
      1,
    );
    const response = sandbox.request(
      "/rest/v1/rpc/get_ops_replacement_context",
      { method: "POST", token: authorisedToken, body: { p_schedule_id: 100 } },
    );
    assert.equal(response.status, 200);
    assert.equal(
      findExactSlotReplacements(JSON.parse(response.text).context).candidates
        .length,
      0,
    );
    assert(
      query(
        "SELECT NOT EXISTS(SELECT 1 FROM cron.job WHERE active) AND (SELECT value->>'enabled'='false' FROM app_settings WHERE key='phase0_closeout');",
      ).includes("\nt\n"),
    );
  } finally {
    await p.context.close();
  }
});
test("actual PostgREST denies anon and unknown signed actor; no extra Schedule/history mutation", () => {
  const beforeRows = rows();
  const body = { p_changes: [], p_reason_code: "ops_reschedule" };
  for (const token of [
    sandbox.anon,
    sandbox.token({
      role: "authenticated",
      sub: "00000000-0000-4000-8000-000000000999",
    }),
  ]) {
    const r = sandbox.request("/rest/v1/rpc/ops_apply_schedule_changes", {
      method: "POST",
      token,
      body,
    });
    assert([401, 403].includes(r.status));
  }
  const closeout = sandbox.request("/rest/v1/rpc/close_out_stale_classes", {
    method: "POST",
    token: authorisedToken,
    body: {},
  });
  assert([401, 403, 404].includes(closeout.status));
  const hidden = sandbox.request("/rest/v1/schedule_change_event?select=id", {
    token: sandbox.token({
      role: "authenticated",
      sub: "00000000-0000-4000-8000-000000000999",
    }),
  });
  assert.equal(hidden.status, 200);
  assert.deepEqual(JSON.parse(hidden.text), []);
  const disabled = sandbox.request("/rest/v1/rpc/close_out_stale_classes", {
    method: "POST",
    token: sandbox.token({ role: "service_role" }),
    body: {},
  });
  assert.equal(disabled.status, 200);
  assert.equal(JSON.parse(disabled.text).status, "disabled");
  assert.deepEqual(rows(), beforeRows);
});

const requestId = "00000000-0000-4000-8000-000000000070";
function seedRequest() {
  sql(
    sandbox.db,
    `
    UPDATE "Instructor" SET email=CASE id_instructor WHEN '${source}' THEN 'source@example.invalid' ELSE 'replacement@example.invalid' END;
    INSERT INTO reschedule_requests(id,learner_id,enrollment_id,type,status,lesson_ids,original_schedule_ids)
    VALUES('${requestId}','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','reschedule','pending',
    ARRAY['00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000012'],ARRAY[100,101]::bigint[]);
  `,
  );
}
async function selectRequestSlots(page, tab = "Reschedule Requests 1") {
  await page.getByRole("tab", { name: tab, exact: true }).click();
  await page.getByText("Phase0 synthetic learner", { exact: true }).click();
  await page.getByRole("combobox").first().click();
  await page.getByRole("option", { name: /Phase0 replacement/ }).click();
  for (const index of [4, 5]) {
    await page
      .getByRole("button", { name: "11:00 AM", exact: true })
      .nth(index)
      .click();
    const dialog = page.getByRole("dialog");
    await dialog
      .getByRole("button", { name: "Confirm Selection", exact: true })
      .click();
    await dialog.waitFor({ state: "hidden" });
  }
  await page.getByText("Selected: 2 of 2 hours", { exact: true }).waitFor();
  const submit = page.getByRole("button", {
    name: "Create Schedule",
    exact: true,
  });
  if (tab === "New Schedules 1") {
    assert.equal(await page.getByLabel("Change reason").count(), 0);
    assert.equal(await page.getByLabel("Responsible party").count(), 0);
    assert.equal(await page.getByLabel("Change context").count(), 0);
    assert(await submit.isEnabled());
  } else {
    assert(await submit.isDisabled());
    await page.getByLabel("Change reason").selectOption("trainer_unavailable");
    assert(await submit.isEnabled());
  }
}
test("actual request queue and CreateSchedule UI fulfill both originals atomically; failed providers retain committed identities and correct calendar recipients", async () => {
  const p = await pageFor("requests", seedRequest);
  try {
    await selectRequestSlots(p.page);
    const reload = p.page.waitForEvent("load");
    await p.page
      .getByRole("button", { name: "Create Schedule", exact: true })
      .click();
    await reload;
    assert.deepEqual(
      rows().map((r) => [
        r.id,
        r.instructor_id,
        r.lesson_id,
        r.uid,
        r.sequence,
      ]),
      [
        [
          100,
          replacement,
          "00000000-0000-4000-8000-000000000011",
          "synthetic-kept-uid",
          5,
        ],
        [
          101,
          replacement,
          "00000000-0000-4000-8000-000000000012",
          "synthetic-second-uid",
          3,
        ],
      ],
    );
    assert(
      query(
        `SELECT status='completed' FROM reschedule_requests WHERE id='${requestId}';`,
      ).includes("\nt\n"),
    );
    assert(
      query(
        `SELECT count(*)=2 AND bool_and(actor_id='${actor}' AND request_id='${requestId}' AND responsible_party='unknown') FROM schedule_change_event;`,
      ).includes("\nt\n"),
    );
    const writes = requests.filter(
      (r) =>
        r.method === "POST" &&
        r.path.includes("/rpc/ops_fulfill_schedule_request"),
    );
    assert.equal(writes.length, 1);
    assert.deepEqual(
      writes[0].body.p_slots.map((s) => s.original_schedule_id),
      [100, 101],
    );
    assert(
      !requests.some(
        (r) =>
          ["PATCH", "DELETE", "POST"].includes(r.method) &&
          r.path.startsWith("/rest/v1/Lesson"),
      ),
    );
    assert(providerAttempts.length >= 3);
    assert(providerAttempts.every((p) => p.committed));
    const emails = providerAttempts
      .filter((p) => p.path.endsWith("send-schedule-emails"))
      .map((p) => p.body);
    assert.deepEqual(
      emails.map((e) => [e.emailType, e.instructorEmail]),
      [
        ["cancellation", "source@example.invalid"],
        ["new", "replacement@example.invalid"],
      ],
    );
    for (const e of emails)
      assert.deepEqual(
        e.events.map((v) => [v.uid, v.sequence]),
        [
          ["synthetic-kept-uid", 5],
          ["synthetic-second-uid", 3],
        ],
      );
  } finally {
    await p.context.close();
  }
});
test("request UI rejects write-time payment revocation without class/history/request mutation or provider attempts", async () => {
  const p = await pageFor("requests", seedRequest);
  try {
    await selectRequestSlots(p.page);
    const before = rows();
    sql(sandbox.db, "UPDATE enrollment SET payment_status='pending';");
    await p.page
      .getByRole("button", { name: "Create Schedule", exact: true })
      .click();
    await p.page
      .getByText(
        "Request enrollment/payment is missing, ambiguous, or ineligible",
        { exact: true },
      )
      .waitFor();
    assert.deepEqual(rows(), before);
    assert(
      query(
        `SELECT status='pending' FROM reschedule_requests WHERE id='${requestId}';`,
      ).includes("\nt\n"),
    );
    assert(
      query("SELECT count(*)=0 FROM schedule_change_event;").includes("\nt\n"),
    );
    assert.equal(providerAttempts.length, 0);
    assert(
      await p.page
        .getByRole("button", { name: "Create Schedule", exact: true })
        .isEnabled(),
    );
  } finally {
    await p.context.close();
  }
});
test("post-commit instructor lookup failure still completes the request UI instead of offering a duplicate retry", async () => {
  const p = await pageFor("requests", seedRequest);
  try {
    await selectRequestSlots(p.page);
    failPostCommitInstructorRead = true;
    const reload = p.page.waitForEvent("load", { timeout: 5000 });
    await p.page
      .getByRole("button", { name: "Create Schedule", exact: true })
      .click();
    await reload;
    assert(
      query(
        `SELECT status='completed' FROM reschedule_requests WHERE id='${requestId}';`,
      ).includes("\nt\n"),
    );
    assert.equal(
      requests.filter((r) =>
        r.path.includes("/rpc/ops_fulfill_schedule_request"),
      ).length,
      1,
    );
    assert.equal(
      providerAttempts.filter((p) => p.path.endsWith("send-message")).length,
      1,
    );
    assert.equal(
      providerAttempts.filter((p) => p.path.endsWith("send-schedule-emails"))
        .length,
      0,
    );
  } finally {
    await p.context.close();
  }
});
test("actual new-course request UI hides change-reason fields and saves without selecting a reason against its own enrollment", async () => {
  const p = await pageFor("requests", () => {
    sql(
      sandbox.db,
      `TRUNCATE "Schedule",schedule_change_event CASCADE;
      UPDATE cancel_reasons SET active=false;
      INSERT INTO enrollment(id,learner_id,status,payment_status,progress) VALUES('00000000-0000-4000-8000-000000000031','00000000-0000-4000-8000-000000000020','active','pending','{"type":"demo"}');
      INSERT INTO reschedule_requests(id,learner_id,enrollment_id,type,status,lesson_ids)
      VALUES('${requestId}','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','new','pending',ARRAY['00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000012']);`,
    );
  });
  try {
    await selectRequestSlots(p.page, "New Schedules 1");
    const reload = p.page.waitForEvent("load");
    await p.page
      .getByRole("button", { name: "Create Schedule", exact: true })
      .click();
    await reload;
    assert.equal(rows().length, 2);
    assert(
      query(
        `SELECT count(*)=2 AND bool_and(enrollment_id='00000000-0000-4000-8000-000000000030') FROM "Schedule";`,
      ).includes("\nt\n"),
    );
    assert(
      query(
        `SELECT payment_status='half_paid' FROM enrollment WHERE id='00000000-0000-4000-8000-000000000030';`,
      ).includes("\nt\n"),
    );
    const writes = requests.filter((r) =>
      r.path.includes("/rpc/ops_fulfill_schedule_request"),
    );
    assert.equal(writes.length, 1);
    for (const key of ["p_reason_code", "p_responsible_party", "p_note"])
      assert.equal(Object.hasOwn(writes[0].body, key), false);
    assert(
      !requests.some((r) => r.path.startsWith("/rest/v1/cancel_reasons?")),
      "New Schedules must not load the reason catalog",
    );
    assert(
      query("SELECT count(*)=0 FROM schedule_change_event;").includes("\nt\n"),
    );
    assert(providerAttempts.every((p) => p.committed));
  } finally {
    await p.context.close();
  }
});
test("actual request slot picker releases a missed class's occupancy without rewriting that final class", async () => {
  const p = await pageFor("requests", () =>
    sql(
      sandbox.db,
      `BEGIN;
    UPDATE app_settings SET value=jsonb_set(value,'{enabled}','true') WHERE key='phase0_closeout';
    SELECT close_out_stale_classes(('${firstDate}'::date+'10:00:01'::time) AT TIME ZONE 'Asia/Kolkata');
    UPDATE app_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key='phase0_closeout';
    INSERT INTO reschedule_requests(id,learner_id,enrollment_id,type,status,lesson_ids,original_schedule_ids)
    VALUES('${requestId}','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','reschedule','pending',ARRAY['00000000-0000-4000-8000-000000000012'],ARRAY[101]::bigint[]); COMMIT;`,
    ),
  );
  try {
    await p.page
      .getByRole("tab", { name: "Reschedule Requests 1", exact: true })
      .click();
    await p.page.getByText("Phase0 synthetic learner", { exact: true }).click();
    await p.page.getByRole("combobox").first().click();
    await p.page.getByRole("option", { name: /Phase0 replacement/ }).click();
    // The missed class is at 09:00 on firstDate. Derive its displayed column
    // rather than assuming the browser's local date agrees with Node's date.
    const day = new Date(firstDate + "T12:00:00");
    const heading = new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(day);
    const column = p.page.getByText(heading, { exact: true }).locator("..");
    await column.getByRole("button", { name: "9:00 AM", exact: true }).click();
    await p.page
      .getByRole("dialog")
      .getByRole("heading", { name: /Select Instructor for/ })
      .waitFor();
    assert(
      query("SELECT status='missed' FROM \"Schedule\" WHERE id=100;").includes(
        "\nt\n",
      ),
    );
    assert(
      !requests.some((r) =>
        r.path.includes("/rpc/ops_fulfill_schedule_request"),
      ),
    );
    assert.equal(providerAttempts.length, 0);
  } finally {
    await p.context.close();
  }
});
test("actual virtual reschedule UI preserves two explicit original BIGINT IDs and their null lesson links", async () => {
  const p = await pageFor("requests", () => {
    sql(
      sandbox.db,
      `TRUNCATE "Schedule",schedule_change_event CASCADE;
      UPDATE enrollment SET course_id=NULL,progress='{"type":"custom","total_hours":2}' WHERE id='00000000-0000-4000-8000-000000000030';
      INSERT INTO "Schedule"(id,learner_id,instructor_id,enrollment_id,date,start_time,end_time,status,"isTentative",calendar_uid,calendar_sequence) VALUES
      (100,'00000000-0000-4000-8000-000000000020','${source}','00000000-0000-4000-8000-000000000030','${firstDate}','09:00','10:00','booked',false,'virtual-kept-uid',4),
      (101,'00000000-0000-4000-8000-000000000020','${source}','00000000-0000-4000-8000-000000000030','${secondDate}','09:00','10:00','booked',false,'virtual-second-uid',2);
      INSERT INTO reschedule_requests(id,learner_id,enrollment_id,type,status,lesson_ids,original_schedule_ids)
      VALUES('${requestId}','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','reschedule','pending',ARRAY['virtual-lesson-1','virtual-lesson-2'],ARRAY[100,101]::bigint[]);`,
    );
  });
  try {
    await selectRequestSlots(p.page);
    const reload = p.page.waitForEvent("load");
    await p.page
      .getByRole("button", { name: "Create Schedule", exact: true })
      .click();
    await reload;
    assert.deepEqual(
      rows().map((r) => [
        r.id,
        r.instructor_id,
        r.lesson_id,
        r.uid,
        r.sequence,
      ]),
      [
        [100, replacement, null, "virtual-kept-uid", 5],
        [101, replacement, null, "virtual-second-uid", 3],
      ],
    );
    const write = requests.find((r) =>
      r.path.includes("/rpc/ops_fulfill_schedule_request"),
    );
    assert.equal(write.body.p_course_id, null);
    assert.deepEqual(
      write.body.p_slots.map((s) => [s.lesson_id, s.original_schedule_id]),
      [
        ["virtual-lesson-1", 100],
        ["virtual-lesson-2", 101],
      ],
    );
    assert(
      query(
        `SELECT status='completed' FROM reschedule_requests WHERE id='${requestId}';`,
      ).includes("\nt\n"),
    );
  } finally {
    await p.context.close();
  }
});
test("request UI's second-slot conflict rolls back the first class, audit, and fulfillment; no notifications", async () => {
  const p = await pageFor("requests", seedRequest);
  try {
    await selectRequestSlots(p.page);
    const before = rows();
    blockSecondRequestSlot = true;
    const response = p.page.waitForResponse((r) =>
      r.url().endsWith("/rpc/ops_fulfill_schedule_request"),
    );
    await p.page
      .getByRole("button", { name: "Create Schedule", exact: true })
      .click();
    assert.equal((await response).status(), 400);
    await p.page
      .getByText(
        /Replacement unavailable|slot is unavailable|Selected trainer|conflict|overlap/i,
      )
      .last()
      .waitFor();
    assert.deepEqual(
      rows().filter((r) => r.id !== 102),
      before,
    );
    assert(
      query(
        `SELECT status='pending' FROM reschedule_requests WHERE id='${requestId}';`,
      ).includes("\nt\n"),
    );
    assert(
      query("SELECT count(*)=0 FROM schedule_request_execution;").includes(
        "\nt\n",
      ),
    );
    assert(
      query("SELECT count(*)=0 FROM schedule_change_event;").includes("\nt\n"),
    );
    assert.equal(providerAttempts.length, 0);
  } finally {
    await p.context.close();
  }
});
