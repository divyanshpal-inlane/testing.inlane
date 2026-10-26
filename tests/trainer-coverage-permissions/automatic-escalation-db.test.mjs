/* eslint-env es2020 */
// node --test tests/trainer-coverage-permissions/automatic-escalation-db.test.mjs
// Actual installed LOCAL schema, synthetic rows, network=none. Only provider
// HTTP is mocked; never uses .env, real contacts, production or real messaging.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";

import { createClient as sdkClient } from "@supabase/supabase-js";

import { approvedEscalationSettings } from "../../scripts/configure-local-escalation-templates.mjs";
import {
  notificationCatalog,
  verifyNotificationCatalog,
} from "../../scripts/notification-log-local.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { automaticEscalationMigration } from "../../scripts/trainer-coverage-automatic-escalation-local.mjs";
import { escalationDeliveryMigration } from "../../scripts/trainer-coverage-escalation-delivery-local.mjs";
import { reassignmentDbClient } from "../notifications/reassignment-db-client.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const source = "00000000-0000-4000-8000-000000000040",
  learner = "00000000-0000-4000-8000-000000000020";
const enrollment = "00000000-0000-4000-8000-000000000030",
  caseId = "00000000-0000-4000-8000-000000000070";
// Exact confirmed references are verification fixtures, never engine constants.
const sourabh = "bc68e3b5-85d6-4f4b-a204-f22913785685",
  austin = "bdd95e76-db55-48c1-8c42-bbfde87ddd8c",
  abhishek = "201330a0-09c8-422e-8453-0c31502199b5";
const policy = {
  stuck_risk_window_hours: 36,
  stuck_no_class_threshold_days: 5,
  reallocation_sla_hours: 24,
  reschedule_search_window_days: 7,
  repeated_reschedule_trigger: 3,
  trainer_caused_miss_trigger: 1,
  escalation_job_enabled: true,
  escalation_l1_total_hours: 24,
  escalation_l2_total_hours: 36,
  escalation_l3_total_hours: 48,
};
let sandbox,
  service,
  worker,
  endpoint,
  messageEndpoint,
  notificationDisabled = true,
  providerFailure = false,
  logFailure = false,
  outcomeFailure = false,
  asOf;
const provider = [];
// Independent verbatim copies of the user-approved bodies: compare both the
// emitted Heltar request and the shared configuration source against these.
const approvedBodies = {
  1: `Hi {{1}}, a trainer coverage case has been escalated to L1 and requires your attention.
Learner: {{2}}
Class: {{3}} at {{4}}
Previous trainer: {{5}}
Reason: {{6}}
Please review and take the required action in the Lane admin system. Thank you.`,
  2: `Hi {{1}}, a trainer coverage case has been escalated to L2 and requires your attention.
Learner: {{2}}
Class: {{3}} at {{4}}
Previous trainer: {{5}}
Reason: {{6}}
The case has remained unresolved within the L1 escalation window. Please review and take the required action in the Lane admin system. Thank you.`,
  3: `Hi {{1}}, a trainer coverage case has been escalated to L3 and requires your attention.
Learner: {{2}}
Class: {{3}} at {{4}}
Previous trainer: {{5}}
Reason: {{6}}
The case has remained unresolved through the previous escalation levels. Please review and take the required action in the Lane admin system. Thank you.`,
};
const json = (text) =>
  JSON.parse(
    text
      .split(/\r?\n/)
      .find((line) => line.startsWith("{") || line.startsWith("[")),
  );
const db = (text) => sql(sandbox.db, text);
const read = (text) => json(sql(sandbox.db, text, { readOnly: true }));
const current = () =>
  read(`SELECT to_jsonb(c) FROM trainer_reallocation c WHERE id='${caseId}';`);
const events = () =>
  read(
    "SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY created_at),'[]') FROM trainer_reallocation_event e WHERE status='escalated';",
  );
const logs = () =>
  read(
    "SELECT coalesce(jsonb_agg(to_jsonb(n) ORDER BY channel),'[]') FROM notification_log n;",
  );
function seed(hours, level = null, status = "no_replacement") {
  db(`INSERT INTO trainer_reallocation(id,enrollment_id,learner_id,previous_instructor_id,schedule_id,status,reason,created_at,updated_at,escalation_level,escalated_to_level_at)
 VALUES('${caseId}','${enrollment}','${learner}','${source}',100,'${status}','Synthetic queue incident','${asOf}'::timestamptz-${hours}*interval '1 hour','${asOf}'::timestamptz-interval '2 minutes',${level ?? "NULL"},${level ? `'${asOf}'::timestamptz-interval '1 minute'` : "NULL"});`);
}
const run = (at = asOf) =>
  json(db(`SELECT public.advance_trainer_escalations('${at}'::timestamptz);`));
const setPolicy = (patch) =>
  db(
    `UPDATE app_settings SET value=value||'${JSON.stringify(patch)}'::jsonb WHERE key='trainer_coverage';`,
  );
