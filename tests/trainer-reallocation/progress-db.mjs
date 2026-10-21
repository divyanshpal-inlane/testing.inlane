// Actual Phase 0 commit/overlap/audit -> read projection -> UI status classifier.
// Schema-only clone and synthetic rows, no published ports or production calls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const { affectedLearners, buildCoverageProgress, coverageQueueRows } =
  await import(
    `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
  );
const sandbox = await installedSandbox();
// See detection-db.mjs: schema-only clone lacks the trainer_coverage
// app_settings row that 20261021140000_phase1_stuck_and_sla.sql seeds;
// get_trainer_reallocation_progress -> get_trainer_coverage ->
// trainer_coverage_signals now requires it unconditionally.
sql(
  sandbox.db,
  `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
);
const actor = "00000000-0000-4000-8000-000000000001",
  source = "00000000-0000-4000-8000-000000000040",
  replacement = "00000000-0000-4000-8000-000000000041",
  learner = "00000000-0000-4000-8000-000000000020";
const day = (n) =>
  new Date(Date.now() + (n * 24 + 5.5) * 3600000).toISOString().slice(0, 10);
const token = sandbox.token({
  sub: actor,
  phone: "910000000001",
  role: "authenticated",
});
const service = sandbox.token({ role: "service_role" });
const request = (rpc, body, bearer = token) =>
  sandbox.request(`/rest/v1/rpc/${rpc}`, {
    method: "POST",
    body,
    token: bearer,
  });
const read = (text) =>
  sql(sandbox.db, text, { readOnly: true })
    .split(/\r?\n/)
    .find((s) => !["BEGIN", "COMMIT", "SET", ""].includes(s));
