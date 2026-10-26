// LOCAL ONLY: no dotenv, linked project, remote URLs, credentials or providers.
// node scripts/notification-log-local.mjs [--apply | --verify]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { assertLocalDatabase, docker, LOCAL_DB, sql } from "./phase0-local.mjs";

export const notificationMigration =
  "20261022140000_create_notification_log.sql";
const version = notificationMigration.slice(0, 14);
const literal = (value) => `'${value.replaceAll("'", "''")}'`;
const json = (text) =>
  JSON.parse(text.split(/\r?\n/).find((line) => line.startsWith("{")));

export function notificationCatalog(container = LOCAL_DB) {
  return json(
    sql(
      container,
      `WITH target AS (SELECT * FROM pg_class WHERE oid=to_regclass('public.notification_log'))
      SELECT jsonb_build_object(
        'exists',EXISTS(SELECT 1 FROM target WHERE relkind='r'),
        'owner',(SELECT pg_get_userbyid(relowner) FROM target),
        'rls',(SELECT relrowsecurity FROM target),
        'force_rls',(SELECT relforcerowsecurity FROM target),
        'columns',(SELECT jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull,'default',pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
          FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=(SELECT oid FROM target) AND a.attnum>0 AND NOT a.attisdropped),
        'constraints',(SELECT jsonb_agg(jsonb_build_object('name',c.conname,'type',c.contype,'definition',pg_get_constraintdef(c.oid),'validated',c.convalidated,
          'columns',ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.ord),
          'referenced_schema',n.nspname,'referenced_table',r.relname,
          'referenced_columns',ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.num ORDER BY k.ord),
          'on_delete',c.confdeltype,'on_update',c.confupdtype) ORDER BY c.conname)
          FROM pg_constraint c LEFT JOIN pg_class r ON r.oid=c.confrelid LEFT JOIN pg_namespace n ON n.oid=r.relnamespace WHERE c.conrelid=(SELECT oid FROM target)),
        'indexes',(SELECT jsonb_agg(jsonb_build_object('name',r.relname,'method',am.amname,'primary',i.indisprimary,'valid',i.indisvalid,'ready',i.indisready,
          'columns',ARRAY(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num ORDER BY k.ord),
          'predicate',pg_get_expr(i.indpred,i.indrelid),'expressions',pg_get_expr(i.indexprs,i.indrelid),'definition',pg_get_indexdef(i.indexrelid)) ORDER BY r.relname)
          FROM pg_index i JOIN pg_class r ON r.oid=i.indexrelid JOIN pg_am am ON am.oid=r.relam WHERE i.indrelid=(SELECT oid FROM target)),
        'policies',(SELECT count(*) FROM pg_policy WHERE polrelid=(SELECT oid FROM target)),
        'triggers',(SELECT count(*) FROM pg_trigger WHERE tgrelid=(SELECT oid FROM target) AND NOT tgisinternal),
        'grants',(SELECT jsonb_agg(jsonb_build_object('role',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,'privilege',x.privilege_type,'grantable',x.is_grantable) ORDER BY x.grantee,x.privilege_type) FROM target t CROSS JOIN LATERAL aclexplode(t.relacl) x),
        'effective_grants',(SELECT jsonb_object_agg(role,privileges) FROM (
          SELECT r.role,coalesce(jsonb_agg(p.privilege ORDER BY p.privilege) FILTER (WHERE has_table_privilege(r.role,(SELECT oid FROM target),p.privilege)),'[]') AS privileges
          FROM unnest(ARRAY['anon','authenticated','service_role']) r(role)
          CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(privilege) GROUP BY r.role) effective),
        'service_bypasses_rls',(SELECT rolbypassrls FROM pg_roles WHERE rolname='service_role')) AS catalog;`,
      { readOnly: true, admin: true },
    ),
  );
}

