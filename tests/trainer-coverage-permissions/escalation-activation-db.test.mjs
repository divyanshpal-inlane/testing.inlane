// node --test tests/trainer-coverage-permissions/escalation-activation-db.test.mjs
// MANUAL activation SQL tested only in a network=none synthetic schema clone.
// Cron execution is switched OFF in the clone before any active flag is tested.
// Vault/HTTP are isolated fixtures; no secret/provider/production access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";

import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const activationPath = "sql/enable_trainer_coverage_escalation.sql";
const activation = readFileSync(activationPath, "utf8");
const confirmed = activation.replace(
  "SET LOCAL trainer_coverage.activation_approved = 'false';",
  "SET LOCAL trainer_coverage.activation_approved = 'true';",
);
assert.notEqual(confirmed, activation);
const templateMigration = readFileSync(
  "supabase/migrations/20261026120000_seed_trainer_coverage_app_settings.sql",
  "utf8",
);
const approvedTemplates = JSON.parse(
  templateMigration.match(/\$templates\$\s*([\s\S]*?)\$templates\$::jsonb/)[1],
);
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
  custom_key: "keep",
};
const user1 = "00000000-0000-4000-8000-000000000081";
const user2 = "00000000-0000-4000-8000-000000000082";
const actor = "00000000-0000-4000-8000-000000000001";
const config = {
  url: "https://csnzgfzxnscumvjefpon.supabase.co/functions/v1/trainer-reallocation",
  // Not a valid signature/credential; format fixture ONLY, never sent anywhere.
  service_role_key:
    "eyJzeW50aGV0aWMiOnRydWV9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c3ludGhldGlj",
};
const literal = (s) => `'${s.replaceAll("'", "''")}'`;
let sandbox;
const exec = (s) => sql(sandbox.db, s);
const read = (s) =>
  JSON.parse(
    sql(sandbox.db, s, { readOnly: true })
      .split(/\r?\n/)
      .find((line) => line.startsWith("{") || line.startsWith("[")),
  );
const settings = () =>
  read("SELECT jsonb_agg(to_jsonb(t) ORDER BY key) FROM app_settings t;");
const jobs = () =>
  read("SELECT jsonb_agg(to_jsonb(t) ORDER BY jobid) FROM cron.job t;");
const protectedState = () =>
  read(`SELECT jsonb_build_object(
    ${[
      'public."Schedule"',
      'public."Learner"',
      'public."Instructor"',
      'public."Admin"',
      'public."User"',
      "public.enrollment",
      "public.payment",
      "public.admin_permissions",
      "public.user_permissions",
      "public.trainer_reallocation",
      "public.trainer_reallocation_event",
      "public.trainer_coverage_escalation_owners",
      "public.notification_log",
      "auth.users",
      "supabase_migrations.schema_migrations",
      "vault.decrypted_secrets",
    ]
      .map(
        (table) =>
          `${literal(table)},(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY md5(to_jsonb(t)::text)),'')) FROM ${table} t)`,
      )
      .join(",")}
  );`);
const apply = (source = confirmed) => exec(source);
function rejectUnchanged(pattern, source = confirmed) {
  const before = {
    settings: settings(),
    jobs: jobs(),
    state: protectedState(),
  };
  assert.throws(() => apply(source), pattern);
  assert.deepEqual(settings(), before.settings);
  assert.deepEqual(jobs(), before.jobs);
  assert.deepEqual(protectedState(), before.state);
}
function dispatch(value) {
  exec(
    `UPDATE vault.decrypted_secrets SET decrypted_secret=${literal(JSON.stringify(value))};`,
  );
}