async function bundle(file) {
  const result = await build({
    entryPoints: [file],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    define: {
      fetch: "globalThis.__autoProvider",
      "console.error": "globalThis.__autoError",
    },
    plugins: [
      {
        name: "isolated-sdk",
        setup(api) {
          api.onResolve({ filter: /^https:\/\/esm.sh/ }, () => ({
            path: "sdk",
            namespace: "mock",
          }));
          api.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
            loader: "js",
            contents:
              "export const createClient=(...args)=>globalThis.__autoClient(...args);",
          }));
        },
      },
    ],
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}
async function request(
  token = "synthetic-service",
  input = { action: "dispatchEscalationNotifications" },
  header = true,
) {
  const response = await endpoint(
    new Request("http://local.invalid", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(header ? { "X-Trainer-Escalation-Job": "1" } : {}),
      },
      body: JSON.stringify(input),
    }),
  );
  return { status: response.status, body: await response.json() };
}
before(async () => {
  sandbox = await installedSandbox();
  const installed = read(
    "SELECT jsonb_build_object('yes',to_regprocedure('public.advance_trainer_escalations(timestamptz,integer)') IS NOT NULL);",
  );
  if (!installed.yes)
    db(
      "BEGIN;" +
        readFileSync(
          `supabase/migrations/${automaticEscalationMigration}`,
          "utf8",
        ) +
        "COMMIT;",
    );
  const enriched = read(
    "SELECT jsonb_build_object('yes',position('''affected_class''' IN prosrc)>0) FROM pg_proc WHERE oid='public.trainer_escalation_notification_context(uuid)'::regprocedure;",
  );
  if (!enriched.yes)
    db(
      "BEGIN;" +
        readFileSync(
          `supabase/migrations/${escalationDeliveryMigration}`,
          "utf8",
        ) +
        "COMMIT;",
    );
  db(`INSERT INTO "Admin"(id,phone,name,is_admin) VALUES('${abhishek}','919999991003','Abhishek',true),('00000000-0000-4000-8000-000000000099','919999991099','Abhishek',true);
 INSERT INTO "User"(id,phone,name,admin_id,created_by_admin_id) VALUES('${sourabh}','919999991001','Sourabh','${abhishek}','${abhishek}'),('${austin}','919999991002','Austin','${abhishek}','${abhishek}');
 INSERT INTO trainer_coverage_escalation_owners(escalation_level,user_id,admin_id) VALUES(1,'${sourabh}',NULL),(2,'${austin}',NULL),(3,NULL,'${abhishek}');
 DO $$ DECLARE j bigint; BEGIN IF NOT EXISTS(SELECT 1 FROM cron.job WHERE jobname='trainer-coverage-escalation') THEN j:=cron.schedule('trainer-coverage-escalation','* * * * *','SELECT public.run_trainer_escalation_job();'); PERFORM cron.alter_job(j,active:=false); END IF; END $$;`);
  const token = sandbox.token({ role: "service_role" });
  service = reassignmentDbClient(sandbox, token, {
    actorId: "00000000-0000-4000-8000-000000000001",
    fault: ({ table, method, body }) =>
      (logFailure &&
        table === "notification_log" &&
        method === "POST" &&
        body.channel === "whatsapp") ||
      (outcomeFailure &&
        table === "trainer_reallocation_event" &&
        method === "PATCH"),
  });
  globalThis.Deno = {
    env: {
      get: (key) =>
        ({
          SUPABASE_URL: "http://local-synthetic.invalid",
          SUPABASE_ANON_KEY: "synthetic-anon",
          SUPABASE_SERVICE_ROLE_KEY: "synthetic-service",
          HELTAR_API_KEY: "synthetic-provider-secret",
          TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS:
            String(notificationDisabled),
        })[key],
    },
    serve: (fn) => {
      endpoint = fn;
    },
  };
  globalThis.__autoClient = () => service;
  globalThis.__autoError = () => {};
  globalThis.__autoProvider = async (url, options) => {
    assert.equal(url, "https://api.heltar.com/v1/messages/send");
    provider.push(JSON.parse(options.body));
    return {
      ok: !providerFailure,
      status: providerFailure ? 500 : 200,
      text: async () =>
        providerFailure ? "Bearer synthetic-provider-secret rejected" : "{}",
    };
  };
  worker = (
    await bundle(
      "supabase/functions/trainer-reallocation/escalation-notifications.ts",
    )
  ).dispatchEscalationNotifications;
  await bundle("supabase/functions/trainer-reallocation/index.ts");
  const original = endpoint;
  await bundle("supabase/functions/send-message/index.ts");
  messageEndpoint = endpoint;
  endpoint = original;
});
after(async () => {
  if (sandbox) await sandbox.cleanup();
});
beforeEach(() => {
  notificationDisabled = true;
  providerFailure = false;
  logFailure = false;
  outcomeFailure = false;
  provider.length = 0;
  db(`TRUNCATE trainer_reallocation,trainer_reallocation_event,notification_log CASCADE;
 UPDATE "Instructor" SET status='inactive',enabled=true WHERE id_instructor='${source}';
 UPDATE "Learner" SET enabled=true WHERE id='${learner}';
 UPDATE enrollment SET status='active',payment_status='half_paid',unlocked_lessons=ARRAY[1,2] WHERE id='${enrollment}';
 UPDATE "Schedule" SET status='booked',started_at=NULL,ended_at=NULL,"isTentative"=false WHERE id=100;
 INSERT INTO app_settings(key,value) VALUES('trainer_coverage','${JSON.stringify(policy)}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
 DELETE FROM app_settings WHERE key LIKE 'whatsapp_trainer_coverage_escalation%';
 UPDATE trainer_coverage_escalation_owners SET
  user_id=CASE escalation_level WHEN 1 THEN '${sourabh}'::uuid WHEN 2 THEN '${austin}'::uuid END,
  admin_id=CASE WHEN escalation_level=3 THEN '${abhishek}'::uuid END;`);
  asOf = read("SELECT jsonb_build_object('at',clock_timestamp());").at;
});

