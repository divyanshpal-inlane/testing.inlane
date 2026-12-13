// Narrow, LOCAL-only metadata repair. No remote URLs, frontend secrets, broad
// EXECUTE grants, data repair, old migration replay or notification calls.
import { readFileSync } from "node:fs";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

if (process.argv.slice(2).some((arg) => arg !== "--apply"))
  throw Error("Only --apply is supported");
const file = "20261016120000_fix_trainer_decision_payment_helper_acl.sql";
const patch = readFileSync(`supabase/migrations/${file}`, "utf8");
const quote = (value) => `'${value.replaceAll("'", "''")}'`;
assertLocalDatabase(LOCAL_DB);
const inspect = () =>
  JSON.parse(
    sql(
      LOCAL_DB,
      `SELECT jsonb_build_object(
  'caller_owner',pg_get_userbyid(c.proowner),'helper_owner',pg_get_userbyid(h.proowner),
  'definers',c.prosecdef AND h.prosecdef,
  'needs_repair',NOT has_function_privilege(c.proowner,h.oid,'EXECUTE'),
  'private',NOT has_function_privilege('anon',h.oid,'EXECUTE') AND NOT has_function_privilege('authenticated',h.oid,'EXECUTE') AND NOT has_function_privilege('service_role',h.oid,'EXECUTE'))
 FROM pg_proc c CROSS JOIN pg_proc h
 WHERE c.oid=to_regprocedure('public.trainer_decision_affected_schedules(uuid,uuid)')
 AND h.oid=to_regprocedure('public.phase0_payment_eligible(public."Schedule")');`,
      { readOnly: true, admin: true },
    )
      .split(/\r?\n/)
      .find((line) => line.startsWith("{")) ?? "null",
  );
const before = inspect();
if (
  !before ||
  !before.definers ||
  !before.private ||
  !["postgres", "supabase_admin"].includes(before.caller_owner)
)
  throw Error(
    "STOP: unexpected payment/decision prerequisites or security boundary",
  );
console.log(
  "Verified LOCAL private payment helper and trusted decision-function owner.",
);
if (!process.argv.includes("--apply")) {
  console.log(
    before.needs_repair
      ? "Internal EXECUTE permission is missing. Use --apply for the metadata-only local repair."
      : "Internal permission is correct; no repair needed.",
  );
} else if (!before.needs_repair) {
  console.log("Already repaired. No mutations.");
} else {
  const backup = `/tmp/inlane-trainer-payment-acl-before-${Date.now()}.dump`;
  assertLocalDatabase(LOCAL_DB);
  docker([
    "exec",
    LOCAL_DB,
    "sh",
    "-c",
    `umask 077; PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U supabase_admin -d postgres --schema-only --schema=public --format=custom --file=${backup} && pg_restore --list ${backup} >/dev/null`,
  ]);
  const digest = `SELECT jsonb_build_object(
    'schedules',(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id),'')) FROM "Schedule" t),
    'learners',(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id),'')) FROM "Learner" t),
    'instructors',(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id_instructor),'')) FROM "Instructor" t),
    'enrollments',(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id),'')) FROM enrollment t),
    'payments',(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id),'')) FROM payment t),
    'decisions',(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id),'')) FROM trainer_reallocation_decision t))`;
  // Bodies and owners must stay byte-for-byte equivalent; only one ACL and its
  // new migration-history entry may change. Hold record writes during checks.
  sql(
    LOCAL_DB,
    `BEGIN;
    SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='120s';
    LOCK TABLE "Schedule","Learner","Instructor",enrollment,payment,trainer_reallocation_decision IN SHARE MODE;
    CREATE TEMP TABLE trainer_acl_records ON COMMIT DROP AS ${digest};
    CREATE TEMP TABLE trainer_acl_functions ON COMMIT DROP AS
      SELECT oid,pg_get_functiondef(oid) body,proowner FROM pg_proc
      WHERE oid IN (to_regprocedure('public.trainer_decision_affected_schedules(uuid,uuid)'),to_regprocedure('public.phase0_payment_eligible(public."Schedule")'));
    ${patch}
    DO $$ BEGIN
      IF (SELECT jsonb_build_object FROM trainer_acl_records) IS DISTINCT FROM (${digest}) THEN
        RAISE EXCEPTION 'STOP: business records changed; repair rolled back'; END IF;
      IF EXISTS(SELECT 1 FROM trainer_acl_functions f JOIN pg_proc p USING(oid) WHERE f.body<>pg_get_functiondef(p.oid) OR f.proowner<>p.proowner) THEN
        RAISE EXCEPTION 'STOP: function body/owner changed; repair rolled back'; END IF;
      IF has_function_privilege('anon','public.phase0_payment_eligible(public."Schedule")','EXECUTE')
        OR has_function_privilege('authenticated','public.phase0_payment_eligible(public."Schedule")','EXECUTE')
        OR has_function_privilege('service_role','public.phase0_payment_eligible(public."Schedule")','EXECUTE') THEN
        RAISE EXCEPTION 'STOP: helper exposed to API roles; repair rolled back'; END IF;
      IF EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='20261016120000' AND statements[1] IS DISTINCT FROM ${quote(patch)}) THEN
        RAISE EXCEPTION 'STOP: migration version collision'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements)
      VALUES('20261016120000','fix_trainer_decision_payment_helper_acl',ARRAY[${quote(patch)}]) ON CONFLICT(version) DO NOTHING;
    COMMIT;`,
    { admin: true },
  );
  const after = inspect();
  if (after.needs_repair || !after.private)
    throw Error("Local metadata repair verification failed");
  console.log(
    "PASS: internal permission repaired; helper remains inaccessible to browser/service roles.",
  );
  console.log(
    "PASS: learner, instructor, schedule, payment, enrollment and saved-decision records preserved.",
  );
  console.log("Local schema/ACL recovery archive:", backup);
}
