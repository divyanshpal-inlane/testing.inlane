// node --test tests/trainer-reallocation/migration-definitions-db.test.mjs
// Revised ORIGINAL migrations are validated in the isolated synthetic sandbox
// only. The application database and its migration history are never changed.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";

import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const dir = "supabase/migrations/";
const readSql = (name) =>
  readFileSync(dir + name, "utf8").replace(/\r\n/g, "\n");
const phase1 = readSql("20261021140000_phase1_stuck_and_sla.sql");
const operations = readSql(
  "20261018220000_complete_phase1_coverage_operations.sql",
);
const seed = readSql("20261026120000_seed_trainer_coverage_app_settings.sql");
const noOps = [
  "20261019090000_remove_trainer_coverage_sla.sql",
  "20261024120000_trainer_coverage_escalation_foundation.sql",
  "20261024150000_trainer_coverage_automatic_escalation.sql",
  "20261024160000_trainer_escalation_delivery_context.sql",
  "20261025180000_trainer_escalation_queue.sql",
];
const templateKeys = [
  "whatsapp_reassignment_customer_template",
  "whatsapp_reassignment_trainer_template",
];
let sandbox;
const exec = (text) => sql(sandbox.db, text);
const read = (text) =>
  JSON.parse(
    sql(sandbox.db, text, { readOnly: true })
      .split(/\r?\n/)
      .find((line) => line.startsWith("{") || line.startsWith("[")),
  );
const definition = (source, name) => {
  const start = source.search(
    new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${name}\\(`),
  );
  if (start < 0) return null;
  return source.slice(start, source.indexOf("$$;", start) + 3);
};
const orReplace = (text) =>
  text.replace(
    /^CREATE (?:OR REPLACE )?FUNCTION/,
    "CREATE OR REPLACE FUNCTION",
  );
const bodyHashes = () =>
  read(
    "SELECT jsonb_object_agg(proname,md5(regexp_replace(prosrc,'[[:space:]]+','','g'))) FROM pg_proc WHERE oid='public.trainer_coverage_case_status(jsonb)'::regprocedure;",
  );
const templates = () =>
  read(
    `SELECT jsonb_object_agg(key,value) FROM app_settings WHERE key IN (${templateKeys.map((k) => `'${k}'`)});`,
  );

before(async () => {
  sandbox = await installedSandbox();
});
after(async () => {
  if (sandbox) await sandbox.cleanup();
});

test("removed-feature migrations are documented no-ops and no active file defines retired objects", () => {
  for (const name of noOps) {
    const executable = readSql(name)
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("--"));
    assert.deepEqual(executable, [], name);
  }
  const banned =
    /trainer_coverage_(view|reassign|escalations|config)|trainer_coverage_escalation|trainer_escalation_|escalation_level|escalated_to_level_at|reallocation_sla_hours|escalation_l[123]|sla_breached|sla_deadline|sla_due_at|TRAINER_COVERAGE_ESCALATION|trainer_coverage_stuck|stuck_risk_window_hours|stuck_no_class_threshold_days/i;
  const offenders = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .filter((name) => banned.test(readSql(name)));
  assert.deepEqual(offenders, []);
});

test("revised policy requires only search and detection settings and preserves case metadata", () => {
  const before = bodyHashes();
  const policy = definition(phase1, "trainer_coverage_policy");
  const status = definition(operations, "trainer_coverage_case_status");
  assert.ok(policy);
  assert.ok(status);
  assert.doesNotMatch(
    policy + status,
    /stuck|sla|escalation_l|escalation_job/i,
  );
  assert.match(status, /'no_replacement'/);
  exec([policy, status].map(orReplace).join("\n"));
  assert.deepEqual(bodyHashes(), before);
  exec(
    `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  );
  assert.deepEqual(read("SELECT public.trainer_coverage_policy();"), {
    reschedule_search_window_days: 7,
    repeated_reschedule_trigger: 3,
    trainer_caused_miss_trigger: 1,
  });
  exec(
    "UPDATE app_settings SET value=value-'trainer_caused_miss_trigger' WHERE key='trainer_coverage';",
  );
  assert.throws(
    () => exec("SELECT public.trainer_coverage_policy();"),
    /missing or invalid/,
  );
});

test("case status keeps No Replacement metadata and original timestamps without SLA fields", () => {
  const [item] = read(
    `SELECT public.trainer_coverage_case_status('[{"id":"1","status":"no_replacement","created_at":"2020-01-01T00:00:00Z"}]'::jsonb);`,
  );
  assert.equal(item.no_replacement, true);
  assert.equal(item.created_at, "2020-01-01T00:00:00Z");
  for (const key of [
    "sla_breached",
    "sla_deadline",
    "sla_due_at",
    "opened_at",
    "overdue_seconds",
  ])
    assert.equal(key in item, false, key);
});

test("settings seed contains only the two exact normal reassignment templates", () => {
  assert.doesNotMatch(seed, /escalation|escalation_l[123]/i);
  assert.deepEqual(
    [...seed.matchAll(/"(whatsapp_[a-z_]+_template)": \{/g)].map((m) => m[1]),
    templateKeys,
  );
  exec(seed);
  const saved = templates();
  assert.equal(Object.keys(saved).length, 2);
  assert.equal(saved[templateKeys[0]].name, "reassignment_customer");
  assert.equal(saved[templateKeys[1]].name, "reassignment_trainer");
  assert.match(saved[templateKeys[1]].content, /we’re pleased/);
  const variables = (text) => [
    ...new Set([...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => m[1])),
  ];
  assert.deepEqual(variables(saved[templateKeys[0]].content), [
    "1",
    "2",
    "3",
    "4",
  ]);
  assert.deepEqual(variables(saved[templateKeys[1]].content), [
    "1",
    "2",
    "3",
    "4",
    "5",
  ]);
  for (const key of templateKeys)
    assert.ok(
      saved[key].content.endsWith(
        "\nSupport Number: 08040266972\nSupport Email ID: support@inlane.in",
      ),
      key,
    );
  exec(
    `DELETE FROM app_settings WHERE key IN (${templateKeys.map((k) => `'${k}'`)});`,
  );
  exec(seed);
  assert.deepEqual(templates(), saved);
  exec(seed); // replay is idempotent
  assert.deepEqual(templates(), saved);
  assert.equal(
    read(
      "SELECT jsonb_build_object('n',count(*)) FROM app_settings WHERE key LIKE 'whatsapp_trainer_coverage_escalation_l%';",
    ).n,
    0,
  );
});