before(async () => {
  sandbox = await installedSandbox();
  exec(
    "ALTER SYSTEM SET cron.launch_active_jobs=off; SELECT pg_reload_conf();",
  );
  let disabled = false;
  for (let i = 0; i < 20; i++) {
    disabled = read(
      "SELECT jsonb_build_object('off',current_setting('cron.launch_active_jobs')='off');",
    ).off;
    if (disabled) break;
    await wait(100);
  }
  assert(disabled, "Never test activation with an executing cron scheduler");
  // The base image's empty Vault has no server encryption key in this clone.
  // Replace that empty extension ONLY here, with RESTRICT (never CASCADE), by
  // a synthetic reader; do not borrow a working local/production Vault key.
  // HTTP always throws. This tests activation SQL, not Vault cryptography.
  exec(`DO $$ BEGIN IF EXISTS(SELECT 1 FROM vault.secrets) THEN RAISE EXCEPTION 'Refuse replacing populated Vault'; END IF; END $$;
    DROP VIEW vault.decrypted_secrets RESTRICT;
    DROP EXTENSION supabase_vault RESTRICT;
    CREATE SCHEMA IF NOT EXISTS vault;
    CREATE TABLE vault.decrypted_secrets(name text,decrypted_secret text);
    CREATE SCHEMA net;
    CREATE FUNCTION net.http_post(url text,body jsonb,params jsonb,headers jsonb,timeout_milliseconds integer)
      RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'HTTP forbidden in activation tests'; END $$;
    INSERT INTO "User"(id,name,phone,admin_id,created_by_admin_id) VALUES
      ('${user1}','Synthetic owner one','919999991001','${actor}','${actor}'),
      ('${user2}','Synthetic owner two','919999991002','${actor}','${actor}');
    BEGIN; SET LOCAL session_replication_role=replica;
    INSERT INTO auth.users(id,phone,role) VALUES
      ('00000000-0000-4000-8000-000000000091','919999991001','authenticated'),
      ('00000000-0000-4000-8000-000000000092','919999991002','authenticated');
    COMMIT;
    SELECT cron.schedule('trainer-coverage-escalation','* * * * *','SELECT public.run_trainer_escalation_job();');
    SELECT cron.schedule('phase0-stale-class-closeout','0 21 * * *','SELECT public.close_out_stale_classes();');
    SELECT cron.schedule('synthetic-unrelated-job','0 0 1 1 *','SELECT 1;');
    UPDATE cron.job SET active=false;`);
});
beforeEach(() => {
  exec(`DELETE FROM vault.decrypted_secrets;
    INSERT INTO vault.decrypted_secrets VALUES('trainer_coverage_escalation_dispatch',${literal(JSON.stringify(config))});
    INSERT INTO app_settings(key,value) VALUES('trainer_coverage',${literal(JSON.stringify(policy))}::jsonb),
      ('phase0_closeout','{"enabled":false,"custom":"keep"}')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value;
    INSERT INTO app_settings(key,value) VALUES ${Object.entries(
      approvedTemplates,
    )
      .map(
        ([key, value]) =>
          `(${literal(key)},${literal(JSON.stringify(value))}::jsonb)`,
      )
      .join(",")}
      ON CONFLICT(key) DO UPDATE SET value=excluded.value;
    DELETE FROM trainer_coverage_escalation_owners;
    INSERT INTO trainer_coverage_escalation_owners(escalation_level,user_id,admin_id) VALUES
      (1,'${user1}',NULL),(2,'${user2}',NULL),(3,NULL,'${actor}');
    UPDATE cron.job SET active=false;
    UPDATE cron.job SET schedule='* * * * *',command='SELECT public.run_trainer_escalation_job();',database=current_database()
      WHERE jobname='trainer-coverage-escalation';`);
});
after(async () => {
  if (sandbox) await sandbox.cleanup();
});

