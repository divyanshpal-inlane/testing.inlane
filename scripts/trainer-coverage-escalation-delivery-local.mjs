// LOCAL ONLY: metadata-only upgrade. No dotenv, remote APIs, provider calls,
// template-copy invention, account changes, timing changes or job activation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

export const escalationDeliveryMigration =
  "20261024160000_trainer_escalation_delivery_context.sql";
const version = escalationDeliveryMigration.slice(0, 14);
const literal = (text) => `'${text.replaceAll("'", "''")}'`;
const read = (statement) =>
  JSON.parse(
    sql(LOCAL_DB, statement, { readOnly: true, admin: true })
      .split(/\r?\n/)
      .find((line) => line.startsWith("{")),
  );
const signature = "public.trainer_escalation_notification_context(uuid)";

export function verifyEscalationDeliveryLocal() {
  assertLocalDatabase(LOCAL_DB);
  const value = read(`SELECT jsonb_build_object(
    'enriched',(SELECT position('''affected_class''' IN prosrc)>0 AND position('trainer_coverage_escalation_owners' IN prosrc)>0 FROM pg_proc WHERE oid='${signature}'::regprocedure),
    'browser_access',has_function_privilege('authenticated','${signature}','EXECUTE') OR has_function_privilege('anon','${signature}','EXECUTE'),
    'service_access',has_function_privilege('service_role','${signature}','EXECUTE'),
    'owners',(SELECT jsonb_agg(jsonb_build_object('level',escalation_level,'user_id',user_id,'admin_id',admin_id) ORDER BY escalation_level) FROM trainer_coverage_escalation_owners),
    'job_active',(SELECT active FROM cron.job WHERE jobname='trainer-coverage-escalation'),
    'job_enabled',(SELECT value->'escalation_job_enabled' FROM app_settings WHERE key='trainer_coverage'));
  `);
  assert(value.enriched && value.service_access && !value.browser_access);
  return value;
}

export function applyEscalationDeliveryLocal() {
  assertLocalDatabase(LOCAL_DB);
  const body = readFileSync(
    `supabase/migrations/${escalationDeliveryMigration}`,
    "utf8",
  ).replace(/\r\n/g, "\n");
  const installed = read(
    `SELECT jsonb_build_object('body',(SELECT statements[1] FROM supabase_migrations.schema_migrations WHERE version='${version}'));`,
  );
  if (installed.body) {
    assert.equal(installed.body, body, "Installed migration source differs");
    verifyEscalationDeliveryLocal();
    console.log("Already installed locally; source/security verified.");
    return;
  }
  const backup = `/tmp/inlane-escalation-delivery-before-${Date.now()}.dump`;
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
      FOR t IN SELECT c.oid::regclass rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p') LOOP EXECUTE format('LOCK TABLE %s IN SHARE MODE',t.rel); END LOOP;
    END $$;
    CREATE TEMP TABLE delivery_rows_before ON COMMIT DROP AS SELECT c.oid::regclass rel,NULL::text digest FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p');
    DO $$ DECLARE t record; h text; BEGIN FOR t IN SELECT * FROM delivery_rows_before LOOP EXECUTE format('SELECT md5(coalesce(string_agg(md5(to_jsonb(x)::text),'''' ORDER BY md5(to_jsonb(x)::text)),'''')) FROM %s x',t.rel) INTO h;UPDATE delivery_rows_before SET digest=h WHERE rel=t.rel;END LOOP;END $$;
    CREATE TEMP TABLE delivery_functions_before ON COMMIT DROP AS SELECT oid,md5(pg_get_functiondef(oid)) body,proacl::text acl,proowner,prosecdef,proconfig FROM pg_proc WHERE pronamespace='public'::regnamespace AND prokind='f';
    CREATE TEMP TABLE delivery_jobs_before ON COMMIT DROP AS SELECT * FROM cron.job;
    CREATE TEMP TABLE delivery_history_before ON COMMIT DROP AS SELECT * FROM supabase_migrations.schema_migrations;
    ${body}
    DO $$ DECLARE t record; h text; BEGIN
      FOR t IN SELECT * FROM delivery_rows_before LOOP EXECUTE format('SELECT md5(coalesce(string_agg(md5(to_jsonb(x)::text),'''' ORDER BY md5(to_jsonb(x)::text)),'''')) FROM %s x',t.rel) INTO h;IF h IS DISTINCT FROM t.digest THEN RAISE EXCEPTION 'Existing records changed in %',t.rel;END IF;END LOOP;
      IF EXISTS(SELECT 1 FROM delivery_functions_before b LEFT JOIN pg_proc p ON p.oid=b.oid WHERE p.oid IS NULL OR (b.acl,b.proowner,b.prosecdef,b.proconfig) IS DISTINCT FROM (p.proacl::text,p.proowner,p.prosecdef,p.proconfig) OR (p.oid<>'${signature}'::regprocedure AND b.body<>md5(pg_get_functiondef(p.oid)))) THEN RAISE EXCEPTION 'Unrelated function/security changed'; END IF;
      IF EXISTS((SELECT * FROM delivery_jobs_before EXCEPT SELECT * FROM cron.job) UNION ALL (SELECT * FROM cron.job EXCEPT SELECT * FROM delivery_jobs_before)) THEN RAISE EXCEPTION 'Cron changed'; END IF;
      IF EXISTS((SELECT * FROM delivery_history_before EXCEPT SELECT * FROM supabase_migrations.schema_migrations) UNION ALL (SELECT * FROM supabase_migrations.schema_migrations EXCEPT SELECT * FROM delivery_history_before)) THEN RAISE EXCEPTION 'Original migration history changed'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES('${version}','trainer_escalation_delivery_context',ARRAY[${literal(body)}]);COMMIT;
  `,
    { admin: true },
  );
  verifyEscalationDeliveryLocal();
  console.log(
    "PASS: LOCAL delivery context updated; timing, ownership, accounts, records, jobs, existing function ACLs and history preserved.",
  );
  console.log("Pre-install public data/schema backup:", backup);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, ...extra] = process.argv.slice(2);
  assert(!extra.length);
  if (mode === "--apply") applyEscalationDeliveryLocal();
  else if (mode === "--verify") console.log(verifyEscalationDeliveryLocal());
  else throw new Error("Use --apply or --verify");
}
