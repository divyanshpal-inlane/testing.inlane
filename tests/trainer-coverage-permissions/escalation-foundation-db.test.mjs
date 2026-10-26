// node --test tests/trainer-coverage-permissions/escalation-foundation-db.test.mjs
// Installed LOCAL schema, synthetic profiles only, network=none/no host ports.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";

import { sql } from "../../scripts/phase0-local.mjs";
import {
  configureEscalationOwners,
  escalationMigration,
  inspectEscalationOwners,
  validateEscalationOwners,
  verifyEscalationCatalog,
} from "../../scripts/trainer-coverage-escalation-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

// Exact confirmed IDs are fixtures/verification inputs, not business logic.
const sourabh = "bc68e3b5-85d6-4f4b-a204-f22913785685";
const austin = "bdd95e76-db55-48c1-8c42-bbfde87ddd8c";
const abhishek = "201330a0-09c8-422e-8453-0c31502199b5";
const otherAdmin = "00000000-0000-4000-8000-000000000090";
const missing = "99999999-9999-4999-8999-999999999999";
const caseId = "00000000-0000-4000-8000-000000000070";
const owners = [
  { level: 1, user_id: sourabh },
  { level: 2, user_id: austin },
  { level: 3, admin_id: abhishek },
];
let sandbox, oldCase, oldEvent, initialOwnerCount, accountBefore;
const json = (text) =>
  JSON.parse(
    text
      .split(/\r?\n/)
      .find((line) => line.startsWith("{") || line.startsWith("[")),
  );
const read = (text) =>
  json(sql(sandbox.db, text, { readOnly: true, admin: true }));
const exec = (text, role = "service_role") =>
  sql(
    sandbox.db,
    `\\set VERBOSITY verbose
 BEGIN; SET LOCAL ROLE ${role}; ${text} ROLLBACK;`,
  );
const query = (text, role) => json(exec(text, role));
const reject = (text, state = "23514", role) =>
  assert.throws(
    () => exec(text, role),
    (error) => error.message.includes(state),
  );
const caseUpdate = (level, time = "clock_timestamp()") =>
  `UPDATE trainer_reallocation SET escalation_level=${level},escalated_to_level_at=${time} WHERE id='${caseId}';`;
const accountState = () =>
  read(
    `SELECT jsonb_build_object('admin',(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM "Admin" a),'user',(SELECT jsonb_agg(to_jsonb(u) ORDER BY id) FROM "User" u),'auth',(SELECT count(*) FROM auth.users),'permissions',(SELECT count(*) FROM admin_permissions)+(SELECT count(*) FROM user_permissions));`,
  );