for (const [hours, expected] of [
  [0, null],
  [23.999999, null],
  [24, 1],
  [30, 1],
  [35.999999, 1],
  [36, 2],
  [42, 2],
  [47.999999, 2],
  [48, 3],
  [72, 3],
])
  test(`total age ${hours}h selects ${expected ?? "General Queue"}`, () => {
    seed(hours);
    const before = current();
    const result = run();
    const after = current();
    assert.equal(after.escalation_level, expected, JSON.stringify(result));
    assert.equal(after.created_at, before.created_at);
    assert.equal(after.updated_at, before.updated_at);
    assert.equal(after.status, before.status);
    assert.equal(events().length, expected ? 1 : 0);
    assert.equal(result.event_ids.length, expected ? 1 : 0);
    if (expected) {
      assert(Date.parse(after.escalated_to_level_at) >= Date.parse(asOf));
      assert.equal(events()[0].new_slot.queue_entered_at, before.created_at);
    }
  });
for (const [age, level] of [
  [30, 1],
  [40, 2],
  [72, 3],
  [25, 3],
])
  test(`existing level ${level} at age ${age}h is never reset/downgraded`, () => {
    seed(age, level);
    const before = current();
    run();
    run();
    assert.deepEqual(current(), before);
    assert.equal(events().length, 0);
  });
test("24/36/48 decisions use one original queue clock, not current-level entry time", () => {
  const now = asOf;
  const created = read(
    `SELECT jsonb_build_object('at','${now}'::timestamptz-interval '48 hours');`,
  ).at;
  seed(48);
  const first = read(
    `SELECT jsonb_build_object('at','${now}'::timestamptz-interval '24 hours');`,
  ).at;
  run(first);
  assert.equal(current().escalation_level, 1);
  const second = read(
    `SELECT jsonb_build_object('at','${now}'::timestamptz-interval '12 hours');`,
  ).at;
  run(second);
  assert.equal(current().escalation_level, 2);
  run(now);
  assert.equal(current().escalation_level, 3);
  assert.equal(current().created_at, created);
  assert.equal(events().length, 3);
});
test("old General Queue catches up directly to L3 with only one actual, non-backdated event", () => {
  seed(240);
  run();
  const list = events();
  assert.equal(list.length, 1);
  assert.equal(list[0].previous_slot.escalation_level, null);
  assert.equal(list[0].new_slot.escalation_level, 3);
  assert(Date.parse(list[0].created_at) >= Date.parse(asOf));
});
test("re-running timing and notification jobs is idempotent", async () => {
  seed(50);
  run();
  await worker(service);
  const row = current(),
    audit = events(),
    messages = logs();
  run();
  await worker(service);
  assert.deepEqual(current(), row);
  assert.deepEqual(events(), audit);
  assert.deepEqual(logs(), messages);
});
test("thresholds are read from app_settings, with no runtime hour fallbacks", () => {
  setPolicy({
    escalation_l1_total_hours: 2,
    escalation_l2_total_hours: 3,
    escalation_l3_total_hours: 4,
  });
  seed(3);
  run();
  assert.equal(current().escalation_level, 2);
});
for (const patch of [
  { escalation_l2_total_hours: null },
  { escalation_l1_total_hours: "24" },
  { escalation_l1_total_hours: 0 },
  { escalation_l2_total_hours: 48 },
  { escalation_l3_total_hours: 12 },
])
  test(`bad threshold configuration fails closed: ${JSON.stringify(patch)}`, () => {
    seed(50);
    setPolicy(patch);
    assert.throws(run);
    assert.equal(current().escalation_level, null);
    assert.equal(events().length, 0);
  });
test("disabled policy and paused cron are independent safety gates", () => {
  seed(50);
  setPolicy({ escalation_job_enabled: false });
  assert.equal(run().status, "disabled");
  assert.equal(current().escalation_level, null);
  const job = read(
    "SELECT jsonb_build_object('active',active,'schedule',schedule,'command',command) FROM cron.job WHERE jobname='trainer-coverage-escalation';",
  );
  assert.equal(job.active, false);
  assert.equal(job.schedule, "* * * * *");
  assert.equal(job.command, "SELECT public.run_trainer_escalation_job();");
});
for (const status of ["resolved", "reallocated"])
  test(`${status} cases are not escalated`, () => {
    seed(60, null, status);
    run();
    assert.equal(current().escalation_level, null);
    assert.equal(events().length, 0);
  });
