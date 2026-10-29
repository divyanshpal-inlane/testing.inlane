// node --test tests/notifications/trainer-coverage-app-settings-db.test.mjs
// Installed LOCAL schema in a network=none clone; synthetic records only.
// Never applies the migration to the working local DB or production.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";

import { approvedEscalationSettings } from "../../scripts/configure-local-escalation-templates.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const migration =
  "supabase/migrations/20261026120000_seed_trainer_coverage_app_settings.sql";
const body = readFileSync(migration, "utf8");
const literal = (s) => `'${s.replaceAll("'", "''")}'`;
const expected = JSON.parse(
  body.match(/\$templates\$\s*([\s\S]*?)\$templates\$::jsonb/)[1],
);
const keys = Object.keys(expected);
const keyList = keys.map(literal).join(",");
const policy = {
  stuck_risk_window_hours: 36,
  stuck_no_class_threshold_days: 5,
  reallocation_sla_hours: 24,
  reschedule_search_window_days: 7,
  repeated_reschedule_trigger: 3,
  trainer_caused_miss_trigger: 1,
  escalation_job_enabled: false,
  escalation_l1_total_hours: 24,
  escalation_l2_total_hours: 36,
  escalation_l3_total_hours: 48,
  custom_production_key: "preserve this",
};
let sandbox;
let httpCount = "NULL::bigint";
const json = (output) =>
  JSON.parse(
    output
      .split(/\r?\n/)
      .find((line) => line.startsWith("{") || line.startsWith("[")),
  );
const read = (statement) =>
  json(sql(sandbox.db, statement, { readOnly: true }));
const exec = (statement) => sql(sandbox.db, statement);
const apply = (source = body) => exec(source);
const settingRows = () =>
  read("SELECT jsonb_agg(to_jsonb(s) ORDER BY key) FROM app_settings s;");
const templates = () =>
  read(
    `SELECT coalesce(jsonb_object_agg(key,value),'{}') FROM app_settings WHERE key IN (${keyList});`,
  );
const protectedState = () =>
  read(`SELECT jsonb_build_object(
    'cases',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) FROM trainer_reallocation t),
    'events',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) FROM trainer_reallocation_event t),
    'logs',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) FROM notification_log t),
    'owners',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY escalation_level),'')) FROM trainer_coverage_escalation_owners t),
    'classes',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) FROM "Schedule" t),
    'learners',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) FROM "Learner" t),
    'instructors',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id_instructor),'')) FROM "Instructor" t),
    'auth',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) FROM auth.users t),
    'admin',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY phone),'')) FROM "Admin" t),
    'users',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) FROM "User" t),
    'admin_permissions',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) FROM admin_permissions t),
    'user_permissions',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) FROM user_permissions t),
    'jobs',(SELECT jsonb_agg(to_jsonb(t) ORDER BY jobid) FROM cron.job t),
    'http',${httpCount},
    'history',(SELECT md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY version),'')) FROM supabase_migrations.schema_migrations t),
    'functions',(SELECT md5(string_agg(concat_ws(':',p.oid::regprocedure::text,pg_get_functiondef(p.oid),p.proowner,p.proacl::text,p.prosecdef,p.proconfig::text),'' ORDER BY p.oid::regprocedure::text)) FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.prokind='f'),
    'table_security',(SELECT md5(string_agg(concat_ws(':',c.relname,c.relowner,c.relacl::text,c.relrowsecurity,c.relforcerowsecurity),'' ORDER BY c.relname)) FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r')
  );`);
const insertTemplate = (key, value) =>
  exec(
    `INSERT INTO app_settings(key,value) VALUES(${literal(key)},${literal(JSON.stringify(value))}::jsonb);`,
  );
const failsWithoutChanges = (pattern) => {
  const settingsBefore = settingRows();
  const otherBefore = protectedState();
  assert.throws(() => apply(), pattern);
  assert.deepEqual(settingRows(), settingsBefore);
  assert.deepEqual(protectedState(), otherBefore);
};

