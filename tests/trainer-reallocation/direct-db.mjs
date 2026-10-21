// Real installed-schema/ACL clone plus synthetic records only. Never writes
// application data: the helper creates isolated, network=none sidecars.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const sandbox = await installedSandbox();
const actor = "00000000-0000-4000-8000-000000000001";
const source = "00000000-0000-4000-8000-000000000040";
const replacement = "00000000-0000-4000-8000-000000000041";
const learner = "00000000-0000-4000-8000-000000000020";
const date = new Date(Date.now() + (2 * 24 + 5.5) * 3600000)
  .toISOString()
  .slice(0, 10);
const token = sandbox.token({
  sub: actor,
  phone: "910000000001",
  role: "authenticated",
});
const request = (rpc, body, bearer = token) =>
  sandbox.request(`/rest/v1/rpc/${rpc}`, {
    method: "POST",
    token: bearer,
    body,
  });
const value = (text) =>
  text.split(/\r?\n/).find((s) => !["BEGIN", "COMMIT", "SET", ""].includes(s));
const query = (text) => value(sql(sandbox.db, text, { readOnly: true }));
const patch = readFileSync(
  "supabase/migrations/20261016130000_direct_trainer_reallocation.sql",
  "utf8",
);
const baseline = readFileSync(
  "supabase/migrations/20261013121000_phase0_scheduling_rpcs.sql",
  "utf8",
);
const oldFunction = (name) => {
  const found = baseline.match(
    new RegExp(`CREATE FUNCTION public\\.${name}\\([\\s\\S]*?END \\$\\$;`),
  );
  assert(found, `Original definition not found: ${name}`);
  return found[0].replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION");
};
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
try {
  // Reproduce the retired contract even when testing an already-upgraded clone.
  sql(
    sandbox.db,
    `${oldFunction("get_ops_replacement_context")}\n${oldFunction("ops_apply_schedule_changes")}
    TRUNCATE "Schedule" CASCADE;
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
      VALUES(100,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${date}','09:00','10:00','booked',false);
    UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';
    INSERT INTO trainer_reallocation_decision(learner_id,instructor_id,state,availability_kind,affected_schedule_ids,requested_by,response_deadline)
      VALUES('${learner}','${source}','PENDING_RESPONSE','temporary',ARRAY[100]::bigint[],'${actor}',now()+interval '48 hours');`,
  );
  const digest = () =>
    query(
      `SELECT md5(string_agg(to_jsonb(t)::text,'' ORDER BY id)) FROM trainer_reallocation_decision t;`,
    );
  const before = digest();
  check("old pending decision reproduces the blocked Operations search", () => {
    const r = request("get_ops_replacement_context", { p_schedule_id: 100 });
    assert.notEqual(r.status, 200);
    assert.match(r.text, /Learner decision does not permit replacement search/);
  });
  sql(sandbox.db, `BEGIN; ${patch} COMMIT;`);
  check("migration preserves every historical learner choice", () =>
    assert.equal(digest(), before),
  );
  for (const state of [
    "PENDING_RESPONSE",
    "SAME_INSTRUCTOR",
    "NEW_INSTRUCTOR",
  ]) {
    sql(
      sandbox.db,
      `UPDATE trainer_reallocation_decision SET state='${state}' WHERE instructor_id='${source}';`,
    );
    check(
      `existing Operations search accepts historical ${state} without collecting a choice`,
      () => {
        const response = request("get_ops_replacement_context", {
          p_schedule_id: 100,
        });
        assert.equal(response.status, 200, response.text);
        assert.equal(JSON.parse(response.text).context.schedule.id, 100);
      },
    );
  }
  check("retired preference RPCs are no longer executable by API roles", () => {
    assert.equal(
      query(
        `SELECT count(*) FROM pg_proc WHERE oid IN (to_regprocedure('public.prepare_trainer_decision(uuid,uuid)'),to_regprocedure('public.respond_trainer_decision(uuid,text)'),to_regprocedure('public.get_my_trainer_decisions()')) AND (has_function_privilege('anon',oid,'EXECUTE') OR has_function_privilege('authenticated',oid,'EXECUTE') OR has_function_privilege('service_role',oid,'EXECUTE'));`,
      ),
      "0",
    );
  });
  const changes = {
    p_changes: [
      {
        id: 100,
        instructor_id: replacement,
        date,
        start_time: "09:00:00",
        end_time: "10:00:00",
        expected: {
          instructor_id: source,
          date,
          start_time: "09:00:00",
          end_time: "10:00:00",
          status: "booked",
        },
      },
    ],
    p_reason_code: "trainer_unavailable",
    p_responsible_party: "operations",
  };
  sql(
    sandbox.db,
    `UPDATE trainer_reallocation_decision SET state='PENDING_RESPONSE'; UPDATE enrollment SET payment_status='unpaid';`,
  );
  check("removing consent does not bypass the existing payment gate", () => {
    const denied = request("ops_apply_schedule_changes", changes);
    assert.notEqual(denied.status, 200);
    assert.doesNotMatch(denied.text, /Learner decision/);
    assert.equal(
      query(
        `SELECT instructor_id='${source}'::uuid FROM "Schedule" WHERE id=100;`,
      ),
      "t",
    );
  });
  sql(sandbox.db, "UPDATE enrollment SET payment_status='half_paid';");
  check("manager permission and mandatory reason remain enforced", () => {
    assert.notEqual(
      request("ops_apply_schedule_changes", changes, sandbox.anon).status,
      200,
    );
    assert.notEqual(
      request("ops_apply_schedule_changes", {
        ...changes,
        p_reason_code: "invalid-reason",
      }).status,
      200,
    );
  });
  check(
    "existing Operations assignment works despite an archived pending decision",
    () => {
      const response = request("ops_apply_schedule_changes", changes);
      assert.equal(response.status, 200, response.text);
      assert.equal(
        query(
          `SELECT instructor_id='${replacement}'::uuid FROM "Schedule" WHERE id=100;`,
        ),
        "t",
      );
    },
  );
  check(
    "migration is idempotent and keeps Operations functions protected",
    () => {
      sql(sandbox.db, `BEGIN; ${patch} COMMIT;`);
      assert.equal(
        query(
          `SELECT has_function_privilege('anon','public.ops_apply_schedule_changes(jsonb,text,text,text,boolean)','EXECUTE');`,
        ),
        "f",
      );
    },
  );
  console.log(
    `${checks} installed-schema direct-reallocation checks passed; all synthetic records are discarded with the sandbox.`,
  );
} finally {
  await sandbox.cleanup();
}