before(async () => {
  sandbox = await installedSandbox();
  sql(
    sandbox.db,
    `
    DROP TRIGGER IF EXISTS validate_trainer_escalation_entry ON trainer_reallocation;
    ALTER TABLE trainer_reallocation DROP COLUMN IF EXISTS escalation_level,DROP COLUMN IF EXISTS escalated_to_level_at;
    DROP TABLE IF EXISTS trainer_coverage_escalation_owners;
    -- Later notification recipient FKs legitimately reuse this candidate key.
    -- Exercise key creation only when no other installed feature depends on it.
    DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint f JOIN pg_constraint u ON f.conindid=u.conindid
      WHERE f.contype='f' AND u.conrelid='public."Admin"'::regclass AND u.conname='admin_escalation_id_unique') THEN
      ALTER TABLE "Admin" DROP CONSTRAINT IF EXISTS admin_escalation_id_unique;
    END IF; END $$;
    DROP FUNCTION IF EXISTS validate_trainer_escalation_entry();
    INSERT INTO "Admin"(id,phone,name,is_admin,is_super_admin) VALUES
      ('${abhishek}','919999991003','Abhishek',true,false),
      ('${otherAdmin}','919999991004','Abhishek',true,false);
    INSERT INTO "User"(id,phone,name,admin_id,created_by_admin_id) VALUES
      ('${sourabh}','919999991001','Sourabh','${abhishek}','${abhishek}'),
      ('${austin}','919999991002','Austin','${abhishek}','${abhishek}');
    SET session_replication_role=replica;
    INSERT INTO auth.users(id,phone,role) VALUES
      ('00000000-0000-4000-8000-000000000081','919999991001','authenticated'),
      ('00000000-0000-4000-8000-000000000082','919999991002','authenticated'),
      ('00000000-0000-4000-8000-000000000083','919999991003','authenticated');
    SET session_replication_role=origin;
    INSERT INTO trainer_reallocation(id,enrollment_id,learner_id,previous_instructor_id,schedule_id,status,reason,created_at,updated_at)
      VALUES('${caseId}','00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040',100,'no_replacement','Synthetic historical case',now()-interval '5 days',now()-interval '4 days');
    INSERT INTO trainer_reallocation_event(reallocation_id,learner_id,previous_instructor_id,status,reason,notifications,notification_claimed_at)
      VALUES('${caseId}','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','no_replacement','Synthetic historical evidence','{"learner":"sent","instructor":"failed"}',now()-interval '4 days');`,
  );
  oldCase = read("SELECT to_jsonb(r) FROM trainer_reallocation r;");
  oldEvent = read("SELECT to_jsonb(e) FROM trainer_reallocation_event e;");
  accountBefore = accountState();
  const body = readFileSync(
    `supabase/migrations/${escalationMigration}`,
    "utf8",
  );
  sql(
    sandbox.db,
    `BEGIN; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC,anon,authenticated,service_role; ${body} COMMIT;`,
  );
  initialOwnerCount = verifyEscalationCatalog(sandbox.db).owners.length;
  configureEscalationOwners(owners, sandbox.db);
});
after(async () => {
  if (sandbox) await sandbox.cleanup();
});