for (const change of [
  "UPDATE \"Schedule\" SET status='completed';",
  'UPDATE "Schedule" SET ended_at=clock_timestamp();',
  'UPDATE "Schedule" SET "isTentative"=true;',
  "UPDATE enrollment SET payment_status='pending',unlocked_lessons='{}';",
  'UPDATE "Learner" SET enabled=false;',
  "UPDATE \"Instructor\" SET status='active';",
])
  test(`canonical eligibility excludes: ${change}`, () => {
    seed(60);
    db(change);
    run();
    assert.equal(current().escalation_level, null);
    assert.equal(events().length, 0);
  });
test("original audit history is not rewritten or converted to fake escalation events", () => {
  seed(60);
  db(
    `INSERT INTO trainer_reallocation_event(reallocation_id,learner_id,status,reason,created_at) VALUES('${caseId}','${learner}','no_replacement','Historical original event',now()-interval '3 days');`,
  );
  const before = read("SELECT to_jsonb(e) FROM trainer_reallocation_event e;");
  run();
  assert.deepEqual(
    read(
      "SELECT to_jsonb(e) FROM trainer_reallocation_event e WHERE reason='Historical original event';",
    ),
    before,
  );
  assert.equal(events().length, 1);
});
for (const [age, owner, type] of [
  [24, sourabh, "user_id"],
  [36, austin, "user_id"],
  [48, abhishek, "admin_id"],
])
  test(`level owner at ${age}h is exact configured ${type}, not a name/creator`, async () => {
    seed(age);
    run();
    const e = events()[0];
    assert.equal(e.new_slot["owner_" + type], owner);
    await worker(service);
    for (const log of logs()) {
      assert.equal(log[type], owner);
      assert.equal(log.reallocation_event_id, e.id);
      assert.equal(log.learner_id, null);
      assert.equal(log.instructor_id, null);
    }
  });
test("each actual bump attempts both channels; local disable logs failed WhatsApp and persisted in-app without provider HTTP", async () => {
  seed(24);
  run();
  const result = await worker(service);
  assert.equal(result.claimed, 1);
  assert.equal(provider.length, 0);
  const list = logs();
  assert.equal(list.length, 2);
  assert.equal(list.find((r) => r.channel === "in_app").status, "sent");
  assert.equal(list.find((r) => r.channel === "whatsapp").status, "failed");
  assert.match(
    list.find((r) => r.channel === "whatsapp").error_message,
    /disabled/,
  );
  assert.equal(current().escalation_level, 1);
});
test("notification before any actual transition is impossible", async () => {
  seed(12);
  run();
  await worker(service);
  assert.equal(logs().length, 0);
  assert.equal(provider.length, 0);
});
test("missing approved WhatsApp template fails visibly, not with invented copy", async () => {
  notificationDisabled = false;
  seed(24);
  run();
  await worker(service);
  assert.equal(provider.length, 0);
  assert.match(
    logs().find((r) => r.channel === "whatsapp").error_message,
    /Approved escalation WhatsApp template/,
  );
  assert.equal(logs().find((r) => r.channel === "in_app").status, "sent");
});
function template() {
  for (const level of [1, 2, 3]) {
    const value = {
      name: `trainer_coverage_escalation_l${level}`,
      language: "en",
      content: approvedBodies[level],
    };
    db(
      `INSERT INTO app_settings(key,value) VALUES('whatsapp_trainer_coverage_escalation_l${level}_template','${JSON.stringify(value).replaceAll("'", "''")}');`,
    );
  }
}
test("local configuration definitions preserve all exact approved bodies, names, language and six placeholders in order", async () => {
  const configured = await approvedEscalationSettings();
  assert.equal(Object.keys(configured).length, 3);
  for (const level of [1, 2, 3]) {
    const expected = {
      name: `trainer_coverage_escalation_l${level}`,
      language: "en",
      content: approvedBodies[level],
    };
    assert.deepEqual(
      configured[`whatsapp_${expected.name}_template`],
      expected,
    );
    assert.deepEqual(
      expected.content.match(/\{\{\d+\}\}/g),
      [1, 2, 3, 4, 5, 6].map((n) => `{{${n}}}`),
    );
  }
});
test("existing Heltar path sends only to the exact User owner with approved configured template (mock provider only)", async () => {
  notificationDisabled = false;
  template();
  seed(36);
  run();
  await worker(service);
  assert.equal(provider.length, 1);
  const sent = provider[0].messages[0];
  assert.equal(sent.clientWaNumber, "919999991002");
  assert.equal(sent.templateName, "trainer_coverage_escalation_l2");
  assert.deepEqual(
    sent.variables[0].parameters.map((p) => p.text),
    [
      "Austin",
      "Phase0 synthetic learner",
      "15/05/2035",
      "9:00 AM",
      "Phase0 source",
      "Synthetic queue incident",
    ],
  );
  assert(logs().every((r) => r.status === "sent"));
});
for (const [age, level, owner, kind, phone] of [
  [24, 1, sourabh, "user_id", "919999991001"],
  [36, 2, austin, "user_id", "919999991002"],
  [48, 3, abhishek, "admin_id", "919999991003"],
])
  test(`L${level} delivers exactly one level-specific WhatsApp and one in-app record to its configured owner only`, async () => {
    notificationDisabled = false;
    template();
    seed(age);
    run();
    await worker(service);
    assert.equal(provider.length, 1);
    const sent = provider[0].messages[0];
    assert.equal(sent.clientWaNumber, phone);
    assert.equal(sent.templateName, `trainer_coverage_escalation_l${level}`);
    assert.equal(sent.templateContent, approvedBodies[level]);
    assert.equal(sent.languageCode, "en");
    const values = sent.variables[0].parameters.map((p) => p.text);
    assert.deepEqual(values, [
      level === 1 ? "Sourabh" : level === 2 ? "Austin" : "Abhishek",
      "Phase0 synthetic learner",
      "15/05/2035",
      "9:00 AM",
      "Phase0 source",
      "Synthetic queue incident",
    ]);
    assert(
      values.every(
        (v) =>
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            v,
          ),
      ),
    );
    if (level === 2)
      assert.equal(owner, "bdd95e76-db55-48c1-8c42-bbfde87ddd8c");
    const rows = logs();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.channel).sort(), ["in_app", "whatsapp"]);
    for (const row of rows) {
      assert.equal(row[kind], owner);
      assert.equal(row.status, "sent");
      assert.equal(
        [row.learner_id, row.instructor_id, row.user_id, row.admin_id].filter(
          Boolean,
        ).length,
        1,
      );
      assert.equal(row.payload.level, level);
      assert.equal(row.reallocation_event_id, events()[0].id);
    }
    // No manager, creator Admin, same-name Admin or other team member is added.
    assert.equal(new Set(rows.map((r) => r.user_id ?? r.admin_id)).size, 1);
  });
