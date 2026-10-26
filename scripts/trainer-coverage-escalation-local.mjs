// LOCAL ONLY. No dotenv, linked project, remote APIs, messaging or provisioning.
// --apply | --verify | --inspect-owners <json> | --configure-owners <json>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

export const escalationMigration =
  "20261024120000_trainer_coverage_escalation_foundation.sql";
const version = escalationMigration.slice(0, 14);
const literal = (text) => `'${String(text).replaceAll("'", "''")}'`;
const json = (text) =>
  JSON.parse(
    text
      .split(/\r?\n/)
      .find((line) => line.startsWith("{") || line.startsWith("[")),
  );
const read = (query, db = LOCAL_DB) =>
  json(sql(db, query, { readOnly: true, admin: true }));

export function validateEscalationOwners(input) {
  assert(
    Array.isArray(input) && input.length === 3,
    "Supply exactly three owners",
  );
  const owners = input
    .map((owner) => {
      assert(owner && typeof owner === "object" && !Array.isArray(owner));
      const fields = Object.keys(owner).sort();
      const key = owner.user_id != null ? "user_id" : "admin_id";
      assert.deepEqual(
        fields,
        [key, "level"].sort(),
        "Use level plus one explicit User/Admin primary key",
      );
      assert(
        Number.isInteger(owner.level) && owner.level >= 1 && owner.level <= 3,
      );
      assert(
        typeof owner[key] === "string" &&
          /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(owner[key]),
      );
      return { level: owner.level, [key]: owner[key].toLowerCase() };
    })
    .sort((a, b) => a.level - b.level);
  assert.deepEqual(
    owners.map((owner) => owner.level),
    [1, 2, 3],
  );
  return owners;
}

// Exact, explicitly typed profile IDs. Names, creator/admin_id and auth UUIDs
// are never used to select a replacement profile or infer an Admin identity.
export function inspectEscalationOwners(input, db = LOCAL_DB) {
  assertLocalDatabase(db);
  const owners = validateEscalationOwners(input);
  const values = owners
    .map(
      (o) =>
        `(${o.level},${literal(o.user_id ? "user" : "admin")},${literal(o.user_id ?? o.admin_id)}::uuid)`,
    )
    .join(",");
  return read(
    `WITH refs(level,kind,id) AS (VALUES ${values})
    SELECT jsonb_agg(jsonb_build_object('level',r.level,'kind',r.kind,'id',r.id,
      'exists',coalesce(u.id,a.id) IS NOT NULL,'name',coalesce(u.name,a.name),
      'is_admin',a.is_admin,'creator_admin_id',u.created_by_admin_id,
      'matching_auth_accounts',(SELECT count(*) FROM auth.users auth_user
        WHERE length(regexp_replace(coalesce(u.phone,a.phone,''),'[^0-9]','','g'))>=10
          AND right(regexp_replace(auth_user.phone,'[^0-9]','','g'),10)=right(regexp_replace(coalesce(u.phone,a.phone),'[^0-9]','','g'),10)),
      'matching_admin_accounts',CASE WHEN r.kind='user' THEN (SELECT count(*) FROM public."Admin" candidate
        WHERE candidate.id=u.id OR (length(regexp_replace(coalesce(u.phone,''),'[^0-9]','','g'))>=10
          AND right(regexp_replace(candidate.phone,'[^0-9]','','g'),10)=right(regexp_replace(u.phone,'[^0-9]','','g'),10))) ELSE NULL END
    ) ORDER BY r.level) FROM refs r
    LEFT JOIN public."User" u ON r.kind='user' AND u.id=r.id
    LEFT JOIN public."Admin" a ON r.kind='admin' AND a.id=r.id;`,
    db,
  );
}