export function verifyNotificationCatalog(catalog) {
  assert.equal(catalog.exists, true, "notification_log must exist");
  const staffRecipients = catalog.columns.some(
    (column) => column.name === "user_id",
  );
  assert.deepEqual(
    catalog.columns.map((column) => [
      column.name,
      column.type,
      column.not_null,
    ]),
    [
      ["id", "uuid", true],
      ["learner_id", "uuid", false],
      ["instructor_id", "uuid", false],
      ["channel", "text", true],
      ["message_type", "text", true],
      ["related_schedule_id", "bigint", false],
      ["payload", "jsonb", false],
      ["status", "text", true],
      ["provider_ref", "text", false],
      ["error_message", "text", false],
      ["sent_at", "timestamp with time zone", false],
      ["created_at", "timestamp with time zone", true],
      ...(staffRecipients
        ? [
            ["user_id", "uuid", false],
            ["admin_id", "uuid", false],
            ["reallocation_event_id", "uuid", false],
          ]
        : []),
    ],
  );
  const defaults = Object.fromEntries(
    catalog.columns.map((column) => [column.name, column.default]),
  );
  assert.match(defaults.id, /^(?:pg_catalog\.)?gen_random_uuid\(\)$/);
  assert.equal(defaults.channel, "'whatsapp'::text");
  assert.equal(defaults.status, "'pending'::text");
  assert.equal(defaults.created_at, "now()");
  for (const name of Object.keys(defaults))
    if (!["id", "channel", "status", "created_at"].includes(name))
      assert.equal(defaults[name], null, `${name} must not have a default`);

  assert.equal(catalog.constraints.length, staffRecipients ? 11 : 7);
  assert(catalog.constraints.every((constraint) => constraint.validated));
  assert.deepEqual(
    catalog.constraints.find((constraint) => constraint.type === "p").columns,
    ["id"],
  );
  const foreignKeys = catalog.constraints.filter((c) => c.type === "f");
  for (const [column, table, reference] of [
    ["learner_id", "Learner", "id"],
    ["instructor_id", "Instructor", "id_instructor"],
    ["related_schedule_id", "Schedule", "id"],
    ...(staffRecipients
      ? [
          ["user_id", "User", "id"],
          ["admin_id", "Admin", "id"],
          ["reallocation_event_id", "trainer_reallocation_event", "id"],
        ]
      : []),
  ]) {
    const fk = foreignKeys.find((c) => c.columns[0] === column);
    assert(fk, `Missing ${column} FK`);
    assert.deepEqual(fk.columns, [column]);
    assert.equal(fk.referenced_schema, "public");
    assert.equal(fk.referenced_table, table);
    assert.deepEqual(fk.referenced_columns, [reference]);
    assert.equal(fk.on_delete, "a", "Keep the requested NO ACTION semantics");
    assert.equal(fk.on_update, "a");
  }
  for (const [name, definition] of [
    [
      "notification_log_channel_check",
      "CHECK ((channel = ANY (ARRAY['whatsapp'::text, 'in_app'::text])))",
    ],
    [
      "notification_log_status_check",
      "CHECK ((status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text])))",
    ],
    [
      "notification_log_one_recipient",
      staffRecipients
        ? "CHECK ((num_nonnulls(learner_id, instructor_id, user_id, admin_id) = 1))"
        : "CHECK ((((learner_id IS NOT NULL) AND (instructor_id IS NULL)) OR ((learner_id IS NULL) AND (instructor_id IS NOT NULL))))",
    ],
  ])
    assert.equal(
      catalog.constraints.find((c) => c.type === "c" && c.name === name)
        ?.definition,
      definition,
    );

  if (staffRecipients) {
    assert.match(
      catalog.constraints.find(
        (c) => c.name === "notification_log_escalation_recipient",
      )?.definition ?? "",
      /TRAINER_COVERAGE_ESCALATION/,
    );
    assert.match(
      catalog.indexes.find(
        (i) => i.name === "notification_log_escalation_channel_idx",
      )?.definition ?? "",
      /UNIQUE.*reallocation_event_id, channel/,
    );
    for (const [name, column] of [
      ["notification_log_user_idx", "user_id"],
      ["notification_log_admin_idx", "admin_id"],
    ])
      assert.deepEqual(catalog.indexes.find((i) => i.name === name)?.columns, [
        column,
      ]);
  }
  assert.equal(
    catalog.indexes.length,
    staffRecipients ? 8 : 5,
    "No duplicate indexes",
  );
  for (const [name, column] of [
    ["notification_log_learner_idx", "learner_id"],
    ["notification_log_instructor_idx", "instructor_id"],
    ["notification_log_schedule_idx", "related_schedule_id"],
    ["notification_log_status_idx", "status"],
  ]) {
    const index = catalog.indexes.find((i) => i.name === name);
    assert(index, `Missing ${name}`);
    assert.deepEqual(index.columns, [column]);
    assert.equal(index.method, "btree");
    assert.equal(index.predicate, null);
    assert.equal(index.expressions, null);
  }
  assert(catalog.indexes.every((index) => index.valid && index.ready));
  assert.equal(catalog.rls, true);
  assert.equal(catalog.force_rls, false);
  assert.equal(catalog.policies, 0);
  assert.equal(catalog.triggers, 0, "No dispatch/other user triggers");
  assert.equal(catalog.service_bypasses_rls, true);
  assert.deepEqual(catalog.effective_grants, {
    anon: [],
    authenticated: [],
    service_role: ["INSERT", "SELECT", "UPDATE"],
  });
  assert.deepEqual(
    catalog.grants
      .filter((grant) => grant.role !== catalog.owner)
      .map((grant) => [grant.role, grant.privilege, grant.grantable])
      .sort(),
    [
      ["service_role", "INSERT", false],
      ["service_role", "SELECT", false],
      ["service_role", "UPDATE", false],
    ],
  );
  return catalog;
}

