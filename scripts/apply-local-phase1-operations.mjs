// Guarded LOCAL metadata installation; no real cases/assignments/settings
// seeding, messaging, old migration replay or production operations.
import { readFileSync } from "node:fs";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

if (process.argv.slice(2).some((a) => a !== "--apply"))
  throw Error("Only --apply is supported");
assertLocalDatabase(LOCAL_DB);
const read = (text) => sql(LOCAL_DB, text, { readOnly: true, admin: true }),
  yes = (text) => text.split(/\r?\n/).includes("t"),
  quote = (s) => `'${s.replaceAll("'", "''")}'`;
const files = [
  "20261018220000_complete_phase1_coverage_operations.sql",
  "20261018223000_preserve_completed_coverage_case_episodes.sql",
  "20261019090000_remove_trainer_coverage_sla.sql",
];
const tables = [
  "Instructor",
  "Learner",
  "Schedule",
  "enrollment",
  "payment",
  "schedule_preferences",
  "app_settings",
  "instructor_leave_request",
  "instructor_service_zones",
  "trainer_reallocation",
  "trainer_reallocation_event",
  "trainer_reallocation_decision",
  "schedule_change_event",
  "schedule_no_show",
  "instructor_status_log",
];
const fingerprints = `SELECT jsonb_build_object(${tables.map((t) => `${quote(t)},(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY md5(to_jsonb(t)::text)),'')) FROM public."${t}" t)`).join(",")}) AS value`;
const security = `SELECT jsonb_object_agg(p.oid::text,jsonb_build_object('owner',p.proowner,'definer',p.prosecdef,'config',p.proconfig,'acl',p.proacl::text)) AS value FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'`;
for (const file of files) {
  const version = file.slice(0, 14),
    body = readFileSync(`supabase/migrations/${file}`, "utf8").replace(
      /\r\n/g,
      "\n",
    ),
    recorded = yes(
      read(
        `SELECT EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='${version}');`,
      ),
    );
  if (!process.argv.includes("--apply")) {
    console.log(
      `Verified LOCAL; ${version} installed: ${recorded}. No mutations.`,
    );
    continue;
  }
  if (recorded) {
    if (
      !yes(
        read(
          `SELECT EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='${version}' AND statements[1]=${quote(body)});`,
        ),
      )
    )
      throw Error(
        "Installed metadata source differs; refusing blind replacement",
      );
    console.log(
      `${version}: already installed with matching source. No mutations.`,
    );
    continue;
  }
  if (
    file === files[0] &&
    yes(
      read(
        "SELECT to_regprocedure('public.trainer_coverage_case_status(jsonb)') IS NOT NULL;",
      ),
    )
  )
    throw Error("Existing integration has no matching receipt");
  const backup = `/tmp/inlane-phase1-operations-${version}-before-${Date.now()}.dump`;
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
    `BEGIN; SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='120s';
 LOCK TABLE "Instructor","Learner",instructor_service_zones,instructor_leave_request,"Instructor Unavailability",enrollment,"Courses","Lesson",payment,schedule_preferences,app_settings,trainer_reallocation,trainer_reallocation_event,"Schedule",schedule_change_event,schedule_no_show,instructor_status_log IN SHARE ROW EXCLUSIVE MODE;
 CREATE TEMP TABLE coverage_business_before AS ${fingerprints}; CREATE TEMP TABLE coverage_security_before AS ${security};
 DO $$ BEGIN IF EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='${version}') THEN RAISE EXCEPTION 'Migration version collision'; END IF; END $$;
 ${body}
 DO $$ BEGIN
 IF (SELECT value FROM coverage_business_before) IS DISTINCT FROM (${fingerprints}) THEN RAISE EXCEPTION 'Business/settings records changed; rollback'; END IF;
 IF (SELECT value FROM coverage_security_before) IS DISTINCT FROM (SELECT jsonb_object_agg(p.oid::text,jsonb_build_object('owner',p.proowner,'definer',p.prosecdef,'config',p.proconfig,'acl',p.proacl::text)) FROM pg_proc p WHERE (SELECT value FROM coverage_security_before)?p.oid::text) THEN RAISE EXCEPTION 'Existing function security changed'; END IF;
 IF has_function_privilege('authenticated','public.mark_trainer_no_replacement(bigint,text,uuid,date,text)','EXECUTE') OR has_function_privilege('anon','public.ops_override_trainer_coverage(bigint,uuid,jsonb,text,text)','EXECUTE') OR has_function_privilege('service_role','public.trainer_coverage_case_status(jsonb)','EXECUTE') THEN RAISE EXCEPTION 'Unexpected integration permissions'; END IF;
 END $$;
 INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES('${version}',${quote(file.slice(15, -4))},ARRAY[${quote(body)}]); COMMIT;`,
    { admin: true },
  );
  console.log(
    `PASS ${version}: local metadata installed; business/settings hashes and existing function security unchanged.`,
  );
  console.log("Schema/ACL recovery archive:", backup);
}
