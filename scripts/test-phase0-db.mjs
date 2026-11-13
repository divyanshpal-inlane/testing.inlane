// Local schema clone, synthetic fixtures, no network, no notifications.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import {
  assertLocalDatabase,
  assertLocalDocker,
  docker,
  LOCAL_DB,
  sql,
} from "./phase0-local.mjs";
import { applyVerifiedLocal } from "./apply-phase0-local.mjs";

const container = `phase0-test-${Date.now()}-${process.pid}`;
assertLocalDatabase(LOCAL_DB);
const installed = sql(
  LOCAL_DB,
  "SELECT to_regclass('public.phase0_local_migration_manifest') IS NOT NULL;",
  { readOnly: true },
)
  .split(/\r?\n/)
  .includes("t");
let backup;
if (installed) {
  backup = sql(
    LOCAL_DB,
    "SELECT details->>'backup_path' FROM public.phase0_local_migration_manifest WHERE version='adopted-local-baseline';",
    { readOnly: true },
  )
    .split(/\r?\n/)
    .find((s) => /^\/tmp\/inlane-phase0-\d+\.dump$/.test(s));
  assert(backup, "verified pre-installation schema archive is missing");
}
assertLocalDatabase(LOCAL_DB);
const schema = docker(
  backup
    ? [
        "exec",
        LOCAL_DB,
        "pg_restore",
        "--schema-only",
        "--no-owner",
        "--no-acl",
        "--schema=public",
        "--schema=auth",
        "--schema=supabase_migrations",
        "--file=-",
        backup,
      ]
    : [
        "exec",
        LOCAL_DB,
        "pg_dump",
        "-U",
        "postgres",
        "-d",
        "postgres",
        "--schema-only",
        "--no-owner",
        "--no-acl",
        "--schema=public",
        "--schema=auth",
        "--schema=supabase_migrations",
      ],
);
assertLocalDocker(); // Target creation is exclusively on the verified local daemon.
docker([
  "run",
  "-d",
  "--pull=never",
  "--name",
  container,
  "--label",
  "inlane.phase0=isolated",
  "--network",
  "none",
  "-e",
  "POSTGRES_HOST_AUTH_METHOD=trust",
  "public.ecr.aws/supabase/postgres:15.8.1.020",
  "postgres",
  "-c",
  "shared_preload_libraries=pg_cron",
  "-c",
  "cron.database_name=postgres",
]);
try {
  let ready = false;
  for (let n = 0; n < 120; n++) {
    if (
      !docker(["logs", container]).includes("PostgreSQL init process complete")
    ) {
      await wait(500);
      continue;
    }
    try {
      sql(container, "SELECT 1;");
      ready = true;
      break;
    } catch {
      await wait(500);
    }
  }
  assert(ready, "isolated PostgreSQL did not start");
  sql(
    container,
    `DO $$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','supabase_admin','authenticator','supabase_auth_admin','supabase_storage_admin','supabase_read_only_admin','dashboard_user','pgbouncer','supabase_replication_admin','supabase_functions_admin'] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('CREATE ROLE %I',r); END IF; END LOOP; END $$;
    DROP SCHEMA IF EXISTS auth CASCADE;
    DROP SCHEMA IF EXISTS public CASCADE;
    CREATE SCHEMA public;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS supabase_migrations;
    CREATE SCHEMA IF NOT EXISTS extensions;
    CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
    CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
    CREATE EXTENSION IF NOT EXISTS pg_cron;`,
  );
  sql(
    container,
    schema.replace(
      /CREATE SCHEMA (public|auth|supabase_migrations);/g,
      "CREATE SCHEMA IF NOT EXISTS $1;",
    ),
  );
  // pg_dump --no-acl deliberately excludes live grants. Only schema USAGE is
  // restored for role-level tests; new object grants come from our migrations.
  sql(
    container,
    "GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;",
  );
  console.log(
    "Cloned installed LOCAL schema only; no customer records copied; test container has no network.",
  );
  sql(container, readFileSync("tests/phase0/legacy-fixtures.sql", "utf8"));
  assert.throws(
    () =>
      applyVerifiedLocal(container, {
        testAfterInstall: `UPDATE public."Instructor" SET name='Forbidden synthetic rewrite' WHERE id_instructor='00000000-0000-4000-8000-000000000099';`,
      }),
    /original records changed/,
  );
  assert(
    sql(
      container,
      "SELECT to_regclass('public.schedule_change_event') IS NULL AND to_regclass('public.phase0_local_migration_manifest') IS NULL AND (SELECT name='Phase0 legacy synthetic' FROM public.\"Instructor\" WHERE id_instructor='00000000-0000-4000-8000-000000000099');",
      { readOnly: true },
    )
      .split(/\r?\n/)
      .includes("t"),
    "failed installation left objects or changed a legacy row",
  );
  console.log(
    "PASS: failed preservation assertion rolls back all migrations, history and row changes",
  );
  applyVerifiedLocal(container);
  applyVerifiedLocal(container); // Matching checksums must be a mutation-free retry.
  sql(container, readFileSync("tests/phase0/fixtures.sql", "utf8"));
  sql(container, readFileSync("tests/phase0/contracts.sql", "utf8"));
  console.log("PASS: Phase 0 SQL contracts");
  sql(container, readFileSync("tests/phase0/additional-contracts.sql", "utf8"));
  console.log(
    "PASS: virtual requests, ownership, immutable snapshots, tentative compatibility, and authenticated-role RLS",
  );
  // Additional concurrent tests are intentionally separate sessions, not simulated
  // interleaving inside one transaction. See tests/phase0/concurrency.mjs.
  const { concurrency } = await import("../tests/phase0/concurrency.mjs");
  await concurrency(container);
  console.log("PASS: concurrent interval writes and payment revalidation");
} finally {
  assertLocalDatabase(container, "postgres", true);
  docker(["rm", "-f", container]);
}