before(async () => {
  sandbox = await installedSandbox();
  if (
    read(
      "SELECT jsonb_build_object('exists',to_regclass('net.http_request_queue') IS NOT NULL);",
    ).exists
  )
    httpCount = "(SELECT count(*) FROM net.http_request_queue)";
  // Schema-only cloning intentionally does not copy the live policy or jobs.
  // These schedules use SELECT 1 only, not any application job or HTTP call.
  exec(`
    SELECT cron.schedule('phase0-stale-class-closeout','0 0 1 1 *','SELECT 1;');
    SELECT cron.schedule('trainer-coverage-escalation','0 0 1 1 *','SELECT 1;');
    SELECT cron.schedule('synthetic-unrelated-job','0 0 1 1 *','SELECT 1;');
    UPDATE cron.job SET active=false;
    INSERT INTO app_settings(key,value) VALUES('synthetic_unrelated_setting','{"enabled":true,"note":"unchanged"}');
  `);
});
beforeEach(() => {
  exec(`DELETE FROM app_settings WHERE key IN (${keyList});
    INSERT INTO app_settings(key,value) VALUES('trainer_coverage',${literal(JSON.stringify(policy))}::jsonb)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value;
    INSERT INTO app_settings(key,value) VALUES('phase0_closeout','{"enabled":false,"timezone":"Asia/Kolkata","started_without_end_policy":"review_only"}')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value;
    UPDATE cron.job SET active=false;`);
});
after(async () => {
  if (sandbox) await sandbox.cleanup();
});

test("migration includes only the five approved template settings with exact placeholder order", () => {
  assert.deepEqual(keys.sort(), [
    "whatsapp_reassignment_customer_template",
    "whatsapp_reassignment_trainer_template",
    "whatsapp_trainer_coverage_escalation_l1_template",
    "whatsapp_trainer_coverage_escalation_l2_template",
    "whatsapp_trainer_coverage_escalation_l3_template",
  ]);
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(key, `whatsapp_${value.name}_template`);
    assert.equal(value.language, "en");
    const count = key.includes("customer")
      ? 4
      : key.includes("reassignment_trainer")
        ? 5
        : 6;
    assert.deepEqual(
      value.content.match(/\{\{\d+\}\}/g),
      Array.from({ length: count }, (_, i) => `{{${i + 1}}}`),
    );
  }
});
test("escalation settings match the exact runtime definitions and LF line breaks", async () => {
  const canonical = await approvedEscalationSettings();
  for (const [key, value] of Object.entries(canonical)) {
    assert.deepEqual(expected[key], value);
    assert(!value.content.includes("\r"));
  }
});
test("reassignment bodies retain the approved customer/trainer copy", () => {
  assert.equal(
    expected.whatsapp_reassignment_customer_template.content,
    "Hi {{1}}, your upcoming driving class on {{2}} at {{3}} has been reassigned to a new Lane trainer, {{4}}, to ensure your training continues without delay. Full details are available in your Lane account. Thank you for your understanding.",
  );
  assert.equal(
    expected.whatsapp_reassignment_trainer_template.content,
    "Hi {{1}}, we’re pleased to let you know that a new driving class has been assigned to you with {{2}} on {{3}} at {{4}}. The pickup location is {{5}}. You can find the complete class details in your Lane app. Thank you.",
  );
});
test("fresh configuration inserts all five exact templates and nothing else", () => {
  const settingsBefore = settingRows();
  const otherBefore = protectedState();
  apply();
  assert.deepEqual(templates(), expected);
  assert.deepEqual(
    settingRows().filter((r) => !keys.includes(r.key)),
    settingsBefore,
  );
  assert.deepEqual(protectedState(), otherBefore);
});
test("replaying configuration is a true no-op including every setting timestamp", () => {
  apply();
  const rowsBefore = settingRows();
  const otherBefore = protectedState();
  apply();
  assert.deepEqual(settingRows(), rowsBefore);
  assert.deepEqual(protectedState(), otherBefore);
});
test("Windows CRLF and LF migration files store identical approved bodies", () => {
  apply(body.replace(/\r?\n/g, "\r\n"));
  assert.deepEqual(templates(), expected);
  const rowsBefore = settingRows();
  apply(body.replace(/\r\n/g, "\n"));
  assert.deepEqual(settingRows(), rowsBefore);
});
test("partial configuration fills missing templates without rewriting approved rows or extra keys", () => {
  const first = keys[0];
  insertTemplate(first, { ...expected[first], custom_metadata: "keep this" });
  const existing = settingRows().find((r) => r.key === first);
  apply();
  assert.deepEqual(
    settingRows().find((r) => r.key === first),
    existing,
  );
  assert.equal(Object.keys(templates()).length, 5);
});
for (const [label, change] of [
  ["wrong name", { name: "different_template" }],
  ["wrong language", { language: "hi" }],
  ["changed copy", { content: "Different approved copy" }],
  ["empty object", null],
  ["non-object value", []],
])
  test(`conflicting ${label} fails atomically instead of overwriting production configuration`, () => {
    const key = keys[2];
    const value =
      change === null
        ? {}
        : Array.isArray(change)
          ? change
          : { ...expected[key], ...change };
    insertTemplate(key, value);
    failsWithoutChanges(/Existing approved template differs/);
    assert.equal(Object.keys(templates()).length, 1);
  });