const progress = () => {
  const r = request(
    "get_trainer_reallocation_progress",
    { p_instructor_id: source },
    service,
  );
  assert.equal(r.status, 200, r.text);
  const payload = JSON.parse(r.text);
  return buildCoverageProgress(affectedLearners(payload.coverage), payload);
};
const change = (id, date) => ({
  p_changes: [
    {
      id,
      instructor_id: replacement,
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
  p_responsible_party: "instructor",
});
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
try {
  sql(
    sandbox.db,
    `BEGIN;
      DROP FUNCTION IF EXISTS public.get_trainer_reallocation_progress(uuid);
      DROP INDEX IF EXISTS public.phase0_reassignment_source_idx;
      ${readFileSync("supabase/migrations/20261016140000_trainer_reallocation_progress.sql", "utf8")}
      COMMIT;`,
  );
  sql(
    sandbox.db,
    `TRUNCATE "Schedule",schedule_change_event CASCADE;
    UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
      (100,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${day(2)}','09:00','10:00','booked',false),
      (101,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000012','00000000-0000-4000-8000-000000000030','${day(3)}','09:00','10:00','booked',false);
    INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng) VALUES('00000000-0000-4000-8000-000000000021','Other synthetic learner','910000000005',true,12.97,77.59);
    INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type) VALUES('00000000-0000-4000-8000-000000000031','00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000010','active','full_paid','four_wheeler');
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
      (200,'00000000-0000-4000-8000-000000000021','${replacement}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000031','${day(2)}','09:00','10:00','booked',false);`,
  );
  check(
    "genuine affected learner starts Pending without decision records",
    () => {
      const rows = progress().learners;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].coverageStatus, "pending");
      assert.equal(rows[0].schedules.length, 2);
    },
  );
  check(
    "double-booking rejection cannot create a completed reallocation",
    () => {
      const denied = request("ops_apply_schedule_changes", change(100, day(2)));
      assert.notEqual(denied.status, 200);
      assert.equal(
        read(
          "SELECT count(*) FROM schedule_change_event WHERE event_kind IN ('reassignment','reassignment_reschedule');",
        ),
        "0",
      );
      assert.equal(progress().learners[0].coverageStatus, "pending");
    },
  );
  sql(sandbox.db, 'DELETE FROM "Schedule" WHERE id=200;');
  const first = request("ops_apply_schedule_changes", change(100, day(2)));
  assert.equal(first.status, 200, first.text);
  check(
    "real Phase 0 commit + one class leaves partial coverage Pending",
    () => {
      const projection = progress();
      const row = projection.learners[0];
      assert.equal(row.coverageStatus, "pending");
      assert.ok(
        coverageQueueRows([projection]).every(
          (item) => item.item.coverageStatus !== "reallocated",
        ),
      );
      assert.deepEqual(
        row.schedules.map((s) => s.id),
        [101],
      );
      assert.equal(row.reallocatedClasses.length, 1);
    },
  );
  const second = request("ops_apply_schedule_changes", change(101, day(3)));
  assert.equal(second.status, 200, second.text);
  check(
    "all affected classes committed and scheduled move the learner to Reallocated",
    () => {
      const projection = progress();
      const row = projection.learners[0];
      assert.equal(row.coverageStatus, "reallocated");
      assert.equal(row.schedules.length, 2);
      assert.ok(row.schedules.every((s) => s.instructor_id === replacement));
      assert.ok(
        row.reallocatedClasses.every(
          (e) =>
            e.audit_id &&
            e.new_instructor_name.trim() &&
            !e.awaiting_acceptance,
        ),
      );
      const completed = coverageQueueRows([projection]).filter(
        (item) => item.item.coverageStatus === "reallocated",
      );
      assert.equal(completed.length, 1);
      assert.deepEqual(
        completed[0].item.schedules.map((s) => s.id),
        [100, 101],
      );
    },
  );
  check(
    "only the manager-checked service endpoint can read the projection",
    () => {
      assert.notEqual(
        request(
          "get_trainer_reallocation_progress",
          { p_instructor_id: source },
          sandbox.anon,
        ).status,
        200,
      );
      assert.notEqual(
        request(
          "get_trainer_reallocation_progress",
          { p_instructor_id: source },
          token,
        ).status,
        200,
      );
    },
  );
  sql(
    sandbox.db,
    `INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,replacement_instructor_id,schedule_id,status,reason)
    VALUES('00000000-0000-4000-8000-000000000030','${learner}','${source}','${replacement}',100,'awaiting_acceptance','Synthetic existing instructor acceptance');`,
  );
  check(
    "existing unfinished instructor acceptance does not falsely count as Reallocated",
    () => {
      const row = progress().learners[0];
      assert.equal(row.coverageStatus, "pending");
      assert.deepEqual(row.unconfirmedScheduleIds, [100]);
    },
  );
  sql(
    sandbox.db,
    "DELETE FROM trainer_reallocation; UPDATE enrollment SET payment_status='unpaid' WHERE id='00000000-0000-4000-8000-000000000030';",
  );
  check(
    "current enrollment/payment eligibility still controls the cohort",
    () => assert.equal(progress().learners.length, 0),
  );
  sql(
    sandbox.db,
    "UPDATE enrollment SET payment_status='half_paid' WHERE id='00000000-0000-4000-8000-000000000030';",
  );
  const snapshot = read(
    "SELECT md5(string_agg(to_jsonb(s)::text,'' ORDER BY id)) FROM \"Schedule\" s;",
  );
  progress();
  progress();
  check(
    "polling progress is read-only and never creates bookings or assignments",
    () => {
      assert.equal(
        read(
          "SELECT md5(string_agg(to_jsonb(s)::text,'' ORDER BY id)) FROM \"Schedule\" s;",
        ),
        snapshot,
      );
      assert.equal(
        read(
          "SELECT count(*) FROM schedule_change_event WHERE event_kind IN ('reassignment','reassignment_reschedule');",
        ),
        "2",
      );
    },
  );
  console.log(`${checks} installed Phase 0 progress checks passed.`);
} finally {
  await sandbox.cleanup();
}
