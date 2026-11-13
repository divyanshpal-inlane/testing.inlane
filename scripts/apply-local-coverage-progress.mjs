// LOCAL read-only projection installation. No record changes, old migration
// replay, notification, assignment or booking calls.
import { readFileSync } from "node:fs";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

if (process.argv.slice(2).some((arg) => arg !== "--apply"))
  throw Error("Only --apply is supported");
const file = "20261016140000_trainer_reallocation_progress.sql";
const body = readFileSync(`supabase/migrations/${file}`, "utf8").replace(
  /\r\n/g,
  "\n",
);
const quote = (s) => `'${s.replaceAll("'", "''")}'`;
assertLocalDatabase(LOCAL_DB);
const read = (text) => sql(LOCAL_DB, text, { readOnly: true, admin: true });
const existing = read(
  "SELECT to_regprocedure('public.get_trainer_reallocation_progress(uuid)') IS NOT NULL;",
)
  .split(/\r?\n/)
  .includes("t");
if (!process.argv.includes("--apply"))
  console.log(
    `Verified LOCAL; progress projection installed: ${existing}. No mutations.`,
  );
else if (existing) {
  const valid = read(
    `SELECT EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='20261016140000' AND statements[1]=${quote(body)});`,
  )
    .split(/\r?\n/)
    .includes("t");
  if (!valid)
    throw Error(
      "Projection exists without a matching installation record; refusing blind replacement",
    );
  console.log("Already installed with matching source. No mutations.");
} else {
  const backup = `/tmp/inlane-coverage-progress-before-${Date.now()}.dump`;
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
    DO $$ BEGIN
      IF to_regclass('public.schedule_change_event') IS NULL OR to_regprocedure('public.get_trainer_coverage(uuid)') IS NULL THEN RAISE EXCEPTION 'Phase 0 prerequisites missing'; END IF;
      IF EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='20261016140000') THEN RAISE EXCEPTION 'Migration version collision'; END IF;
    END $$;
    ${body}
    DO $$ BEGIN
      IF has_function_privilege('anon','public.get_trainer_reallocation_progress(uuid)','EXECUTE') OR has_function_privilege('authenticated','public.get_trainer_reallocation_progress(uuid)','EXECUTE') THEN RAISE EXCEPTION 'Projection exposed outside the manager-checked API'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements)
      VALUES('20261016140000','trainer_reallocation_progress',ARRAY[${quote(body)}]);
    COMMIT;`,
    { admin: true },
  );
  console.log(
    "PASS: service-only read projection installed locally; no learner/class/assignment records changed.",
  );
  console.log("Schema/ACL recovery archive:", backup);
}