export function applyNotificationLogLocal() {
  assertLocalDatabase(LOCAL_DB);
  const body = readFileSync(
    `supabase/migrations/${notificationMigration}`,
    "utf8",
  ).replace(/\r\n/g, "\n");
  assert(!/^\s*(?:BEGIN|COMMIT|ROLLBACK)\s*;/im.test(body));
  const read = (text) =>
    json(sql(LOCAL_DB, text, { readOnly: true, admin: true }));
  const installed = read(`SELECT jsonb_build_object('body',
    (SELECT statements[1] FROM supabase_migrations.schema_migrations WHERE version='${version}'),
    'table',to_regclass('public.notification_log') IS NOT NULL);`);
  if (installed.body) {
    assert.equal(installed.body, body, "Installed migration source differs");
    verifyNotificationCatalog(notificationCatalog());
    console.log("Already installed locally; source and catalog verified.");
    return;
  }
  assert.equal(installed.table, false, "Existing untracked table needs review");
  const backup = `/tmp/inlane-phase21-notification-${Date.now()}.dump`;
  assertLocalDatabase(LOCAL_DB);
  docker([
    "exec",
    LOCAL_DB,
    "sh",
    "-c",
    `umask 077; PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on" pg_dump -U supabase_admin -d postgres --schema-only --schema=public --format=custom --file=${backup} && pg_restore --list ${backup} >/dev/null`,
  ]);
  sql(
    LOCAL_DB,
    `BEGIN; SET LOCAL lock_timeout='10s'; SET LOCAL statement_timeout='120s';
    SELECT pg_advisory_xact_lock(730093001);
    DO $$ DECLARE t record; BEGIN
      IF EXISTS(SELECT 1 FROM cron.job WHERE active) THEN RAISE EXCEPTION 'Active local business cron requires review'; END IF;
      FOR t IN SELECT c.oid::regclass AS rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p') ORDER BY n.nspname,c.relname LOOP
        EXECUTE format('LOCK TABLE %s IN SHARE MODE',t.rel);
      END LOOP;
    END $$;
    CREATE TEMP TABLE notification_preserved ON COMMIT DROP AS SELECT c.oid::regclass AS rel,NULL::text AS digest FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p');
    CREATE TEMP TABLE notification_jobs_before ON COMMIT DROP AS SELECT * FROM cron.job;
    CREATE TEMP TABLE notification_history_before ON COMMIT DROP AS SELECT * FROM supabase_migrations.schema_migrations;
    DO $$ DECLARE t record; h text; BEGIN
      FOR t IN SELECT * FROM notification_preserved LOOP
        EXECUTE format('SELECT md5(coalesce(string_agg(md5(to_jsonb(x)::text),'''' ORDER BY md5(to_jsonb(x)::text)),'''')) FROM %s x',t.rel) INTO h;
        UPDATE notification_preserved SET digest=h WHERE rel=t.rel;
      END LOOP;
    END $$;
    ${body}
    DO $$ DECLARE t record; h text; BEGIN
      FOR t IN SELECT * FROM notification_preserved LOOP
        EXECUTE format('SELECT md5(coalesce(string_agg(md5(to_jsonb(x)::text),'''' ORDER BY md5(to_jsonb(x)::text)),'''')) FROM %s x',t.rel) INTO h;
        IF h IS DISTINCT FROM t.digest THEN RAISE EXCEPTION 'Existing local records changed; rollback'; END IF;
      END LOOP;
      IF EXISTS((SELECT * FROM notification_jobs_before EXCEPT SELECT * FROM cron.job) UNION ALL (SELECT * FROM cron.job EXCEPT SELECT * FROM notification_jobs_before)) THEN RAISE EXCEPTION 'Local cron changed; rollback'; END IF;
      IF EXISTS(SELECT 1 FROM notification_log) THEN RAISE EXCEPTION 'Installation unexpectedly queued a notification'; END IF;
      IF EXISTS((SELECT * FROM notification_history_before EXCEPT SELECT * FROM supabase_migrations.schema_migrations) UNION ALL (SELECT * FROM supabase_migrations.schema_migrations EXCEPT SELECT * FROM notification_history_before)) THEN RAISE EXCEPTION 'Existing migration history changed'; END IF;
    END $$;
    INSERT INTO supabase_migrations.schema_migrations(version,name,statements)
      VALUES('${version}','create_notification_log',ARRAY[${literal(body)}]);
    COMMIT;`,
    { admin: true },
  );
  verifyNotificationCatalog(notificationCatalog());
  console.log(
    "PASS: local notification_log installed and catalog verified; all existing public/auth/storage rows and cron preserved; no notifications queued.",
  );
  console.log("Local pre-install schema backup:", backup);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  assert(
    args.length <= 1 && [undefined, "--apply", "--verify"].includes(args[0]),
  );
  if (args[0] === "--apply") applyNotificationLogLocal();
  else {
    const catalog = verifyNotificationCatalog(notificationCatalog());
    console.log("PASS: verified working LOCAL Postgres catalog", {
      table: "public.notification_log",
      columns: catalog.columns.length,
      constraints: catalog.constraints.length,
      indexes: catalog.indexes.length,
      rls: catalog.rls,
      servicePrivileges: ["SELECT", "INSERT", "UPDATE"],
      browserPolicies: catalog.policies,
    });
  }
}