test("WhatsApp uses canonical changed display values, formatted start time and escalation reason in exact order", async () => {
  notificationDisabled = false;
  template();
  seed(36);
  // Synthetic fixture setup only, inside the network=none disposable clone.
  db(`BEGIN; SET LOCAL session_replication_role=replica;
      UPDATE "User" SET name='Configured runtime owner' WHERE id='${austin}';
      UPDATE "Learner" SET name='Runtime learner' WHERE id='${learner}';
      UPDATE "Instructor" SET name='Runtime trainer' WHERE id_instructor='${source}';
      UPDATE "Schedule" SET start_time='13:30:00',end_time='14:30:00' WHERE id=100;
      UPDATE trainer_reallocation SET escalation_reason='Approved leave: no eligible replacement'; COMMIT;`);
  try {
    run();
    await worker(service);
    assert.equal(provider.length, 1);
    assert.deepEqual(
      provider[0].messages[0].variables[0].parameters.map((p) => p.text),
      [
        "Configured runtime owner",
        "Runtime learner",
        "15/05/2035",
        "1:30 PM",
        "Runtime trainer",
        "Approved leave: no eligible replacement",
      ],
    );
  } finally {
    db(`BEGIN; SET LOCAL session_replication_role=replica;
        UPDATE "User" SET name='Austin' WHERE id='${austin}';
        UPDATE "Learner" SET name='Phase0 synthetic learner' WHERE id='${learner}';
        UPDATE "Instructor" SET name='Phase0 source' WHERE id_instructor='${source}';
        UPDATE "Schedule" SET start_time='09:00:00',end_time='10:00:00' WHERE id=100; COMMIT;`);
  }
});
for (const [label, change, restore] of [
  [
    "learner name",
    `UPDATE "Learner" SET name='' WHERE id='${learner}';`,
    `UPDATE "Learner" SET name='Phase0 synthetic learner' WHERE id='${learner}';`,
  ],
  [
    "previous trainer name",
    `UPDATE "Instructor" SET name='' WHERE id_instructor='${source}';`,
    `UPDATE "Instructor" SET name='Phase0 source' WHERE id_instructor='${source}';`,
  ],
  [
    "reason",
    "UPDATE trainer_reallocation SET reason='',escalation_reason=NULL;",
    "SELECT 1;",
  ],
])
  test(`missing canonical ${label} fails WhatsApp without fallback and preserves the owner's in-app notification and committed level`, async () => {
    notificationDisabled = false;
    template();
    seed(24);
    db(change);
    try {
      run();
      await worker(service);
      assert.equal(current().escalation_level, 1);
      assert.equal(provider.length, 0);
      const rows = logs();
      assert.equal(rows.length, 2);
      assert(rows.every((r) => r.user_id === sourabh && r.admin_id === null));
      assert.equal(rows.find((r) => r.channel === "in_app").status, "sent");
      assert.equal(rows.find((r) => r.channel === "whatsapp").status, "failed");
      assert.match(
        rows.find((r) => r.channel === "whatsapp").error_message,
        new RegExp(label),
      );
    } finally {
      db(restore);
    }
  });
