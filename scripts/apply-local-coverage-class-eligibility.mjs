// LOCAL metadata only. Never reads remote env or changes learner/schedule,
// payment, assignment, notification or instructor records.
import { readFileSync } from "node:fs";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

if (process.argv.slice(2).some((arg) => arg !== "--apply"))
  throw new Error("Only --apply is supported");
assertLocalDatabase(LOCAL_DB);
const files = [
  "20261019130000_filter_payment_locked_coverage_classes.sql",
  "20261019131000_keep_legacy_schedule_enabled_semantics.sql",
];
const quote = (text) => `'${text.replaceAll("'", "''")}'`;
const read = (query) =>
  JSON.parse(
    sql(LOCAL_DB, query, { readOnly: true, admin: true })
      .split(/\r?\n/)
      .find((line) => line.startsWith("{")),
  );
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
const fingerprint = `SELECT jsonb_build_object(${tables.map((t) => `${quote(t)},(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY md5(to_jsonb(t)::text)),'')) FROM public."${t}" t)`).join(",")}) AS value`;
const security = `SELECT jsonb_object_agg(oid::text,jsonb_build_object('owner',proowner,'definer',prosecdef,'config',proconfig,'acl',proacl::text)) AS value FROM pg_proc WHERE oid IN ('public.get_trainer_coverage(uuid)'::regprocedure,'public.get_trainer_reallocation_context(bigint,date)'::regprocedure,'public.get_trainer_reallocation_progress(uuid)'::regprocedure)`;
const planning = `SELECT md5(pg_get_functiondef('public.phase0_payment_eligible(public."Schedule")'::regprocedure)||pg_get_functiondef('public.phase0_require_payment(public."Schedule")'::regprocedure)) AS value`;
for (const file of files) {
  const version = file.slice(0, 14);
  const body = readFileSync(`supabase/migrations/${file}`, "utf8").replace(
    /\r\n/g,
    "\n",
  );
  const receipt = read(
    `SELECT jsonb_build_object('body',(SELECT statements[1] FROM supabase_migrations.schema_migrations WHERE version='${version}'));`,
  );
  if (receipt.body && receipt.body !== body)
    throw new Error(
      "Installed migration source differs; refusing history replacement",
    );
  if (!process.argv.includes("--apply")) {
    console.log(
      `Verified local database. ${version} installed: ${!!receipt.body}. No mutations.`,
    );
    continue;
  }
  if (receipt.body) {
    console.log(`${version} already installed locally; no mutations.`);
    continue;
  }
  const backup = `/tmp/inlane-coverage-class-eligibility-${version}-before-${Date.now()}.dump`;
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
    CREATE TEMP TABLE business_before AS ${fingerprint};
    CREATE TEMP TABLE security_before AS ${security};
    CREATE TEMP TABLE planning_before AS ${planning};
    ${body}
    DO $$ BEGIN
      IF (SELECT value FROM business_before) IS DISTINCT FROM (${fingerprint}) THEN RAISE EXCEPTION 'Business/settings rows changed; rollback'; END IF;
      IF (SELECT value FROM security_before) IS DISTINCT FROM (${security}) THEN RAISE EXCEPTION 'Existing function security changed; rollback'; END IF;
      IF (SELECT value FROM planning_before) IS DISTINCT FROM (${planning}) THEN RAISE EXCEPTION 'General planning/booking payment logic changed; rollback'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements)
      VALUES('${version}',${quote(file.slice(15, -4))},ARRAY[${quote(body)}]);
    COMMIT;`,
    { admin: true },
  );
  console.log(
    `${version}: local coverage metadata updated. Business/settings hashes, general booking logic and existing function security unchanged.`,
  );
  console.log("Local schema recovery archive:", backup);
}