test("unconfirmed activation file refuses every write by default", () => {
  rejectUnchanged(/Activation not confirmed/, activation);
});
test("manual file fingerprints match all five exact approved seed-migration bodies", () => {
  const entries = [
    ...activation.matchAll(/\('([^']+)','([^']+)','([a-f0-9]{32})'\)/g),
  ];
  assert.equal(entries.length, 5);
  for (const [, key, name, digest] of entries) {
    assert.equal(approvedTemplates[key].name, name);
    assert.equal(
      createHash("md5").update(approvedTemplates[key].content).digest("hex"),
      digest,
    );
  }
});
test("confirmed activation changes only the escalation gate/time and its cron active flag", () => {
  const oldSettings = settings(),
    oldJobs = jobs(),
    other = protectedState();
  exec(
    "UPDATE cron.job SET active=true WHERE jobname='synthetic-unrelated-job';",
  );
  const beforeJobs = jobs();
  apply();
  const now = settings();
  for (const row of oldSettings) {
    const next = now.find((r) => r.key === row.key);
    if (row.key === "trainer_coverage")
      assert.deepEqual(next, {
        ...row,
        updated_at: next.updated_at,
        value: { ...row.value, escalation_job_enabled: true },
      });
    else assert.deepEqual(next, row);
  }
  assert.deepEqual(
    jobs(),
    beforeJobs.map((j) =>
      j.jobname === "trainer-coverage-escalation" ? { ...j, active: true } : j,
    ),
  );
  assert.deepEqual(protectedState(), other);
  assert.equal(
    oldJobs.find((j) => j.jobname === "phase0-stale-class-closeout").active,
    false,
  );
});
test("activation replay is idempotent and preserves settings timestamps and cron metadata", () => {
  apply();
  const a = settings(),
    b = jobs(),
    c = protectedState();
  apply();
  assert.deepEqual(settings(), a);
  assert.deepEqual(jobs(), b);
  assert.deepEqual(protectedState(), c);
});
test("missing configured owner is refused without enabling either gate", () => {
  exec(
    "DELETE FROM trainer_coverage_escalation_owners WHERE escalation_level=2;",
  );
  rejectUnchanged(/Configure all three verified escalation owners/);
});
test("ambiguous phone-linked auth identities are refused", () => {
  exec(`BEGIN;SET LOCAL session_replication_role=replica;
    INSERT INTO auth.users(id,phone,role) VALUES('00000000-0000-4000-8000-000000000093','9999991001','authenticated');COMMIT;`);
  try {
    rejectUnchanged(
      /owner profile\/contact\/auth identity is missing or ambiguous/,
    );
  } finally {
    exec(
      "DELETE FROM auth.users WHERE id='00000000-0000-4000-8000-000000000093';",
    );
  }
});
test("missing template blocks activation", () => {
  exec(
    "DELETE FROM app_settings WHERE key='whatsapp_trainer_coverage_escalation_l1_template';",
  );
  rejectUnchanged(/Missing or changed approved template setting/);
});
test("template body drift blocks activation even with the correct name/language", () => {
  exec(
    "UPDATE app_settings SET value=jsonb_set(value,'{content}','\"Changed copy\"') WHERE key='whatsapp_reassignment_customer_template';",
  );
  rejectUnchanged(/Missing or changed approved template setting/);
});
for (const [label, value] of [
  [
    "local URL",
    { ...config, url: "http://kong:8000/functions/v1/trainer-reallocation" },
  ],
  [
    "wrong project URL",
    {
      ...config,
      url: "https://other.supabase.co/functions/v1/trainer-reallocation",
    },
  ],
  [
    "placeholder/non-JWT key",
    { ...config, service_role_key: "not-a-service-jwt" },
  ],
  ["missing key", { url: config.url }],
])
  test(`dispatch ${label} fails closed`, () => {
    dispatch(value);
    rejectUnchanged(/Vault requires the production/);
  });
test("missing/duplicate/invalid Vault configuration fails without exposing secret contents", () => {
  exec("DELETE FROM vault.decrypted_secrets;");
  rejectUnchanged(
    /Vault dispatch configuration is missing, duplicated or invalid/,
  );
  exec(
    `INSERT INTO vault.decrypted_secrets VALUES('trainer_coverage_escalation_dispatch','synthetic-secret-marker-not-json');`,
  );
  const before = settings();
  assert.throws(
    () => apply(),
    (e) =>
      e.message.includes(
        "Vault dispatch configuration is missing, duplicated or invalid",
      ) && !e.message.includes("synthetic-secret-marker"),
  );
  assert.deepEqual(settings(), before);
  exec(
    `INSERT INTO vault.decrypted_secrets VALUES('trainer_coverage_escalation_dispatch','{}');`,
  );
  rejectUnchanged(
    /Vault dispatch configuration is missing, duplicated or invalid/,
  );
});
test("unexpected cron command is refused, not silently replaced", () => {
  exec(
    "UPDATE cron.job SET command='SELECT 1;' WHERE jobname='trainer-coverage-escalation';",
  );
  rejectUnchanged(/Missing or unexpected trainer-coverage-escalation cron/);
});
test("unapproved total-hour thresholds are refused, not overwritten", () => {
  exec(
    "UPDATE app_settings SET value=jsonb_set(value,'{escalation_l1_total_hours}','25') WHERE key='trainer_coverage';",
  );
  rejectUnchanged(/Review changed escalation thresholds/);
});
test("daily closeout activation is never bundled with escalation activation", () => {
  exec(
    "UPDATE app_settings SET value=jsonb_set(value,'{enabled}','true') WHERE key='phase0_closeout';",
  );
  rejectUnchanged(/Daily closeout must remain disabled/);
});
