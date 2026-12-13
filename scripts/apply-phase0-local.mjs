// Original LOCAL database only. No dotenv, remote URLs, Supabase CLI or providers.
// The historical ledger is preserved, not replayed or declared reconciled.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  assertLocalDatabase,
  docker,
  LOCAL_DB,
  migrations,
  sql,
} from "./phase0-local.mjs";

const quote = (s) => `'${s.replaceAll("'", "''")}'`;
const hash = (s) => createHash("sha256").update(s).digest("hex");
const signatures = [
  "public.can_reallocate_trainers()",
  "public.get_trainer_reallocation_context(bigint,date)",
  "public.get_trainer_coverage(uuid)",
  "public.trainer_decision_affected_schedules(uuid,uuid)",
  "public.assign_trainer_slot(bigint,uuid,date,time,time,text,uuid,date,text)",
  "public.change_booking_slot(uuid,bigint,date,time)",
];

// Hash ALL original columns/rows in public and auth while their tables are
// write-locked. Added columns are deliberately not confused with data changes.
// Original rows, including auth/learner/payment records, never leave PostgreSQL.
const preservationStart = `
SET LOCAL lock_timeout='10s';
SET LOCAL statement_timeout='120s';
SELECT pg_advisory_xact_lock(730093001);
DO $$ DECLARE t record; BEGIN
 IF EXISTS(SELECT 1 FROM cron.job WHERE active) THEN RAISE EXCEPTION 'STOP: active local cron requires separate review'; END IF;
 IF EXISTS(SELECT 1 FROM app_settings WHERE key='phase0_closeout') THEN RAISE EXCEPTION 'STOP: unexpected pre-existing closeout setting'; END IF;
 FOR t IN SELECT c.oid::regclass AS rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname IN ('public','auth') AND c.relkind IN ('r','p') ORDER BY n.nspname,c.relname LOOP
  EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE',t.rel);
 END LOOP;
 LOCK TABLE supabase_migrations.schema_migrations,cron.job IN SHARE ROW EXCLUSIVE MODE;
END $$;
CREATE FUNCTION pg_temp.phase0_digest(rel regclass,cols text[],predicate text DEFAULT '') RETURNS text LANGUAGE plpgsql AS $$
DECLARE result text; BEGIN
 EXECUTE format($digest$SELECT md5(coalesce(string_agg(h,'' ORDER BY h),'')) FROM
  (SELECT md5((SELECT jsonb_object_agg(k,to_jsonb(t)->k) FROM unnest($1) k)::text) h FROM %s t %s) hashed$digest$,rel,predicate)
  INTO result USING cols;
 RETURN result;
END $$;
CREATE TEMP TABLE phase0_preserved ON COMMIT DROP AS
 SELECT c.oid::regclass AS rel,array_agg(a.attname::text ORDER BY a.attnum) AS cols,NULL::text AS digest
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
 WHERE n.nspname IN ('public','auth') AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped GROUP BY c.oid;
UPDATE phase0_preserved SET digest=pg_temp.phase0_digest(rel,cols,CASE WHEN rel='public.app_settings'::regclass THEN 'WHERE key<>''phase0_closeout''' ELSE '' END);
CREATE TEMP TABLE phase0_old_history ON COMMIT DROP AS SELECT * FROM supabase_migrations.schema_migrations;
CREATE TEMP TABLE phase0_old_jobs ON COMMIT DROP AS SELECT * FROM cron.job;
CREATE TEMP TABLE phase0_old_sequences ON COMMIT DROP AS SELECT * FROM pg_sequences WHERE schemaname IN ('public','auth');
`;
const preservationEnd = `
DO $$ DECLARE t record; BEGIN
 FOR t IN SELECT * FROM phase0_preserved LOOP
  IF t.digest IS DISTINCT FROM pg_temp.phase0_digest(t.rel,t.cols,CASE WHEN t.rel='public.app_settings'::regclass THEN 'WHERE key<>''phase0_closeout''' ELSE '' END) THEN
   RAISE EXCEPTION 'STOP: original records changed in %; entire installation rolled back',t.rel;
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM phase0_old_history h LEFT JOIN supabase_migrations.schema_migrations m USING(version) WHERE to_jsonb(h) IS DISTINCT FROM to_jsonb(m)) THEN
  RAISE EXCEPTION 'STOP: original migration history changed'; END IF;
 IF EXISTS(SELECT 1 FROM phase0_old_jobs h LEFT JOIN cron.job j USING(jobid) WHERE to_jsonb(h) IS DISTINCT FROM to_jsonb(j)) THEN
  RAISE EXCEPTION 'STOP: original cron changed'; END IF;
 IF EXISTS(SELECT 1 FROM phase0_old_sequences h LEFT JOIN pg_sequences s USING(schemaname,sequencename) WHERE to_jsonb(h) IS DISTINCT FROM to_jsonb(s)) THEN
  RAISE EXCEPTION 'STOP: original application sequence changed'; END IF;
 IF (SELECT value->'enabled' FROM app_settings WHERE key='phase0_closeout') IS DISTINCT FROM 'false'::jsonb
  OR NOT EXISTS(SELECT 1 FROM cron.job WHERE jobname='phase0-stale-class-closeout' AND NOT active)
  OR EXISTS(SELECT 1 FROM cron.job WHERE active) THEN RAISE EXCEPTION 'STOP: scheduled execution must remain disabled'; END IF;
 IF EXISTS(SELECT 1 FROM schedule_change_event) OR EXISTS(SELECT 1 FROM schedule_closeout_run) THEN
  RAISE EXCEPTION 'STOP: installation unexpectedly changed a class outcome'; END IF;
END $$;
NOTIFY pgrst,'reload schema';
`;