test("catalog: nullable smallint/time, one queue index and service-only routing references", () => {
  const catalog = verifyEscalationCatalog(sandbox.db);
  assert.equal(catalog.owners.length, 3);
  assert.equal(
    initialOwnerCount,
    0,
    "portable migration must not seed real accounts",
  );
});
test("original case values/status/age and audit/notification claim evidence remain intact", () => {
  assert.deepEqual(
    read(
      "SELECT to_jsonb(r)-ARRAY['escalation_level','escalated_to_level_at'] FROM trainer_reallocation r;",
    ),
    oldCase,
  );
  assert.deepEqual(
    read("SELECT to_jsonb(e) FROM trainer_reallocation_event e;"),
    oldEvent,
  );
});
test("existing cases stay in General Queue without invented transition timestamps", () => {
  assert.deepEqual(
    read(
      "SELECT jsonb_build_array(escalation_level,escalated_to_level_at) FROM trainer_reallocation;",
    ),
    [null, null],
  );
});
test("Admin, User, auth and all existing permission assignments are unchanged", () => {
  assert.deepEqual(accountState(), accountBefore);
  assert.equal(
    read(
      "SELECT jsonb_build_object('n',count(*)) FROM information_schema.columns WHERE table_schema='public' AND table_name='Admin' AND column_name='escalation_role';",
    ).n,
    0,
  );
});
test("Admin keeps its phone PK and gains only UUID uniqueness needed by the owner FK", () => {
  assert.equal(
    read(
      "SELECT jsonb_build_object('pk',pg_get_constraintdef(oid)) FROM pg_constraint WHERE conrelid='public.\"Admin\"'::regclass AND contype='p';",
    ).pk,
    "PRIMARY KEY (phone)",
  );
  reject(
    `INSERT INTO "Admin"(id,phone,name,is_admin) VALUES('${abhishek}','919999991099','Unrelated duplicate',true);`,
    "23505",
    "supabase_admin",
  );
});
test("new cases default to General Queue without requiring a fabricated reason/transition", () => {
  const row = query(
    `UPDATE trainer_reallocation SET status='resolved'; INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,schedule_id,status,reason) VALUES('00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040',100,'no_replacement','Synthetic new case') RETURNING jsonb_build_array(escalation_level,escalated_to_level_at);`,
  );
  assert.deepEqual(row, [null, null]);
});
test("exact Abhishek Admin ID wins over a same-name Admin", () => {
  const record = verifyEscalationCatalog(sandbox.db).owners.find(
    (o) => o.escalation_level === 3,
  );
  assert.equal(record.admin_id, abhishek);
  assert.notEqual(record.admin_id, otherAdmin);
});
test("Austin is traced as a User, never inferred to be his creator Admin", () => {
  const record = inspectEscalationOwners(owners, sandbox.db).find(
    (o) => o.level === 2,
  );
  assert.equal(record.kind, "user");
  assert.equal(record.id, austin);
  assert.equal(record.creator_admin_id, abhishek);
  assert.equal(record.matching_admin_accounts, 0);
  assert.equal(record.matching_auth_accounts, 1);
  const assigned = verifyEscalationCatalog(sandbox.db).owners.find(
    (o) => o.escalation_level === 2,
  );
  assert.equal(assigned.user_id, austin);
  assert.equal(assigned.admin_id, null);
});
test("Sourabh remains a User with no new Admin/account or support_lead role value", () => {
  const record = inspectEscalationOwners(owners, sandbox.db).find(
    (o) => o.level === 1,
  );
  assert.equal(record.kind, "user");
  assert.equal(record.id, sourabh);
  assert.equal(record.matching_admin_accounts, 0);
  assert.deepEqual(accountState(), accountBefore);
});
test("configuration is idempotent and preserves original owner timestamps", () => {
  const before = verifyEscalationCatalog(sandbox.db).owners;
  configureEscalationOwners(owners, sandbox.db);
  assert.deepEqual(verifyEscalationCatalog(sandbox.db).owners, before);
});
test("configuration rejects missing/wrong-table profiles without provisioning", () => {
  for (const bad of [missing, abhishek]) {
    assert.throws(() =>
      configureEscalationOwners(
        [{ level: 1, user_id: bad }, ...owners.slice(1)],
        sandbox.db,
      ),
    );
  }
  assert.deepEqual(accountState(), accountBefore);
});
test("configuration refuses to silently replace an existing owner", () => {
  assert.throws(
    () =>
      configureEscalationOwners(
        [{ level: 1, user_id: austin }, ...owners.slice(1)],
        sandbox.db,
      ),
    /Existing owner differs/,
  );
  assert.equal(verifyEscalationCatalog(sandbox.db).owners[0].user_id, sourabh);
});
test("configuration input rejects names, creator IDs, both identities and invalid levels", () => {
  for (const bad of [
    [],
    [...owners, owners[0]],
    [{ level: 0, user_id: sourabh }, ...owners.slice(1)],
    [{ level: 1, name: "Sourabh" }, ...owners.slice(1)],
    [{ level: 1, user_id: sourabh, admin_id: abhishek }, ...owners.slice(1)],
    [{ level: 1, user_id: "not-a-uuid" }, ...owners.slice(1)],
  ])
    assert.throws(() => validateEscalationOwners(bad));
});
for (const level of [1, 2, 3])
  test(`level ${level} accepts an explicit valid entry timestamp`, () => {
    const row = query(
      `${caseUpdate(level)} SELECT jsonb_build_object('level',escalation_level,'at',escalated_to_level_at) FROM trainer_reallocation;`,
    );
    assert.equal(row.level, level);
    assert(Number.isFinite(Date.parse(row.at)));
  });
for (const level of [-1, 0, 4, 100])
  test(`invalid level ${level} is rejected`, () => reject(caseUpdate(level)));