test("valid tuned policy values, legacy keys and booking_flow remain byte-for-byte intact", () => {
  exec(
    `UPDATE app_settings SET value=value||'{"stuck_risk_window_hours":48,"reschedule_search_window_days":11,"reschedule_window_days":9,"escalation_l1_total_hours":25,"escalation_l2_total_hours":37,"escalation_l3_total_hours":49}'::jsonb WHERE key='trainer_coverage';`,
  );
  const before = settingRows();
  apply();
  assert.deepEqual(
    settingRows().filter((r) => !keys.includes(r.key)),
    before,
  );
});
test("out-of-order installation refuses missing Phase 3 prerequisites without writes", () => {
  const settingsBefore = settingRows();
  const otherBefore = protectedState();
  const statements = body
    .replace(/^BEGIN;\r?$/m, "")
    .replace(/^COMMIT;\r?$/m, "");
  // Rename only inside this disposable transaction. ON_ERROR_STOP closes the
  // connection on the expected error, rolling back the rename and all writes.
  assert.throws(
    () =>
      exec(`BEGIN;
    ALTER FUNCTION public.trainer_coverage_escalation_queue(text,integer,uuid)
      RENAME TO synthetic_hidden_escalation_queue;
    ${statements}
    ROLLBACK;`),
    /Install\/reconcile the Phase 0\/1\/2\/3 migrations/,
  );
  assert.deepEqual(settingRows(), settingsBefore);
  assert.deepEqual(protectedState(), otherBefore);
});
test("missing closeout safety setting is refused rather than guessed or recreated", () => {
  exec("DELETE FROM app_settings WHERE key='phase0_closeout';");
  failsWithoutChanges(
    /Keep Trainer Coverage escalation and Phase 0 closeout paused/,
  );
});
test("missing canonical policy is refused without creating template settings", () => {
  exec("DELETE FROM app_settings WHERE key='trainer_coverage';");
  failsWithoutChanges(/Trainer coverage app_settings missing or invalid/);
});
test("invalid total-age policy is refused, never silently repaired", () => {
  exec(
    `UPDATE app_settings SET value=jsonb_set(value,'{escalation_l2_total_hours}','20') WHERE key='trainer_coverage';`,
  );
  failsWithoutChanges(/TOTAL-hour thresholds must be strictly increasing/);
});
test("enabled escalation policy is refused, not changed or executed", () => {
  exec(
    `UPDATE app_settings SET value=jsonb_set(value,'{escalation_job_enabled}','true') WHERE key='trainer_coverage';`,
  );
  failsWithoutChanges(
    /Keep Trainer Coverage escalation and Phase 0 closeout paused/,
  );
});
test("enabled closeout policy is refused, not changed or executed", () => {
  exec(
    `UPDATE app_settings SET value=jsonb_set(value,'{enabled}','true') WHERE key='phase0_closeout';`,
  );
  failsWithoutChanges(
    /Keep Trainer Coverage escalation and Phase 0 closeout paused/,
  );
});
for (const job of [
  "trainer-coverage-escalation",
  "phase0-stale-class-closeout",
])
  test(`active ${job} requires explicit operational review`, () => {
    exec(`UPDATE cron.job SET active=true WHERE jobname=${literal(job)};`);
    failsWithoutChanges(
      /Keep Trainer Coverage escalation and Phase 0 closeout paused/,
    );
  });
test("unrelated active production jobs are neither blocked nor disabled", () => {
  exec(
    "UPDATE cron.job SET active=true WHERE jobname='synthetic-unrelated-job';",
  );
  const before = protectedState();
  apply();
  assert.deepEqual(templates(), expected);
  assert.deepEqual(protectedState(), before);
});
