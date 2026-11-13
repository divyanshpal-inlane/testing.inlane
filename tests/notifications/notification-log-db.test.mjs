// node --test tests/notifications/notification-log-db.test.mjs
// Real installed LOCAL schema clone, network=none, synthetic fixtures only.
// Never loads .env, a linked project, production data or a messaging provider.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";

import {
  notificationCatalog,
  notificationMigration,
  verifyNotificationCatalog,
} from "../../scripts/notification-log-local.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const learner = "00000000-0000-4000-8000-000000000020";
const instructor = "00000000-0000-4000-8000-000000000040";
const missing = "99999999-9999-4999-8999-999999999999";
let sandbox;
const json = (output) =>
  JSON.parse(output.split(/\r?\n/).find((line) => line.startsWith("{")));
const exec = (statement, role = "service_role") =>
  sql(
    sandbox.db,
    `\\set VERBOSITY verbose
    BEGIN; SET LOCAL ROLE ${role};
    ${statement}
    ROLLBACK;`,
  );
const read = (statement) => json(exec(statement));
const reject = (statement, state) =>
  assert.throws(
    () => exec(statement),
    (error) => error.message.includes(state),
  );
const insert = (columns, values) =>
  `INSERT INTO public.notification_log (${columns},message_type) VALUES (${values},'synthetic_schedule_change')`;

before(async () => {
  sandbox = await installedSandbox();
  const body = readFileSync(
    `supabase/migrations/${notificationMigration}`,
    "utf8",
  );
  // The working local DB may already have this migration. Recreate only the
  // empty clone's table to exercise the real migration from scratch again.
  // Simulate Supabase's broad default grants for the migration owner, including
  // PUBLIC, so passing RLS/ACL tests cannot depend on a pristine role setup.
  sql(
    sandbox.db,
    `BEGIN;
    DROP TABLE IF EXISTS public.notification_log;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC,anon,authenticated,service_role;
    ${body}
    COMMIT;`,
  );
});
after(async () => {
  if (sandbox) await sandbox.cleanup();
});

test("notification_log exists in public as an ordinary table", () => {
  assert.equal(notificationCatalog(sandbox.db).exists, true);
});

test("actual catalog matches every column/type/nullability/default, constraint, index and ACL", () => {
  verifyNotificationCatalog(notificationCatalog(sandbox.db));
});

test("all three FKs reference the real UUID/UUID/bigint primary keys without cascades", () => {
  const foreignKeys = notificationCatalog(sandbox.db).constraints.filter(
    (constraint) => constraint.type === "f",
  );
  assert.equal(foreignKeys.length, 3);
  for (const [column, table, reference] of [
    ["learner_id", "Learner", "id"],
    ["instructor_id", "Instructor", "id_instructor"],
    ["related_schedule_id", "Schedule", "id"],
  ]) {
    const key = foreignKeys.find((fk) => fk.columns[0] === column);
    assert.equal(key.referenced_table, table);
    assert.deepEqual(key.referenced_columns, [reference]);
    assert.equal(key.on_delete, "a");
    assert.equal(key.on_update, "a");
  }
});

test("exactly four requested secondary indexes exist, with no equivalent duplicates", () => {
  const indexes = notificationCatalog(sandbox.db).indexes.filter(
    (index) => !index.primary,
  );
  assert.deepEqual(
    indexes.map((index) => index.name).sort(),
    [
      "notification_log_learner_idx",
      "notification_log_instructor_idx",
      "notification_log_schedule_idx",
      "notification_log_status_idx",
    ].sort(),
  );
  assert.equal(new Set(indexes.map((i) => i.columns.join(","))).size, 4);
});

test("new pending notification generates UUID/time and permits NULL delivery metadata", () => {
  const row = read(`${insert("learner_id", `'${learner}'`)}
    RETURNING to_jsonb(notification_log) AS row;`);
  assert.match(row.id, /^[0-9a-f-]{36}$/);
  assert.equal(row.channel, "whatsapp");
  assert.equal(row.status, "pending");
  assert.equal(row.instructor_id, null);
  assert.equal(row.related_schedule_id, null);
  assert.equal(row.payload, null);
  for (const field of ["sent_at", "provider_ref", "error_message"])
    assert.equal(row[field], null);
  assert(Number.isFinite(Date.parse(row.created_at)));
});

test("learner-only recipient and JSON payload succeed", () => {
  const row = read(
    `${insert(
      "learner_id,payload",
      `'${learner}','{"synthetic":true,"schedule_id":100}'::jsonb`,
    )} RETURNING to_jsonb(notification_log);`,
  );
  assert.equal(row.learner_id, learner);
  assert.equal(row.instructor_id, null);
  assert.deepEqual(row.payload, { synthetic: true, schedule_id: 100 });
});

test("instructor-only recipient succeeds", () => {
  const row = read(`${insert("instructor_id", `'${instructor}'`)}
    RETURNING to_jsonb(notification_log);`);
  assert.equal(row.instructor_id, instructor);
  assert.equal(row.learner_id, null);
});

