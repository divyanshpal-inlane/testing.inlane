// Guarded LOCAL metadata installation only. No env/remote services or business
// record changes; inspected schema backup + transactional hash/ACL validation.
import { readFileSync } from "node:fs";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

if (process.argv.slice(2).some((arg) => arg !== "--apply"))
  throw Error("Only --apply is supported");
assertLocalDatabase(LOCAL_DB);
const file = "20261021120000_reconcile_reactivated_trainer_coverage.sql";
const version = file.slice(0, 14);
const body = readFileSync(`supabase/migrations/${file}`, "utf8").replace(
  /\r\n/g,
  "\n",
);
const quote = (text) => `'${text.replaceAll("'", "''")}'`;
const read = (query) =>
  JSON.parse(
    sql(LOCAL_DB, query, { readOnly: true, admin: true })
      .split(/\r?\n/)
      .find((line) => line.startsWith("{")),
  );
const tables = [
  "Instructor",
  "instructor_status_log",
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
  "schedule_no_show",
];
const fingerprint = `SELECT jsonb_build_object(${tables.map((table) => `${quote(table)},(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY md5(to_jsonb(t)::text)),'')) FROM public."${table}" t)`).join(",")}) AS value`;
const security = `SELECT jsonb_object_agg(oid::text,jsonb_build_object('owner',proowner,'definer',prosecdef,'config',proconfig,'acl',proacl::text)) AS value FROM pg_proc WHERE oid IN ('public.trainer_coverage_signals(uuid)'::regprocedure,'public.get_trainer_coverage(uuid)'::regprocedure,'public.get_trainer_reallocation_context(bigint,date)'::regprocedure,'public.get_trainer_reallocation_progress(uuid)'::regprocedure)`;
const booking = `SELECT jsonb_object_agg(signature,md5(pg_get_functiondef(to_regprocedure(signature)))) AS value FROM unnest(ARRAY['public.assign_trainer_slot(bigint,uuid,date,time without time zone,time without time zone,text,uuid,date,text)','public.protect_reallocated_slot()','public.phase0_payment_eligible(public."Schedule")','public.phase0_validate_schedule_change()']) signature`;
const receipt = read(
  `SELECT jsonb_build_object('body',(SELECT statements[1] FROM supabase_migrations.schema_migrations WHERE version='${version}'));`,
);
if (receipt.body && receipt.body !== body)
  throw Error(
    "Installed source differs; refusing to replace migration history",
  );
if (!process.argv.includes("--apply")) {
  console.log(
    `Verified local database. ${version} installed: ${!!receipt.body}. No mutations.`,
  );
} else if (receipt.body) {
  console.log(`${version} already installed locally; no mutations.`);
} else {
  const backup = `/tmp/inlane-reactivation-${version}-before-${Date.now()}.dump`;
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
    CREATE TEMP TABLE booking_before AS ${booking};
    ${body}
    DO $$ BEGIN
      IF (SELECT value FROM business_before) IS DISTINCT FROM (${fingerprint}) THEN RAISE EXCEPTION 'Business/status/audit/settings rows changed; rollback'; END IF;
      IF (SELECT value FROM security_before) IS DISTINCT FROM (${security}) THEN RAISE EXCEPTION 'Existing function security changed; rollback'; END IF;
      IF (SELECT value FROM booking_before) IS DISTINCT FROM (${booking}) THEN RAISE EXCEPTION 'Booking/overlap/payment logic changed; rollback'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES('${version}',${quote(file.slice(15, -4))},ARRAY[${quote(body)}]);
    COMMIT;`,
    { admin: true },
  );
  console.log(
    `${version}: local metadata installed; all business/status/audit/settings hashes, booking checks and existing function ACLs unchanged.`,
  );
  console.log("Local schema recovery archive:", backup);
}