test("NULL level plus NULL timestamp remains valid", () => {
  query(
    `${caseUpdate("NULL", "NULL")} SELECT jsonb_build_object('n',count(*)) FROM trainer_reallocation;`,
  );
});
test("level without timestamp and timestamp without level are rejected", () => {
  reject(caseUpdate(1, "NULL"));
  reject(caseUpdate("NULL"));
});
test("entry time cannot predate case creation or be infinite", () => {
  reject(caseUpdate(1, "created_at-interval '1 second'"));
  for (const time of ["'infinity'::timestamptz", "'-infinity'::timestamptz"])
    reject(caseUpdate(1, time));
});
test("a level entry timestamp cannot be in the future", () => {
  reject(caseUpdate(1, "clock_timestamp()+interval '1 day'"));
});
test("a level change cannot retain or move backwards its entry timestamp", () => {
  const first = caseUpdate(1, "created_at+interval '1 hour'");
  reject(`${first} UPDATE trainer_reallocation SET escalation_level=2;`);
  reject(`${first} ${caseUpdate(2, "created_at+interval '30 minutes'")}`);
});
test("an explicit later level/time update works atomically", () => {
  const row =
    query(`${caseUpdate(1, "created_at+interval '1 hour'")} ${caseUpdate(2, "created_at+interval '37 hours'")}
    SELECT jsonb_build_object('level',escalation_level,'hours',extract(epoch FROM(escalated_to_level_at-created_at))/3600) FROM trainer_reallocation;`);
  assert.deepEqual(row, { hours: 37, level: 2 });
});
test("same-level polling cannot reset the entry time", () =>
  reject(
    `${caseUpdate(1)} UPDATE trainer_reallocation SET escalated_to_level_at=clock_timestamp();`,
  ));
test("unrelated status/updated_at changes preserve escalation metadata", () => {
  for (const status of [
    "pending",
    "awaiting_acceptance",
    "reallocated",
    "no_replacement",
    "rejected",
    "expired",
    "resolved",
  ]) {
    const row =
      query(`${caseUpdate(1, "created_at+interval '1 hour'")} UPDATE trainer_reallocation SET status='${status}',updated_at=now();
      SELECT jsonb_build_object('level',escalation_level,'hours',extract(epoch FROM(escalated_to_level_at-created_at))/3600) FROM trainer_reallocation;`);
    assert.deepEqual(row, { hours: 1, level: 1 });
  }
});
test("returning explicitly to General Queue requires clearing the timestamp", () => {
  reject(
    `${caseUpdate(1)} UPDATE trainer_reallocation SET escalation_level=NULL;`,
  );
  const row = query(
    `${caseUpdate(1)} ${caseUpdate("NULL", "NULL")} SELECT jsonb_build_array(escalation_level,escalated_to_level_at) FROM trainer_reallocation;`,
  );
  assert.deepEqual(row, [null, null]);
});
test("unknown User/Admin owner references are rejected", () => {
  reject(
    `UPDATE trainer_coverage_escalation_owners SET user_id='${missing}' WHERE escalation_level=1;`,
    "23503",
  );
  reject(
    `UPDATE trainer_coverage_escalation_owners SET admin_id='${missing}' WHERE escalation_level=3;`,
    "23503",
  );
});
test("owner mapping requires exactly one typed identity", () => {
  reject(
    "UPDATE trainer_coverage_escalation_owners SET user_id=NULL WHERE escalation_level=1;",
  );
  reject(
    `UPDATE trainer_coverage_escalation_owners SET admin_id='${abhishek}' WHERE escalation_level=1;`,
  );
});
test("invalid owner levels are rejected", () => {
  reject(
    `INSERT INTO trainer_coverage_escalation_owners(escalation_level,user_id) VALUES(4,'${austin}');`,
  );
});
test("only one configured owner per level can be stored", () =>
  reject(
    `INSERT INTO trainer_coverage_escalation_owners(escalation_level,user_id) VALUES(1,'${austin}');`,
    "23505",
  ));