export function applyVerifiedLocal(
  container = LOCAL_DB,
  { testAfterInstall = "" } = {},
) {
  assertLocalDatabase(container);
  if (testAfterInstall && container === LOCAL_DB)
    throw new Error(
      "STOP: test injection is forbidden on the original database",
    );
  // Supabase's postgres login is not a superuser and cannot lock cron.job.
  // Use the existing local platform administrator; do not broaden any grants.
  const guardedSql = (text, options = {}) =>
    sql(container, text, { ...options, admin: true });
  const files = migrations().map((file) => {
    const body = readFileSync(`supabase/migrations/${file}`, "utf8").replace(
      /\r\n/g,
      "\n",
    );
    if (/^\s*(?:BEGIN|COMMIT|ROLLBACK)\s*;/im.test(body))
      throw new Error("STOP: migration has an outer transaction terminator");
    return { file, body, version: file.split("_")[0], checksum: hash(body) };
  });
  if (files.length !== 3 || new Set(files.map((f) => f.version)).size !== 3)
    throw new Error("STOP: unexpected Phase 0 migration inventory");
  const prerequisites = guardedSql(
    `DO $$ BEGIN
   IF current_database()<>'postgres' OR current_setting('server_version_num')::int/10000<>15 THEN RAISE EXCEPTION 'STOP: unexpected database'; END IF;
   IF EXISTS(SELECT 1 FROM unnest(ARRAY[${signatures.map(quote).join(",")}]) signature WHERE to_regprocedure(signature) IS NULL) THEN RAISE EXCEPTION 'STOP: required function signature absent'; END IF;
   IF (SELECT atttypid FROM pg_attribute WHERE attrelid='public."Schedule"'::regclass AND attname='id')<>'bigint'::regtype THEN RAISE EXCEPTION 'STOP: Schedule identity is not BIGINT'; END IF;
  END $$;
  SELECT to_regclass('public.phase0_local_migration_manifest') IS NOT NULL;`,
    { readOnly: true },
  );
  if (prerequisites.split(/\r?\n/).includes("t")) {
    const rows = JSON.parse(
      guardedSql(
        "SELECT coalesce(jsonb_agg(jsonb_build_object('version',version,'checksum',checksum) ORDER BY version),'[]') FROM phase0_local_migration_manifest WHERE kind='migration';",
        { readOnly: true },
      )
        .split(/\r?\n/)
        .find((s) => s.startsWith("[")),
    );
    if (
      rows.length === 3 &&
      files.every((f) =>
        rows.some((r) => r.version === f.file && r.checksum === f.checksum),
      )
    ) {
      console.log(
        "Already installed locally with matching checksums; no mutations.",
      );
      return;
    }
    throw new Error(
      "STOP: partial or changed Phase 0 installation requires review",
    );
  }
  const versions = files.map((f) => quote(f.version)).join(",");
  guardedSql(
    `DO $$ BEGIN
   IF EXISTS(SELECT 1 FROM supabase_migrations.schema_migrations WHERE version IN (${versions}))
    OR to_regclass('public.schedule_change_event') IS NOT NULL THEN RAISE EXCEPTION 'STOP: unexpected Phase 0 history/object collision'; END IF;
  END $$;`,
    { readOnly: true },
  );

  // Secure full recovery archive INSIDE the verified local container. Do not
  // export customer records to the repo, host test fixtures, or another service.
  const backup = `/tmp/inlane-phase0-${Date.now()}.dump`;
  assertLocalDatabase(container); // Immediately before this filesystem mutation.
  const user = container === LOCAL_DB ? "postgres" : "supabase_admin";
  docker([
    "exec",
    container,
    "sh",
    "-c",
    `umask 077; pg_dump -U ${user} -d postgres --format=custom --file=${backup} && pg_restore --list ${backup} >/dev/null`,
  ]);
  assertLocalDatabase(container);
  const schema = docker([
    "exec",
    container,
    "pg_restore",
    "--schema-only",
    "--schema=public",
    "--schema=auth",
    "--schema=supabase_migrations",
    "--no-owner",
    "--no-acl",
    "--file=-",
    backup,
  ]);
  const prefixes = readdirSync("supabase/migrations")
    .filter((f) => f.endsWith(".sql"))
    .map((f) => f.split("_")[0]);
  const collisions = [
    ...new Set(prefixes.filter((p, i) => prefixes.indexOf(p) !== i)),
  ];
  const details = {
    backup_path: backup,
    schema_sha256: hash(schema),
    historical_prefix_collisions: collisions,
    history_policy:
      "Installed local baseline adopted; historical entries preserved, not replayed or fabricated. This is not full schema/ACL equivalence.",
    preservation:
      "Every existing public/auth table's original columns/rows, original history/jobs and application sequences checked under write locks before commit",
  };
  const ledger = `CREATE TABLE public.phase0_local_migration_manifest (
   version text PRIMARY KEY,checksum text NOT NULL,kind text NOT NULL,
   details jsonb NOT NULL DEFAULT '{}',installed_at timestamptz NOT NULL DEFAULT now());
   ALTER TABLE public.phase0_local_migration_manifest ENABLE ROW LEVEL SECURITY;
   REVOKE ALL ON public.phase0_local_migration_manifest FROM PUBLIC,anon,authenticated;
   INSERT INTO public.phase0_local_migration_manifest(version,checksum,kind,details)
   VALUES('adopted-local-baseline',${quote(hash(schema))},'adopted-not-replayed',${quote(JSON.stringify(details))}::jsonb||jsonb_build_object('recorded_versions',(SELECT jsonb_agg(version ORDER BY version) FROM phase0_old_history)));`;
  const install = files
    .map(
      (f) => `${f.body}
   INSERT INTO public.phase0_local_migration_manifest(version,checksum,kind) VALUES(${quote(f.file)},${quote(f.checksum)},'migration');
   INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES(${quote(f.version)},${quote(f.file.slice(15, -4))},ARRAY['Applied atomically by guarded local Phase 0 runner']);`,
    )
    .join("\n");
  // ALL three migrations, adoption, ledgers and preservation assertions commit
  // together. Any SQL failure rolls back everything; no customer repair occurs.
  guardedSql(
    `BEGIN;\n${preservationStart}\n${ledger}\n${install}\n${testAfterInstall}\n${preservationEnd}\nCOMMIT;`,
  );
  console.log(
    "PASS: all 3 Phase 0 migrations applied atomically to verified LOCAL PostgreSQL.",
  );
  console.log(
    "PASS: original public/auth records, history, jobs and application sequences preserved.",
  );
  console.log(
    "PASS: closeout setting false; new cron inactive; no class outcomes changed.",
  );
  console.log(
    `Local recovery archive retained inside database container: ${backup}`,
  );
}
if (process.argv[1] === fileURLToPath(import.meta.url)) applyVerifiedLocal();