export function escalationCatalog(db = LOCAL_DB) {
  return read(
    `SELECT jsonb_build_object(
    'exists',to_regclass('public.trainer_coverage_escalation_owners') IS NOT NULL,
    'owners',(SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY escalation_level),'[]') FROM public.trainer_coverage_escalation_owners o),
    'rls',(SELECT relrowsecurity FROM pg_class WHERE oid='public.trainer_coverage_escalation_owners'::regclass),
    'policies',(SELECT count(*) FROM pg_policy WHERE polrelid='public.trainer_coverage_escalation_owners'::regclass),
    'grants',(SELECT jsonb_object_agg(role,privileges) FROM (
      SELECT r.role,coalesce(jsonb_agg(p.privilege ORDER BY p.privilege) FILTER(WHERE has_table_privilege(r.role,'public.trainer_coverage_escalation_owners',p.privilege)),'[]') privileges
      FROM unnest(ARRAY['anon','authenticated','service_role']) r(role)
      CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(privilege) GROUP BY r.role) g),
    'columns',(SELECT jsonb_agg(jsonb_build_object('name',column_name,'type',data_type,'nullable',is_nullable,'default',column_default) ORDER BY ordinal_position)
      FROM information_schema.columns WHERE table_schema='public' AND table_name='trainer_reallocation' AND column_name IN ('escalation_level','escalated_to_level_at')),
    'index',(SELECT pg_get_indexdef(to_regclass('public.trainer_reallocation_escalation_queue_idx'))),
    'trigger',(SELECT count(*) FROM pg_trigger WHERE tgrelid='public.trainer_reallocation'::regclass AND tgname='validate_trainer_escalation_entry' AND tgenabled='O'),
    'parallel_case_table',to_regclass('public.reallocation_escalations') IS NOT NULL);`,
    db,
  );
}

export function verifyEscalationCatalog(db = LOCAL_DB) {
  const c = escalationCatalog(db);
  assert(c.exists && c.rls && c.policies === 0 && !c.parallel_case_table);
  assert.deepEqual(c.grants, {
    anon: [],
    authenticated: [],
    service_role: ["INSERT", "SELECT", "UPDATE"],
  });
  assert.deepEqual(c.columns, [
    {
      name: "escalation_level",
      type: "smallint",
      nullable: "YES",
      default: null,
    },
    {
      name: "escalated_to_level_at",
      type: "timestamp with time zone",
      nullable: "YES",
      default: null,
    },
  ]);
  assert.match(c.index, /\(escalation_level, escalated_to_level_at\)/);
  assert.match(c.index, /status <> 'resolved'::text/);
  assert.equal(c.trigger, 1);
  return c;
}

