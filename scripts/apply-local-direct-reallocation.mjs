// Verified LOCAL metadata change only. Never replay old migrations or convert
// historical choices. No customer, schedule, assignment or payment mutations.
import { readFileSync } from "node:fs";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

if (process.argv.slice(2).some((arg) => arg !== "--apply"))
  throw Error("Only --apply is supported");
const file = "20261016130000_direct_trainer_reallocation.sql";
const patch = readFileSync(`supabase/migrations/${file}`, "utf8");
const quote = (s) => `'${s.replaceAll("'", "''")}'`;
assertLocalDatabase(LOCAL_DB);
const inspect = () =>
  JSON.parse(
    sql(
      LOCAL_DB,
      `SELECT jsonb_build_object(
 'gated_functions',(SELECT count(*) FROM pg_proc WHERE oid IN (to_regprocedure('public.get_ops_replacement_context(bigint)'),to_regprocedure('public.ops_apply_schedule_changes(jsonb,text,text,text,boolean)')) AND strpos(pg_get_functiondef(oid),'trainer_reallocation_decision')>0),
 'exposed_decision_rpcs',(SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='public' AND p.proname IN ('prepare_trainer_decision','respond_trainer_decision','get_my_trainer_decisions')
 AND (has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE') OR has_function_privilege('service_role',p.oid,'EXECUTE'))));`,
      { readOnly: true, admin: true },
    )
      .split(/\r?\n/)
      .find((s) => s.startsWith("{")),
  );
const state = inspect();
if (!process.argv.includes("--apply"))
  console.log(
    "Verified LOCAL. Direct-reallocation metadata:",
    JSON.stringify(state),
  );
else if (!state.gated_functions && !state.exposed_decision_rpcs)
  console.log("Already installed. No mutations.");
else {
  const backup = `/tmp/inlane-direct-reallocation-before-${Date.now()}.dump`;
  assertLocalDatabase(LOCAL_DB);
  docker([
    "exec",
    LOCAL_DB,
    "sh",
    "-c",
    `umask 077; PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U supabase_admin -d postgres --schema-only --schema=public --format=custom --file=${backup} && pg_restore --list ${backup} >/dev/null`,
  ]);
  sql(
    LOCAL_DB,
    `BEGIN;
    SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='120s';
    CREATE FUNCTION pg_temp.direct_record_digest(rel regclass) RETURNS text LANGUAGE plpgsql AS $$
    DECLARE result text; BEGIN EXECUTE format('SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'''' ORDER BY md5(to_jsonb(t)::text)),'''')) FROM %s t',rel) INTO result; RETURN result; END $$;
    CREATE TEMP TABLE direct_preserved(rel regclass,digest text) ON COMMIT DROP;
    DO $$ DECLARE rel regclass; BEGIN
      FOREACH rel IN ARRAY ARRAY['public."Schedule"'::regclass,'public."Learner"'::regclass,'public."Instructor"'::regclass,
        'public.enrollment'::regclass,'public.payment'::regclass,'public.trainer_reallocation_decision'::regclass,
        'public.trainer_reallocation'::regclass,'public.trainer_reallocation_event'::regclass] LOOP
        EXECUTE format('LOCK TABLE %s IN SHARE MODE',rel);
        INSERT INTO direct_preserved VALUES(rel,pg_temp.direct_record_digest(rel));
      END LOOP; END $$;
    CREATE TEMP TABLE direct_function_security ON COMMIT DROP AS SELECT oid,proowner,prosecdef,proconfig,proacl FROM pg_proc
      WHERE oid IN (to_regprocedure('public.get_ops_replacement_context(bigint)'),to_regprocedure('public.ops_apply_schedule_changes(jsonb,text,text,text,boolean)'));
    ${patch}
    DO $$ BEGIN
      IF EXISTS(SELECT 1 FROM direct_preserved WHERE digest IS DISTINCT FROM pg_temp.direct_record_digest(rel)) THEN RAISE EXCEPTION 'Business records changed; rolling back'; END IF;
      IF EXISTS(SELECT 1 FROM direct_function_security old JOIN pg_proc p USING(oid) WHERE ROW(old.proowner,old.prosecdef,old.proconfig,old.proacl) IS DISTINCT FROM ROW(p.proowner,p.prosecdef,p.proconfig,p.proacl)) THEN RAISE EXCEPTION 'Operations function security changed; rolling back'; END IF;
      IF EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='20261016130000' AND statements[1] IS DISTINCT FROM ${quote(patch)}) THEN RAISE EXCEPTION 'Migration version collision'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES('20261016130000','direct_trainer_reallocation',ARRAY[${quote(patch)}]) ON CONFLICT(version) DO NOTHING;
    COMMIT;`,
    { admin: true },
  );
  const after = inspect();
  if (after.gated_functions || after.exposed_decision_rpcs)
    throw Error("Direct-reallocation metadata verification failed");
  console.log(
    "PASS: Operations consent guards removed and old decision collection RPCs retired locally.",
  );
  console.log(
    "PASS: customer, schedule, payment, assignment/history and saved-decision records preserved.",
  );
  console.log("Schema/ACL recovery archive:", backup);
}