test("configured profile deletion cannot cascade away routing/history", () => {
  reject(`DELETE FROM "User" WHERE id='${austin}';`, "23503", "postgres");
  reject(`DELETE FROM "Admin" WHERE id='${abhishek}';`, "23503", "postgres");
});
test("case requires a configured owner; referenced level cannot be removed", () => {
  reject(
    `${caseUpdate(1)} DELETE FROM trainer_coverage_escalation_owners WHERE escalation_level=1;`,
    "23503",
    "supabase_admin",
  );
  reject(
    `DELETE FROM trainer_coverage_escalation_owners WHERE escalation_level=1; ${caseUpdate(1)}`,
    "23503",
    "supabase_admin",
  );
});
for (const role of ["anon", "authenticated"])
  test(`${role} cannot read/write routing ownership or mutate protected cases`, () => {
    for (const statement of [
      "SELECT * FROM trainer_coverage_escalation_owners;",
      `UPDATE trainer_coverage_escalation_owners SET user_id='${austin}' WHERE escalation_level=1;`,
      "DELETE FROM trainer_coverage_escalation_owners;",
      `INSERT INTO trainer_coverage_escalation_owners(escalation_level,user_id) VALUES(1,'${sourabh}');`,
      caseUpdate(1),
    ])
      reject(statement, "42501", role);
  });
test("service role has no DELETE/TRUNCATE escape hatch for routing configuration", () => {
  reject("DELETE FROM trainer_coverage_escalation_owners;", "42501");
  reject("TRUNCATE trainer_coverage_escalation_owners;", "42501");
});
test("even with browser grants introduced later, RLS still hides owner rows", () => {
  const row = query(
    `GRANT SELECT ON trainer_coverage_escalation_owners TO authenticated; SET LOCAL ROLE authenticated; SELECT jsonb_build_object('n',count(*)) FROM trainer_coverage_escalation_owners;`,
    "supabase_admin",
  );
  assert.equal(row.n, 0);
});
test("authenticated PostgREST cannot expose the routing registry", () => {
  const response = sandbox.request(
    "/rest/v1/trainer_coverage_escalation_owners?select=*",
    {
      token: sandbox.token({
        role: "authenticated",
        sub: "00000000-0000-4000-8000-000000000001",
        phone: "910000000001",
      }),
    },
  );
  assert([401, 403, 404].includes(response.status));
  assert(!response.text.includes(abhishek));
});
test("foundation creates no jobs, notifications or second case store", () => {
  const row = read(
    "SELECT jsonb_build_object('cron',(SELECT count(*) FROM cron.job),'logs',(SELECT count(*) FROM notification_log),'cases',(SELECT count(*) FROM trainer_reallocation),'events',(SELECT count(*) FROM trainer_reallocation_event),'parallel',to_regclass('public.reallocation_escalations') IS NOT NULL);",
  );
  assert.deepEqual(row, {
    cron: 0,
    logs: 0,
    cases: 1,
    events: 1,
    parallel: false,
  });
});
test("owner configuration also preserves already-entered case level/time exactly", () => {
  sql(sandbox.db, caseUpdate(1));
  try {
    const prior = read("SELECT to_jsonb(r) FROM trainer_reallocation r;");
    configureEscalationOwners(owners, sandbox.db);
    assert.deepEqual(
      read("SELECT to_jsonb(r) FROM trainer_reallocation r;"),
      prior,
    );
  } finally {
    sql(sandbox.db, caseUpdate("NULL", "NULL"));
  }
});
test("portable migration/helper contain none of the deployment-specific person IDs", () => {
  for (const file of [
    `supabase/migrations/${escalationMigration}`,
    "scripts/trainer-coverage-escalation-local.mjs",
  ]) {
    const source = readFileSync(file, "utf8");
    for (const id of [abhishek, austin, sourabh]) assert(!source.includes(id));
  }
});