test("learner plus instructor is rejected by the one-recipient CHECK", () => {
  assert.throws(
    () =>
      exec(
        `${insert("learner_id,instructor_id", `'${learner}','${instructor}'`)};`,
      ),
    /23514:[\s\S]*notification_log_one_recipient/,
  );
});

test("neither recipient is rejected by the one-recipient CHECK", () => {
  assert.throws(
    () => exec(`${insert("learner_id,instructor_id", "NULL,NULL")};`),
    /23514:[\s\S]*notification_log_one_recipient/,
  );
});

for (const channel of ["whatsapp", "in_app"])
  test(`channel ${channel} is accepted`, () => {
    const row =
      read(`${insert("learner_id,channel", `'${learner}','${channel}'`)}
      RETURNING to_jsonb(notification_log);`);
    assert.equal(row.channel, channel);
  });

test("unsupported channel values are rejected", () => {
  for (const channel of ["sms", "email", "WHATSAPP", ""])
    reject(
      `${insert("learner_id,channel", `'${learner}','${channel}'`)};`,
      "23514",
    );
});

for (const status of ["pending", "sent", "failed"])
  test(`status ${status} is accepted`, () => {
    const row = read(`${insert("learner_id,status", `'${learner}','${status}'`)}
      RETURNING to_jsonb(notification_log);`);
    assert.equal(row.status, status);
  });

test("unsupported status values are rejected", () => {
  for (const status of ["delivered", "queued", "SENT", ""])
    reject(
      `${insert("learner_id,status", `'${learner}','${status}'`)};`,
      "23514",
    );
});

test("channel, status and message_type cannot be NULL", () => {
  for (const column of ["channel", "status"])
    reject(`${insert(`learner_id,${column}`, `'${learner}',NULL`)};`, "23502");
  reject(
    `INSERT INTO notification_log(learner_id,message_type) VALUES('${learner}',NULL);`,
    "23502",
  );
});

test("valid related_schedule_id accepts the existing synthetic bigint class", () => {
  const row =
    read(`${insert("learner_id,related_schedule_id", `'${learner}',100`)}
    RETURNING to_jsonb(notification_log);`);
  assert.equal(row.related_schedule_id, 100);
});

test("nonexistent Schedule FK is rejected", () => {
  reject(
    `${insert("learner_id,related_schedule_id", `'${learner}',-999999`)};`,
    "23503",
  );
});

test("nonexistent Learner FK is rejected", () => {
  reject(`${insert("learner_id", `'${missing}'`)};`, "23503");
});

test("nonexistent Instructor FK is rejected", () => {
  reject(`${insert("instructor_id", `'${missing}'`)};`, "23503");
});

test("service_role can transition pending to sent and record provider/time", () => {
  const row = read(`${insert("learner_id", `'${learner}'`)};
    UPDATE notification_log SET status='sent',provider_ref='synthetic-provider-ref',sent_at=now()
    WHERE status='pending' RETURNING to_jsonb(notification_log);`);
  assert.equal(row.status, "sent");
  assert.equal(row.provider_ref, "synthetic-provider-ref");
  assert(Number.isFinite(Date.parse(row.sent_at)));
  assert.equal(row.error_message, null);
});

test("service_role can transition pending to failed and record the error", () => {
  const row = read(`${insert("instructor_id", `'${instructor}'`)};
    UPDATE notification_log SET status='failed',error_message='Synthetic provider failure'
    WHERE status='pending' RETURNING to_jsonb(notification_log);`);
  assert.equal(row.status, "failed");
  assert.equal(row.error_message, "Synthetic provider failure");
  assert.equal(row.provider_ref, null);
  assert.equal(row.sent_at, null);
});

for (const role of ["anon", "authenticated"])
  test(`${role} cannot read, insert, update or delete notification logs`, () => {
    for (const statement of [
      "SELECT * FROM notification_log;",
      `${insert("learner_id", `'${learner}'`)};`,
      "UPDATE notification_log SET status='sent';",
      "DELETE FROM notification_log;",
    ])
      assert.throws(
        () => exec(statement, role),
        (error) => error.message.includes("42501"),
      );
  });

test("service_role has no DELETE/TRUNCATE privileges", () => {
  reject("DELETE FROM notification_log;", "42501");
  reject("TRUNCATE notification_log;", "42501");
});

test("RLS still hides rows if a browser role accidentally gains SELECT", () => {
  const result = json(
    sql(
      sandbox.db,
      `BEGIN;
      ${insert("learner_id", `'${learner}'`)};
      GRANT SELECT ON notification_log TO authenticated;
      SET LOCAL ROLE authenticated;
      SELECT jsonb_build_object('visible',count(*)) FROM notification_log;
      ROLLBACK;`,
    ),
  );
  assert.equal(result.visible, 0);
});
