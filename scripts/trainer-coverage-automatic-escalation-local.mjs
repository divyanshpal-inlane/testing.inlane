// LOCAL ONLY. No dotenv, linked project, remote SQL, provider calls or accounts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

export const automaticEscalationMigration =
  "20261024150000_trainer_coverage_automatic_escalation.sql";
const version = automaticEscalationMigration.slice(0, 14);
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
const read = (text) =>
  JSON.parse(
    sql(LOCAL_DB, text, { readOnly: true, admin: true })
      .split(/\r?\n/)
      .find((line) => line.startsWith("{") || line.startsWith("[")),
  );

export function verifyAutomaticEscalationLocal() {
  assertLocalDatabase(LOCAL_DB);
  const value = read(`SELECT jsonb_build_object(
    'engine',to_regprocedure('public.advance_trainer_escalations(timestamptz,integer)') IS NOT NULL,
    'policy',public.trainer_escalation_policy(),
    'job',(SELECT jsonb_build_object('schedule',schedule,'command',command,'active',active) FROM cron.job WHERE jobname='trainer-coverage-escalation'),
    'owners',(SELECT count(*) FROM trainer_coverage_escalation_owners),
    'columns',(SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='notification_log' AND column_name IN ('user_id','admin_id','reallocation_event_id')),
    'browser_engine',has_function_privilege('authenticated','public.advance_trainer_escalations(timestamptz,integer)','EXECUTE'),
    'browser_log',has_table_privilege('authenticated','public.notification_log','SELECT'));
  `);
  assert(
    value.engine &&
      value.columns === 3 &&
      !value.browser_engine &&
      !value.browser_log,
  );
  assert.equal(value.job.schedule, "* * * * *");
  assert.equal(
    value.job.command,
    "SELECT public.run_trainer_escalation_job();",
  );
  return value;
}