test("same placeholders with changed approved wording are rejected, never silently sent", async () => {
  notificationDisabled = false;
  template();
  db(
    `UPDATE app_settings SET value=jsonb_set(value,'{content}',to_jsonb(value->>'content'||' Changed copy')) WHERE key='whatsapp_trainer_coverage_escalation_l1_template';`,
  );
  seed(24);
  run();
  await worker(service);
  assert.equal(provider.length, 0);
  assert.equal(logs().find((r) => r.channel === "in_app").status, "sent");
  assert.match(
    logs().find((r) => r.channel === "whatsapp").error_message,
    /exact approved 6-variable body required/,
  );
});
test("in-app payload contains trusted learner/class/trainer/reason/action/reference/timestamps without contact data", async () => {
  seed(36);
  db(
    "UPDATE trainer_reallocation SET escalation_reason='no_replacement:No eligible trainer';",
  );
  run();
  await worker(service);
  const row = logs().find((r) => r.channel === "in_app"),
    n = row.payload.notification;
  assert.equal(row.user_id, austin);
  assert.equal(n.version, 1);
  assert.equal(n.level, 2);
  assert.deepEqual(n.learner, {
    id: learner,
    name: "Phase0 synthetic learner",
  });
  assert.equal(n.affected_class.id, 100);
  assert.equal(n.affected_class.date, "2035-05-15");
  assert.equal(n.affected_class.start_time, "09:00:00");
  assert.equal(n.affected_class.end_time, "10:00:00");
  assert.equal(n.affected_class.timezone, "Asia/Kolkata");
  assert.deepEqual(n.previous_trainer, { id: source, name: "Phase0 source" });
  assert.equal(n.escalation_reason, "no_replacement:No eligible trainer");
  assert.equal(n.case_id, caseId);
  assert.equal(n.reference_id, caseId);
  assert.equal(n.timestamp, events()[0].created_at);
  assert.equal(n.queue_entered_at, current().created_at);
  assert.equal(n.level_entered_at, current().escalated_to_level_at);
  assert.match(n.required_action, /Review.*replacement or reschedule/);
  assert(!JSON.stringify(n).includes("phone"));
  assert(!JSON.stringify(n).includes("919999991"));
});
test("each stage transition notifies only its new owner, never previous owners or the General Queue", async () => {
  notificationDisabled = false;
  template();
  seed(48);
  const first = read(
    `SELECT jsonb_build_object('at','${asOf}'::timestamptz-interval '24 hours');`,
  ).at;
  const second = read(
    `SELECT jsonb_build_object('at','${asOf}'::timestamptz-interval '12 hours');`,
  ).at;
  for (const at of [first, second, asOf]) {
    run(at);
    await worker(service);
  }
  assert.deepEqual(
    provider.map((p) => p.messages[0].clientWaNumber),
    ["919999991001", "919999991002", "919999991003"],
  );
  assert.deepEqual(
    provider.map((p) => p.messages[0].templateName),
    [1, 2, 3].map((l) => `trainer_coverage_escalation_l${l}`),
  );
  assert.equal(logs().length, 6);
  const before = logs();
  run();
  await worker(service);
  assert.deepEqual(logs(), before);
  assert.equal(provider.length, 3);
});
test("delayed General Queue to L3 sends ONLY the L3 template and in-app record to the exact Abhishek Admin", async () => {
  notificationDisabled = false;
  template();
  seed(240);
  run();
  await worker(service);
  assert.equal(events().length, 1);
  assert.equal(events()[0].previous_slot.escalation_level, null);
  assert.equal(provider.length, 1);
  assert.equal(
    provider[0].messages[0].templateName,
    "trainer_coverage_escalation_l3",
  );
  assert.equal(provider[0].messages[0].clientWaNumber, "919999991003");
  assert.equal(logs().length, 2);
  assert(logs().every((r) => r.admin_id === abhishek && r.user_id === null));
});
test("generic legacy template or wrong-level approved name cannot be used as a fallback", async () => {
  notificationDisabled = false;
  template();
  db(
    `INSERT INTO app_settings(key,value) VALUES('whatsapp_trainer_coverage_escalation_template','{"name":"trainer_coverage_escalation","language":"en","content":"Legacy generic fixture {{1}} {{2}} {{3}}"}');`,
  );
  db(
    "UPDATE app_settings SET value=jsonb_set(value,'{name}','\"trainer_coverage_escalation_l1\"') WHERE key='whatsapp_trainer_coverage_escalation_l2_template';",
  );
  seed(36);
  run();
  await worker(service);
  assert.equal(provider.length, 0);
  assert.equal(logs().find((r) => r.channel === "in_app").status, "sent");
  assert.match(
    logs().find((r) => r.channel === "whatsapp").error_message,
    /trainer_coverage_escalation_l2/,
  );
});
test("routing changes after a queued transition never send to its former owner or broadcast to replacements", async () => {
  notificationDisabled = false;
  template();
  seed(24);
  run();
  db(
    `UPDATE trainer_coverage_escalation_owners SET user_id='${austin}' WHERE escalation_level=1;`,
  );
  await worker(service);
  assert.equal(provider.length, 0);
  assert.equal(logs().length, 0);
  assert.deepEqual(events()[0].notifications, {
    whatsapp: "skipped",
    in_app: "skipped",
  });
});
test("unavailable previous trainer is NULL in-app and fails WhatsApp instead of inventing a fallback", async () => {
  notificationDisabled = false;
  template();
  seed(24);
  run();
  db(
    "UPDATE trainer_reallocation_event SET previous_instructor_id=NULL WHERE status='escalated';",
  );
  await worker(service);
  assert.equal(
    logs().find((r) => r.channel === "in_app").payload.notification
      .previous_trainer,
    null,
  );
  assert.equal(provider.length, 0);
  assert.equal(current().escalation_level, 1);
  assert.equal(logs().find((r) => r.channel === "in_app").status, "sent");
  assert.match(
    logs().find((r) => r.channel === "whatsapp").error_message,
    /previous trainer name/,
  );
});
test("an eligible unscheduled case never borrows its last class date/time for WhatsApp", async () => {
  notificationDisabled = false;
  template();
  seed(24);
  // No invented future class: canonical Phase 1 exposes a last-assignment
  // anchor for this unscheduled learner, not an affected class/date/time.
  db(`BEGIN; SET LOCAL session_replication_role=replica;
      UPDATE "Schedule" SET date=current_date-10,status='completed',started_at=(current_date-10+time '09:00') AT TIME ZONE 'Asia/Kolkata',ended_at=(current_date-10+time '10:00') AT TIME ZONE 'Asia/Kolkata' WHERE id=100;
      UPDATE trainer_reallocation SET schedule_id=NULL; COMMIT;`);
  try {
    run();
    await worker(service);
    assert.equal(current().escalation_level, 1);
    assert.equal(provider.length, 0);
    const inApp = logs().find((r) => r.channel === "in_app");
    assert.equal(inApp.status, "sent");
    assert.equal(inApp.user_id, sourabh);
    assert.equal(inApp.payload.notification.affected_class, null);
    assert.match(
      logs().find((r) => r.channel === "whatsapp").error_message,
      /class date, class time/,
    );
  } finally {
    db(`BEGIN; SET LOCAL session_replication_role=replica;
        UPDATE "Schedule" SET date='2035-05-15',status='booked',started_at=NULL,ended_at=NULL WHERE id=100; COMMIT;`);
  }
});
test("provider failure never rolls back a bump or prevents the in-app attempt; errors redact credentials", async () => {
  notificationDisabled = false;
  providerFailure = true;
  template();
  seed(36);
  run();
  await worker(service);
  assert.equal(current().escalation_level, 2);
  assert.equal(events().length, 1);
  assert.equal(logs().find((r) => r.channel === "in_app").status, "sent");
  const failure = logs().find((r) => r.channel === "whatsapp");
  assert.equal(failure.status, "failed");
  assert(!failure.error_message.includes("synthetic-provider-secret"));
});
test("a logging failure blocks untracked WhatsApp, not the committed bump or other channel", async () => {
  notificationDisabled = false;
  logFailure = true;
  template();
  seed(24);
  run();
  await worker(service);
  assert.equal(current().escalation_level, 1);
  assert.equal(provider.length, 0);
  assert.equal(logs().find((r) => r.channel === "in_app").status, "sent");
});
test("outcome write failure retains the send-once claim and cannot duplicate attempts", async () => {
  outcomeFailure = true;
  seed(24);
  run();
  await worker(service);
  const rows = logs();
  await worker(service);
  assert.equal(logs().length, rows.length);
  assert(events()[0].notification_claimed_at);
});
test("already superseded transition is skipped, never routed to the wrong stage owner", async () => {
  seed(48);
  const early = read(
    `SELECT jsonb_build_object('at','${asOf}'::timestamptz-interval '24 hours');`,
  ).at;
  run(early);
  run();
  await worker(service);
  assert.equal(events().length, 2);
  assert.equal(logs().length, 2);
  assert(logs().every((r) => r.admin_id === abhishek));
});
test("resolved/completed before delivery is skipped and produces no external send", async () => {
  seed(24);
  run();
  db("UPDATE trainer_reallocation SET status='resolved';");
  await worker(service);
  assert.equal(logs().length, 0);
  assert.equal(provider.length, 0);
});
test("competing workers atomically claim one committed event", async () => {
  seed(24);
  run();
  await Promise.all([worker(service), worker(service)]);
  assert.equal(logs().length, 2);
});
test("one event/channel cannot produce duplicate log rows", async () => {
  seed(24);
  run();
  await worker(service);
  const e = events()[0];
  assert.throws(
    () =>
      db(
        `INSERT INTO notification_log(user_id,reallocation_event_id,message_type,channel) VALUES('${sourabh}','${e.id}','TRAINER_COVERAGE_ESCALATION','in_app');`,
      ),
    /duplicate key/,
  );
});
test("cron SQL entry point commits bumps even when notification delivery is unconfigured", () => {
  seed(24);
  const result = json(db("SELECT public.run_trainer_escalation_job();"));
  assert.equal(current().escalation_level, 1);
  assert.equal(result.notification_dispatch, "unconfigured");
});
test("SQL engine, claim and context RPCs are unavailable to ordinary browsers", () => {
  for (const call of [
    "SELECT public.advance_trainer_escalations();",
    "SELECT public.run_trainer_escalation_job();",
    `SELECT public.claim_trainer_escalation_notification('${caseId}');`,
    `SELECT public.trainer_escalation_notification_context('${caseId}');`,
  ])
    assert.throws(
      () => db(`BEGIN; SET LOCAL ROLE authenticated;${call}ROLLBACK;`),
      /permission denied/,
    );
});
test("internal worker rejects human/JWT-role spoofing and body-supplied identities", async () => {
  seed(24);
  run();
  assert.equal((await request("human-token")).status, 401);
  assert.equal(logs().length, 0);
  assert.equal(
    (
      await request("synthetic-service", {
        action: "dispatchEscalationNotifications",
        user_id: austin,
      })
    ).status,
    400,
  );
  assert.equal(logs().length, 0);
});
test("authenticated internal worker uses same post-commit sender without calling an assignment RPC", async () => {
  seed(24);
  run();
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.body.claimed, 1);
  assert.equal(logs().length, 2);
  assert.equal(current().status, "no_replacement");
});
test("generic send-message endpoint refuses escalation types, so browser retries cannot bypass event claims", async () => {
  seed(24);
  run();
  const response = await messageEndpoint(
    new Request("http://local.invalid", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message_type: "TRAINER_COVERAGE_ESCALATION",
        user_id: sourabh,
      }),
    }),
  );
  assert.equal(response.status, 403);
  assert.equal(logs().length, 0);
});
test("Phase 2 recipient security is preserved while adding typed User/Admin recipients", () => {
  verifyNotificationCatalog(notificationCatalog(sandbox.db));
});
test(
  "actual pg_cron runs the configured job in the isolated clone, never in the primary DB",
  { timeout: 100000 },
  async () => {
    seed(24);
    db(
      "SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname='trainer-coverage-escalation'),active:=true);",
    );
    try {
      const deadline = Date.now() + 85000;
      while (Date.now() < deadline && current().escalation_level === null)
        await wait(1000);
      assert.equal(
        current().escalation_level,
        1,
        "Recurring pg_cron did not execute the timing job",
      );
      assert.equal(events().length, 1);
      await worker(service);
      assert.equal(logs().length, 2);
      assert.equal(provider.length, 0);
    } finally {
      db(
        "SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname='trainer-coverage-escalation'),active:=false);",
      );
    }
  },
);
test("existing authorized Notification History resolves User/Admin recipients without exposing contacts or payload", async () => {
  seed(36);
  run();
  await worker(service);
  const previousClient = globalThis.__autoClient;
  const previousEndpoint = endpoint;
  const serviceToken = sandbox.token({ role: "service_role" });
  const callerToken = sandbox.token({
    role: "authenticated",
    sub: "00000000-0000-4000-8000-000000000001",
    phone: "910000000001",
  });
  globalThis.__autoClient = (_url, key, options) =>
    sdkClient(
      "http://local-synthetic.invalid",
      key === "synthetic-service" ? serviceToken : sandbox.anon,
      {
        ...options,
        global: {
          ...options?.global,
          fetch: async (input, init) => {
            const url = new URL(typeof input === "string" ? input : input.url);
            assert.equal(url.origin, "http://local-synthetic.invalid");
            const method = init?.method ?? "GET";
            assert(
              method === "GET" ||
                (method === "POST" &&
                  url.pathname === "/rest/v1/rpc/can_reallocate_trainers"),
            );
            const headers = new Headers(init?.headers);
            const result = sandbox.request(url.pathname + url.search, {
              method,
              body: init?.body,
              token: headers.get("Authorization")?.replace(/^Bearer /, ""),
            });
            return new Response(result.text, {
              status: result.status,
              headers: { "Content-Type": "application/json" },
            });
          },
        },
      },
    );
  try {
    await bundle("supabase/functions/notification-history/index.ts");
    for (const search of ["Austin", austin]) {
      const response = await endpoint(
        new Request("http://local.invalid", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${callerToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            recipient: "all",
            status: "all",
            page: 0,
            search,
          }),
        }),
      );
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.rows.length, 2);
      for (const row of body.rows) {
        assert.equal(row.user_id, austin);
        assert.equal(row.user.name, "Austin");
        assert(!("payload" in row));
        assert(!("phone" in row.user));
      }
    }
  } finally {
    globalThis.__autoClient = previousClient;
    endpoint = previousEndpoint;
  }
});
test("no case clone, account provisioning, permission grants or hardcoded owner IDs in engine/worker", () => {
  assert.equal(
    read("SELECT jsonb_build_object('n',count(*)) FROM \"User\";").n,
    2,
  );
  assert.equal(
    read(
      "SELECT jsonb_build_object('exists',to_regclass('public.reallocation_escalations') IS NOT NULL);",
    ).exists,
    false,
  );
  for (const file of [
    `supabase/migrations/${automaticEscalationMigration}`,
    "supabase/functions/trainer-reallocation/escalation-notifications.ts",
  ])
    for (const id of [sourabh, austin, abhishek])
      assert(!readFileSync(file, "utf8").includes(id));
});
