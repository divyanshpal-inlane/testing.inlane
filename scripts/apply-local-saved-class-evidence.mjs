// LOCAL metadata only. No dotenv/remote endpoints, business-data updates,
// scheduling calls, messaging, or production deployment.
import { readFileSync } from "node:fs";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

if (process.argv.slice(2).some((arg) => arg !== "--apply"))
  throw new Error("Only --apply is supported");
assertLocalDatabase(LOCAL_DB);
const file = "20261019120000_cover_saved_reallocation_class_date.sql";
const body = readFileSync(`supabase/migrations/${file}`, "utf8").replace(
  /\r\n/g,
  "\n",
);
if (!process.argv.includes("--apply")) {
  console.log(
    "Verified local database. --apply changes only the existing snapshot function; no business rows.",
  );
} else {
  const backup = `/tmp/inlane-saved-class-evidence-before-${Date.now()}.dump`;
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
    "app_settings",
    "instructor_leave_request",
    "instructor_service_zones",
    "trainer_reallocation",
    "trainer_reallocation_event",
    "schedule_change_event",
  ];
  const fingerprint = `SELECT jsonb_build_object(${tables.map((t) => `'${t}',(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY md5(to_jsonb(t)::text)),'')) FROM public."${t}" t)`).join(",")}) AS value`;
  const security = `SELECT jsonb_build_object('owner',proowner,'definer',prosecdef,'config',proconfig,'acl',proacl::text) AS value FROM pg_proc WHERE oid='public.phase0_original_reallocation_context(bigint,date)'::regprocedure`;
  const quote = (value) => `'${value.replaceAll("'", "''")}'`;
  sql(
    LOCAL_DB,
    `BEGIN; SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='120s';
    CREATE TEMP TABLE business_before AS ${fingerprint};
    CREATE TEMP TABLE security_before AS ${security};
    ${body}
    DO $$ BEGIN
      IF (SELECT value FROM business_before) IS DISTINCT FROM (${fingerprint}) THEN RAISE EXCEPTION 'Business rows changed; rollback'; END IF;
      IF (SELECT value FROM security_before) IS DISTINCT FROM (${security}) THEN RAISE EXCEPTION 'Function security changed; rollback'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements)
    VALUES('20261019120000','cover_saved_reallocation_class_date',ARRAY[${quote(body)}])
    ON CONFLICT(version) DO NOTHING;
    COMMIT;`,
    { admin: true },
  );
  console.log(
    "Local snapshot metadata updated; business/settings row hashes and function security unchanged.",
  );
  console.log("Local schema recovery archive:", backup);
}