export function applyAutomaticEscalationLocal() {
  assertLocalDatabase(LOCAL_DB);
  const body = readFileSync(
    `supabase/migrations/${automaticEscalationMigration}`,
    "utf8",
  ).replace(/\r\n/g, "\n");
  const existing = read(
    `SELECT jsonb_build_object('body',(SELECT statements[1] FROM supabase_migrations.schema_migrations WHERE version='${version}'));`,
  );
  if (existing.body) {
    assert.equal(existing.body, body, "Installed source differs");
    verifyAutomaticEscalationLocal();
    console.log("Already installed locally; source/catalog verified.");
    return;
  }
  const backup = `/tmp/inlane-phase33-before-${Date.now()}.dump`;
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
     IF EXISTS(SELECT 1 FROM cron.job WHERE active) THEN RAISE EXCEPTION 'Active business cron needs review'; END IF;
     FOR t IN SELECT c.oid::regclass rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p') LOOP EXECUTE format('LOCK TABLE %s IN SHARE MODE',t.rel); END LOOP;
    END $$;
    CREATE TEMP TABLE phase33_rows_before ON COMMIT DROP AS SELECT c.oid::regclass rel,NULL::text digest FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p');
    CREATE TEMP TABLE phase33_functions_before ON COMMIT DROP AS SELECT oid,md5(pg_get_functiondef(oid)) body,proacl::text acl,proowner FROM pg_proc WHERE pronamespace='public'::regnamespace AND prokind='f';
    CREATE TEMP TABLE phase33_jobs_before ON COMMIT DROP AS SELECT * FROM cron.job;
    CREATE TEMP TABLE phase33_history_before ON COMMIT DROP AS SELECT * FROM supabase_migrations.schema_migrations;
    DO $$ DECLARE t record; h text; expression text; BEGIN FOR t IN SELECT * FROM phase33_rows_before LOOP
      expression:=CASE WHEN t.rel='public.app_settings'::regclass THEN '((to_jsonb(x)-CASE WHEN x.key=''trainer_coverage'' THEN ARRAY[''updated_at''] ELSE ARRAY[]::text[] END)||jsonb_build_object(''value'',CASE WHEN x.key=''trainer_coverage'' THEN x.value-ARRAY[''escalation_job_enabled'',''escalation_l1_total_hours'',''escalation_l2_total_hours'',''escalation_l3_total_hours''] ELSE x.value END))' ELSE '(to_jsonb(x)-ARRAY[''user_id'',''admin_id'',''reallocation_event_id''])' END;
      -- Account User.admin_id is NOT a newly added log column: normalize only notification_log.
      IF t.rel NOT IN ('public.app_settings'::regclass,'public.notification_log'::regclass) THEN expression:='to_jsonb(x)'; END IF;
      EXECUTE format('SELECT md5(coalesce(string_agg(md5((%s)::text),'''' ORDER BY md5((%s)::text)),'''')) FROM %s x',expression,expression,t.rel) INTO h;
      UPDATE phase33_rows_before SET digest=h WHERE rel=t.rel;
    END LOOP; END $$;
    ${body}
    DO $$ DECLARE t record; h text; expression text; BEGIN FOR t IN SELECT * FROM phase33_rows_before LOOP
      expression:=CASE WHEN t.rel='public.app_settings'::regclass THEN '((to_jsonb(x)-CASE WHEN x.key=''trainer_coverage'' THEN ARRAY[''updated_at''] ELSE ARRAY[]::text[] END)||jsonb_build_object(''value'',CASE WHEN x.key=''trainer_coverage'' THEN x.value-ARRAY[''escalation_job_enabled'',''escalation_l1_total_hours'',''escalation_l2_total_hours'',''escalation_l3_total_hours''] ELSE x.value END))' ELSE '(to_jsonb(x)-ARRAY[''user_id'',''admin_id'',''reallocation_event_id''])' END;
      IF t.rel NOT IN ('public.app_settings'::regclass,'public.notification_log'::regclass) THEN expression:='to_jsonb(x)'; END IF;
      EXECUTE format('SELECT md5(coalesce(string_agg(md5((%s)::text),'''' ORDER BY md5((%s)::text)),'''')) FROM %s x',expression,expression,t.rel) INTO h;
      IF h IS DISTINCT FROM t.digest THEN RAISE EXCEPTION 'Existing records changed in %',t.rel; END IF;
    END LOOP;
    IF EXISTS(SELECT 1 FROM phase33_functions_before b JOIN pg_proc p ON p.oid=b.oid WHERE (b.body,b.acl,b.proowner) IS DISTINCT FROM (md5(pg_get_functiondef(p.oid)),p.proacl::text,p.proowner)) THEN RAISE EXCEPTION 'Original functions/ACLs changed'; END IF;
    IF EXISTS((SELECT * FROM phase33_jobs_before EXCEPT SELECT * FROM cron.job) UNION ALL (SELECT * FROM cron.job WHERE jobname<>'trainer-coverage-escalation' EXCEPT SELECT * FROM phase33_jobs_before)) THEN RAISE EXCEPTION 'Original cron changed'; END IF;
    IF EXISTS(SELECT 1 FROM cron.job WHERE active) THEN RAISE EXCEPTION 'Install must not activate cron'; END IF;
    IF EXISTS((SELECT * FROM phase33_history_before EXCEPT SELECT * FROM supabase_migrations.schema_migrations) UNION ALL (SELECT * FROM supabase_migrations.schema_migrations EXCEPT SELECT * FROM phase33_history_before)) THEN RAISE EXCEPTION 'Original history changed'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES('${version}','trainer_coverage_automatic_escalation',ARRAY[${literal(body)}]);
    COMMIT;`,
    { admin: true },
  );
  verifyAutomaticEscalationLocal();
  console.log(
    "PASS: LOCAL timing/notification metadata installed; existing rows/history/functions and jobs preserved; new cron paused.",
  );
  console.log("Pre-install public data/schema backup:", backup);
}

// Optional, deliberate local activation. Never run implicitly during install.
// Neither app_settings nor cron.command contains a credential.
export function configureLocalEscalationDispatch(enable = false) {
  assertLocalDatabase(LOCAL_DB);
  const [runtime] = JSON.parse(
    docker(["inspect", "supabase_edge_runtime_csnzgfzxnscumvjefpon"]),
  );
  const env = Object.fromEntries(
    runtime.Config.Env.map((item) => {
      const i = item.indexOf("=");
      return [item.slice(0, i), item.slice(i + 1)];
    }),
  );
  assert.equal(
    env.TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS,
    "true",
    "Real sends must remain disabled locally",
  );
  assert.equal(env.SUPABASE_URL, "http://kong:8000");
  if (env.MY_SUPABASE_URL)
    assert.equal(env.MY_SUPABASE_URL, "http://kong:8000");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  assert(
    key &&
      (!env.MY_SUPABASE_SERVICE_ROLE_KEY ||
        env.MY_SUPABASE_SERVICE_ROLE_KEY === key),
    "Local credential aliases must agree",
  );
  const value = JSON.stringify({
    url: "http://kong:8000/functions/v1/trainer-reallocation",
    service_role_key: key,
  });
  try {
    sql(
      LOCAL_DB,
      `BEGIN; SELECT pg_advisory_xact_lock(730093001);
      DO $$ DECLARE previous text; BEGIN
       SELECT decrypted_secret INTO previous FROM vault.decrypted_secrets WHERE name='trainer_coverage_escalation_dispatch';
       IF previous IS NOT NULL AND previous::jsonb<>${literal(value)}::jsonb THEN RAISE EXCEPTION 'Existing dispatch configuration needs review'; END IF;
       IF previous IS NULL THEN PERFORM vault.create_secret(${literal(value)},'trainer_coverage_escalation_dispatch','Local-only existing service credential for post-commit delivery'); END IF;
      END $$;
      ${enable ? `UPDATE public.app_settings SET value=jsonb_set(value,'{escalation_job_enabled}','true') WHERE key='trainer_coverage'; SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname='trainer-coverage-escalation'),active:=true);` : ""}
      COMMIT;`,
      { admin: true },
    );
  } catch {
    throw new Error(
      "Local dispatch configuration failed; secret-bearing SQL is not printed",
    );
  }
  console.log(
    enable
      ? "LOCAL escalation cron enabled; external notifications still disabled."
      : "LOCAL post-commit dispatch configured in Vault; cron remains unchanged.",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [arg, ...rest] = process.argv.slice(2);
  assert(!rest.length);
  if (arg === "--apply") applyAutomaticEscalationLocal();
  else if (arg === "--verify") console.log(verifyAutomaticEscalationLocal());
  else if (arg === "--configure-local-dispatch")
    configureLocalEscalationDispatch();
  else if (arg === "--enable-local-job") configureLocalEscalationDispatch(true);
  else if (arg === "--disable-local-job") {
    assertLocalDatabase(LOCAL_DB);
    sql(
      LOCAL_DB,
      "BEGIN; UPDATE app_settings SET value=jsonb_set(value,'{escalation_job_enabled}','false') WHERE key='trainer_coverage'; SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname='trainer-coverage-escalation'),active:=false); COMMIT;",
      { admin: true },
    );
  } else
    throw new Error(
      "Use --apply, --verify, --configure-local-dispatch, --enable-local-job or --disable-local-job",
    );
}