// Transactional preservation under locks, including local settings, case status,
// event/audit/payment/account/auth/storage data, cron and original function ACLs.
const preservedColumns = "ARRAY['escalation_level','escalated_to_level_at']";
function preserveBefore(excludeOwners = false) {
  return `DO $$ DECLARE t record; queued boolean:=false; BEGIN
    IF to_regclass('net.http_request_queue') IS NOT NULL THEN EXECUTE 'SELECT EXISTS(SELECT 1 FROM net.http_request_queue)' INTO queued; END IF;
    IF EXISTS(SELECT 1 FROM cron.job WHERE active) OR queued THEN RAISE EXCEPTION 'Local background activity requires review'; END IF;
    FOR t IN SELECT c.oid::regclass rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p') ORDER BY n.nspname,c.relname LOOP EXECUTE format('LOCK TABLE %s IN SHARE MODE',t.rel); END LOOP;
  END $$;
  CREATE TEMP TABLE escalation_rows_before ON COMMIT DROP AS SELECT c.oid::regclass rel,NULL::text digest,
    CASE WHEN c.oid='public.trainer_reallocation'::regclass AND ${!excludeOwners} THEN ${literal(preservedColumns)} ELSE 'ARRAY[]::text[]' END ignored
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p') ${excludeOwners ? "AND NOT (n.nspname='public' AND c.relname='trainer_coverage_escalation_owners')" : ""};
  DO $$ DECLARE t record; h text; BEGIN FOR t IN SELECT * FROM escalation_rows_before LOOP
    EXECUTE format('SELECT md5(coalesce(string_agg(md5((to_jsonb(x)-%s)::text),'''' ORDER BY md5((to_jsonb(x)-%s)::text)),'''')) FROM %s x',t.ignored,t.ignored,t.rel) INTO h;
    UPDATE escalation_rows_before SET digest=h WHERE rel=t.rel;
  END LOOP; END $$;
  CREATE TEMP TABLE escalation_functions_before ON COMMIT DROP AS SELECT oid,md5(pg_get_functiondef(oid)) body,proowner,proacl::text acl,proconfig FROM pg_proc WHERE pronamespace='public'::regnamespace AND prokind='f';
  CREATE TEMP TABLE escalation_security_before ON COMMIT DROP AS SELECT oid,relowner,relacl::text acl,relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid IN (SELECT rel FROM escalation_rows_before);
  CREATE TEMP TABLE escalation_cron_before ON COMMIT DROP AS SELECT * FROM cron.job;
  CREATE TEMP TABLE escalation_history_before ON COMMIT DROP AS SELECT * FROM supabase_migrations.schema_migrations;`;
}
const preserveAfter = `DO $$ DECLARE t record; h text; BEGIN
  FOR t IN SELECT * FROM escalation_rows_before LOOP
    EXECUTE format('SELECT md5(coalesce(string_agg(md5((to_jsonb(x)-%s)::text),'''' ORDER BY md5((to_jsonb(x)-%s)::text)),'''')) FROM %s x',
      t.ignored,t.ignored,t.rel) INTO h;
    IF h IS DISTINCT FROM t.digest THEN RAISE EXCEPTION 'Existing records changed in %; rollback',t.rel; END IF;
  END LOOP;
  IF EXISTS(SELECT 1 FROM escalation_functions_before b LEFT JOIN pg_proc p ON p.oid=b.oid WHERE p.oid IS NULL OR (b.body,b.proowner,b.acl,b.proconfig) IS DISTINCT FROM (md5(pg_get_functiondef(p.oid)),p.proowner,p.proacl::text,p.proconfig)) THEN RAISE EXCEPTION 'Original functions/security changed'; END IF;
  IF EXISTS(SELECT 1 FROM escalation_security_before b JOIN pg_class c ON c.oid=b.oid WHERE (b.relowner,b.acl,b.relrowsecurity,b.relforcerowsecurity) IS DISTINCT FROM (c.relowner,c.relacl::text,c.relrowsecurity,c.relforcerowsecurity)) THEN RAISE EXCEPTION 'Original table security changed'; END IF;
  IF EXISTS((SELECT * FROM escalation_cron_before EXCEPT SELECT * FROM cron.job) UNION ALL (SELECT * FROM cron.job EXCEPT SELECT * FROM escalation_cron_before)) THEN RAISE EXCEPTION 'Cron changed'; END IF;
  IF EXISTS((SELECT * FROM escalation_history_before EXCEPT SELECT * FROM supabase_migrations.schema_migrations) UNION ALL (SELECT * FROM supabase_migrations.schema_migrations EXCEPT SELECT * FROM escalation_history_before)) THEN RAISE EXCEPTION 'Original migration history changed'; END IF;
END $$;`;

