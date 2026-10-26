// LOCAL ONLY. Exact approved copy; no dotenv, HTTP, provider, linked project,
// accounts, routing, schema, timing, permissions, secrets or job activation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

const literal = (text) => `'${text.replaceAll("'", "''")}'`;
const read = (statement) =>
  JSON.parse(
    sql(LOCAL_DB, statement, { readOnly: true, admin: true })
      .split(/\r?\n/)
      .find((line) => line.startsWith("{")),
  );

export async function approvedEscalationSettings() {
  // Load ONLY the pure template-data module, never the sender or credentials.
  const source = readFileSync(
    new URL(
      "../supabase/functions/_shared/trainer-escalation-templates.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const { TRAINER_ESCALATION_TEMPLATES: templates } = await import(
    `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`
  );
  const values = Object.values(templates);
  assert.deepEqual(
    values.map((v) => v.name),
    [1, 2, 3].map((l) => `trainer_coverage_escalation_l${l}`),
  );
  for (const value of values) {
    assert.equal(value.language, "en");
    assert.deepEqual(
      value.content.match(/\{\{\d+\}\}/g),
      [1, 2, 3, 4, 5, 6].map((n) => `{{${n}}}`),
    );
  }
  return Object.fromEntries(
    values.map((v) => [`whatsapp_${v.name}_template`, v]),
  );
}

function assertDisabledLocalRuntime() {
  assertLocalDatabase(LOCAL_DB);
  const [runtime] = JSON.parse(
    docker(["inspect", "supabase_edge_runtime_csnzgfzxnscumvjefpon"]),
  );
  const env = Object.fromEntries(
    runtime.Config.Env.map((s) => {
      const i = s.indexOf("=");
      return [s.slice(0, i), s.slice(i + 1)];
    }),
  );
  assert(
    env.TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS === "true",
    "Keep local real messaging disabled",
  );
  assert(
    [env.SUPABASE_URL, env.MY_SUPABASE_URL].includes("http://kong:8000"),
    "Local runtime URL required",
  );
  for (const key of ["SUPABASE_URL", "MY_SUPABASE_URL"])
    if (env[key])
      assert(env[key] === "http://kong:8000", "Local runtime URL required");
  const safe = read(
    `SELECT jsonb_build_object('active',(SELECT count(*) FROM cron.job WHERE active),'queued',(SELECT count(*) FROM net.http_request_queue),'enabled',(SELECT value->'escalation_job_enabled' FROM app_settings WHERE key='trainer_coverage'));`,
  );
  assert.equal(safe.active, 0);
  assert.equal(safe.queued, 0);
  assert.equal(safe.enabled, false);
}

export async function verifyLocalEscalationTemplates() {
  assertDisabledLocalRuntime();
  const expected = await approvedEscalationSettings();
  const keys = Object.keys(expected).map(literal).join(",");
  const actual = read(
    `SELECT jsonb_build_object('values',(SELECT jsonb_object_agg(key,value) FROM app_settings WHERE key IN (${keys})));`,
  );
  assert.deepEqual(
    actual.values,
    expected,
    "Exact approved names/language/body/line breaks required",
  );
  return expected;
}

export async function configureLocalEscalationTemplates() {
  assertDisabledLocalRuntime();
  const expected = await approvedEscalationSettings();
  const keys = Object.keys(expected).map(literal).join(",");
  const backup = `/tmp/inlane-escalation-templates-before-${Date.now()}.dump`;
  docker([
    "exec",
    LOCAL_DB,
    "sh",
    "-c",
    `umask 077; PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on" pg_dump -U supabase_admin -d postgres --schema=public --format=custom --file=${backup} && pg_restore --list ${backup} >/dev/null`,
  ]);
  sql(
    LOCAL_DB,
    `BEGIN; SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='180s'; SELECT pg_advisory_xact_lock(730093001);
    DO $$ DECLARE t record; BEGIN
      IF EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue) THEN RAISE EXCEPTION 'Local background activity requires review'; END IF;
      FOR t IN SELECT c.oid::regclass rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p') LOOP EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE',t.rel); END LOOP;
    END $$;
    CREATE TEMP TABLE template_rows_before ON COMMIT DROP AS SELECT c.oid::regclass rel,NULL::text digest FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p');
    DO $$ DECLARE t record; h text; BEGIN FOR t IN SELECT * FROM template_rows_before LOOP EXECUTE format('SELECT md5(coalesce(string_agg(md5(to_jsonb(x)::text),'''' ORDER BY md5(to_jsonb(x)::text)),'''')) FROM %s x %s',t.rel,CASE WHEN t.rel='public.app_settings'::regclass THEN ${literal(`WHERE key NOT IN (${keys})`)} ELSE '' END) INTO h; UPDATE template_rows_before SET digest=h WHERE rel=t.rel; END LOOP; END $$;
    CREATE TEMP TABLE template_functions_before ON COMMIT DROP AS SELECT oid,md5(pg_get_functiondef(oid)) body,proacl::text acl,proowner,prosecdef,proconfig FROM pg_proc WHERE pronamespace='public'::regnamespace AND prokind='f';
    CREATE TEMP TABLE template_jobs_before ON COMMIT DROP AS SELECT * FROM cron.job;
    CREATE TEMP TABLE template_history_before ON COMMIT DROP AS SELECT * FROM supabase_migrations.schema_migrations;
    INSERT INTO app_settings(key,value) VALUES ${Object.entries(expected)
      .map(
        ([key, value]) =>
          `(${literal(key)},${literal(JSON.stringify(value))}::jsonb)`,
      )
      .join(",")}
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now() WHERE app_settings.value IS DISTINCT FROM excluded.value;
    DO $$ DECLARE t record; h text; BEGIN
      FOR t IN SELECT * FROM template_rows_before LOOP EXECUTE format('SELECT md5(coalesce(string_agg(md5(to_jsonb(x)::text),'''' ORDER BY md5(to_jsonb(x)::text)),'''')) FROM %s x %s',t.rel,CASE WHEN t.rel='public.app_settings'::regclass THEN ${literal(`WHERE key NOT IN (${keys})`)} ELSE '' END) INTO h; IF h IS DISTINCT FROM t.digest THEN RAISE EXCEPTION 'Unrelated data changed in %',t.rel; END IF; END LOOP;
      IF (SELECT jsonb_object_agg(key,value) FROM app_settings WHERE key IN (${keys})) IS DISTINCT FROM ${literal(JSON.stringify(expected))}::jsonb THEN RAISE EXCEPTION 'Approved template copy differs'; END IF;
      IF EXISTS(SELECT 1 FROM template_functions_before b LEFT JOIN pg_proc p ON p.oid=b.oid WHERE p.oid IS NULL OR (b.body,b.acl,b.proowner,b.prosecdef,b.proconfig) IS DISTINCT FROM (md5(pg_get_functiondef(p.oid)),p.proacl::text,p.proowner,p.prosecdef,p.proconfig)) THEN RAISE EXCEPTION 'Function/timing/security changed'; END IF;
      IF EXISTS((SELECT * FROM template_jobs_before EXCEPT SELECT * FROM cron.job) UNION ALL (SELECT * FROM cron.job EXCEPT SELECT * FROM template_jobs_before)) THEN RAISE EXCEPTION 'Cron changed'; END IF;
      IF EXISTS((SELECT * FROM template_history_before EXCEPT SELECT * FROM supabase_migrations.schema_migrations) UNION ALL (SELECT * FROM supabase_migrations.schema_migrations EXCEPT SELECT * FROM template_history_before)) THEN RAISE EXCEPTION 'Migration history changed'; END IF;
    END $$; COMMIT;`,
    { admin: true },
  );
  await verifyLocalEscalationTemplates();
  console.log(
    "PASS: only three LOCAL app_settings template values configured; all other data/functions/timing/owners/accounts/jobs/history unchanged. Real messaging remains disabled.",
  );
  console.log("Pre-configuration public data/schema backup:", backup);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, ...extra] = process.argv.slice(2);
  assert(!extra.length);
  if (mode === "--apply") await configureLocalEscalationTemplates();
  else if (mode === "--verify")
    console.log(
      "PASS: exact LOCAL approved templates verified:",
      Object.keys(await verifyLocalEscalationTemplates()),
    );
  else throw new Error("Use --apply or --verify");
}
