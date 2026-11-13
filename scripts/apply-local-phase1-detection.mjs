// Metadata-only LOCAL installation. Default inspects; --apply never seeds or
// changes business records, replays Phase 0, sends messages or assigns classes.
import { readFileSync } from "node:fs";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

if (process.argv.slice(2).some((a) => a !== "--apply"))
  throw Error("Only --apply is supported");
const version = "20261018100000",
  file = `${version}_phase1_trainer_coverage_detection.sql`;
const body = readFileSync(`supabase/migrations/${file}`, "utf8").replace(
  /\r\n/g,
  "\n",
);
const quote = (s) => `'${s.replaceAll("'", "''")}'`;
assertLocalDatabase(LOCAL_DB);
const read = (text) => sql(LOCAL_DB, text, { readOnly: true, admin: true });
const yes = (text) => text.split(/\r?\n/).includes("t");
const exists = yes(
  read(
    "SELECT to_regprocedure('public.trainer_coverage_signals(uuid)') IS NOT NULL;",
  ),
);
if (!process.argv.includes("--apply")) {
  console.log(
    `Verified LOCAL; Phase 1 detection installed: ${exists}. No mutations.`,
  );
} else if (exists) {
  if (
    !yes(
      read(
        `SELECT EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='${version}' AND statements[1]=${quote(body)});`,
      ),
    )
  )
    throw Error(
      "Existing detection has no matching migration source; refusing blind replacement",
    );
  console.log("Already installed with matching source. No mutations.");
} else {
  const backup = `/tmp/inlane-phase1-detection-before-${Date.now()}.dump`;
  assertLocalDatabase(LOCAL_DB);
  docker([
    "exec",
    LOCAL_DB,
    "sh",
    "-c",
    `umask 077; PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U supabase_admin -d postgres --schema-only --schema=public --format=custom --file=${backup} && pg_restore --list ${backup} >/dev/null`,
  ]);
  const tables = [
    "Instructor",
    "Learner",
    "Schedule",
    "enrollment",
    "payment",
    "schedule_preferences",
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
  const security = `SELECT jsonb_agg(jsonb_build_object('oid',p.oid,'owner',p.proowner,'definer',p.prosecdef,'config',p.proconfig,'acl',p.proacl::text) ORDER BY p.oid) AS value FROM pg_proc p WHERE p.oid IN (to_regprocedure('public.get_trainer_coverage(uuid)'),to_regprocedure('public.get_trainer_reallocation_context(bigint,date)'),to_regprocedure('public.get_trainer_reallocation_progress(uuid)'))`;
  sql(
    LOCAL_DB,
    `BEGIN;
    SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='120s';
    LOCK TABLE "Instructor","Learner",instructor_service_zones,instructor_leave_request,"Instructor Unavailability",enrollment,"Courses","Lesson",payment,schedule_preferences,trainer_reallocation,trainer_reallocation_event,"Schedule",schedule_change_event,schedule_no_show,instructor_status_log IN SHARE ROW EXCLUSIVE MODE;
    CREATE TEMP TABLE phase1_business_before AS ${fingerprints};
    CREATE TEMP TABLE phase1_security_before AS ${security};
    DO $$ BEGIN IF EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='${version}') THEN RAISE EXCEPTION 'Migration version collision'; END IF; END $$;
    ${body}
    DO $$ BEGIN
      IF (SELECT value FROM phase1_business_before) IS DISTINCT FROM (${fingerprints}) THEN RAISE EXCEPTION 'Business records changed; rollback required'; END IF;
      IF (SELECT value FROM phase1_security_before) IS DISTINCT FROM (${security}) THEN RAISE EXCEPTION 'Existing coverage RPC security changed'; END IF;
      IF EXISTS(SELECT 1 FROM pg_proc WHERE oid IN (to_regprocedure('public.trainer_coverage_signals(uuid)'),to_regprocedure('public.trainer_coverage_unavailable(text,boolean)')) AND (has_function_privilege('anon',oid,'EXECUTE') OR has_function_privilege('authenticated',oid,'EXECUTE') OR has_function_privilege('service_role',oid,'EXECUTE'))) THEN RAISE EXCEPTION 'Private detection helpers exposed'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES('${version}','phase1_trainer_coverage_detection',ARRAY[${quote(body)}]);
    COMMIT;`,
    { admin: true },
  );
  console.log(
    "PASS: local Phase 1 metadata installed; existing record hashes and RPC security unchanged.",
  );
  console.log("Schema/ACL recovery archive:", backup);
}