export function configureEscalationOwners(input, db = LOCAL_DB) {
  assertLocalDatabase(db);
  const owners = validateEscalationOwners(input);
  verifyEscalationCatalog(db);
  const profiles = inspectEscalationOwners(owners, db);
  assert(
    profiles.every(
      (p) =>
        p.exists &&
        p.matching_auth_accounts === 1 &&
        (p.kind !== "admin" || p.is_admin === true),
    ),
    "Every explicit profile must exist with one matching auth identity; no provisioning is performed",
  );
  const values = owners
    .map(
      (o) =>
        `(${o.level},${o.user_id ? literal(o.user_id) + "::uuid" : "NULL::uuid"},${o.admin_id ? literal(o.admin_id) + "::uuid" : "NULL::uuid"})`,
    )
    .join(",");
  sql(
    db,
    `BEGIN; SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='120s'; SELECT pg_advisory_xact_lock(730093001);
    ${preserveBefore(true)}
    LOCK TABLE public.trainer_coverage_escalation_owners IN SHARE ROW EXCLUSIVE MODE;
    CREATE TEMP TABLE escalation_requested(level,user_id,admin_id) ON COMMIT DROP AS VALUES ${values};
    DO $$ BEGIN IF EXISTS(SELECT 1 FROM public.trainer_coverage_escalation_owners o JOIN escalation_requested r ON r.level=o.escalation_level WHERE (o.user_id,o.admin_id) IS DISTINCT FROM (r.user_id,r.admin_id)) THEN RAISE EXCEPTION 'Existing owner differs; explicit ownership review required'; END IF; END $$;
    INSERT INTO public.trainer_coverage_escalation_owners(escalation_level,user_id,admin_id)
      SELECT level,user_id,admin_id FROM escalation_requested ON CONFLICT(escalation_level) DO NOTHING;
    ${preserveAfter}
    COMMIT;`,
    { admin: true },
  );
  return profiles;
}

export function applyEscalationFoundationLocal() {
  assertLocalDatabase(LOCAL_DB);
  const body = readFileSync(
    `supabase/migrations/${escalationMigration}`,
    "utf8",
  ).replace(/\r\n/g, "\n");
  const receipt = read(
    `SELECT jsonb_build_object('body',(SELECT statements[1] FROM supabase_migrations.schema_migrations WHERE version='${version}'),'table',to_regclass('public.trainer_coverage_escalation_owners') IS NOT NULL);`,
  );
  if (receipt.body) {
    assert.equal(receipt.body, body, "Installed migration source differs");
    verifyEscalationCatalog();
    console.log("Already installed locally; source and catalog verified.");
    return;
  }
  assert.equal(receipt.table, false, "Untracked ownership schema needs review");
  const backup = `/tmp/inlane-phase32-before-${Date.now()}.dump`;
  docker([
    "exec",
    LOCAL_DB,
    "sh",
    "-c",
    `umask 077; PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on" pg_dump -U supabase_admin -d postgres --format=custom --schema=public --file=${backup} && pg_restore --list ${backup} >/dev/null`,
  ]);
  sql(
    LOCAL_DB,
    `BEGIN; SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='120s'; SELECT pg_advisory_xact_lock(730093001);
    ${preserveBefore()}
    ${body}
    ${preserveAfter}
    DO $$ BEGIN IF EXISTS(SELECT 1 FROM public.trainer_reallocation WHERE escalation_level IS NOT NULL OR escalated_to_level_at IS NOT NULL) THEN RAISE EXCEPTION 'Migration must not invent transitions'; END IF; END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements) VALUES('${version}','trainer_coverage_escalation_foundation',ARRAY[${literal(body)}]);
    COMMIT;`,
    { admin: true },
  );
  verifyEscalationCatalog();
  console.log(
    "PASS: local foundation installed; original account/case/status/history/settings/functions/security preserved; no transitions or sends.",
  );
  console.log("Local pre-install public data/schema recovery archive:", backup);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, file, ...extra] = process.argv.slice(2);
  assert(!extra.length);
  if (mode === "--apply" && !file) applyEscalationFoundationLocal();
  else if (mode === "--verify" && !file) {
    const catalog = verifyEscalationCatalog();
    console.log(
      "PASS: local escalation foundation verified; configured owners:",
      catalog.owners.length,
    );
  } else if (
    ["--inspect-owners", "--configure-owners"].includes(mode) &&
    file
  ) {
    const input = JSON.parse(readFileSync(file, "utf8"));
    console.log(
      mode === "--inspect-owners"
        ? inspectEscalationOwners(input)
        : configureEscalationOwners(input),
    );
  } else
    throw new Error(
      "Use --apply, --verify, --inspect-owners <json> or --configure-owners <json>",
    );
}
