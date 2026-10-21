// Schema-only, network-isolated clone; all status/class changes are synthetic.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const rules = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const sandbox = await installedSandbox();
const actor = "00000000-0000-4000-8000-000000000001";
const learner = "00000000-0000-4000-8000-000000000020";
const other = "00000000-0000-4000-8000-000000000021";
const source = "00000000-0000-4000-8000-000000000040";
const replacement = "00000000-0000-4000-8000-000000000041";
const unavailable = "00000000-0000-4000-8000-000000000042";
const course = "00000000-0000-4000-8000-000000000010";
const enrollment = "00000000-0000-4000-8000-000000000030";
const lesson = "00000000-0000-4000-8000-000000000011";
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
const read = (query) =>
  JSON.parse(
    sql(sandbox.db, query, { readOnly: true })
      .split(/\r?\n/)
      .find((line) => /^[\[{]/.test(line)),
  );
const progress = () => {
  const r = request(
    "get_trainer_reallocation_progress",
    { p_instructor_id: source },
    service,
  );
  assert.equal(r.status, 200, r.text);
  const data = JSON.parse(r.text);
  return {
    data,
    view: {
      ...rules.buildCoverageProgress(
        rules.affectedLearners(data.coverage),
        data,
      ),
      cases: data.coverage.cases,
    },
  };
};
const counts = () => {
  const { view } = progress();
  const rows = rules.coverageQueueRows([view]);
  return ["affected", "pending", "reallocated", "stuck", "no_replacement"].map(
    (view) =>
      new Set(
        rows
          .filter((row) => rules.inCoverageView(row, view))
          .map((row) => row.item.learner.id),
      ).size,
  );
};
const context = (id) => {
  const r = request("get_ops_replacement_context", { p_schedule_id: id });
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text).context;
};
const move = (id, instructorId, start, end, reason = "ops_reschedule") => {
  const expected = read(
    `SELECT jsonb_build_object('instructor_id',instructor_id,'date',date,'start_time',start_time,'end_time',end_time,'status',status) FROM "Schedule" WHERE id=${id};`,
  );
  const r = request("ops_apply_schedule_changes", {
    p_changes: [
      {
        id,
        instructor_id: instructorId,
        start_time: start,
        end_time: end,
        expected,
      },
    ],
    p_reason_code: reason,
    p_responsible_party: "operations",
  });
  assert.equal(r.status, 200, r.text);
};
const historyHashes = () =>
  read(`SELECT jsonb_build_object(
  'classes',(SELECT md5(string_agg(to_jsonb(s)::text,'' ORDER BY id)) FROM "Schedule" s),
  'cases',(SELECT md5(string_agg(to_jsonb(r)::text,'' ORDER BY id)) FROM trainer_reallocation r),
  'case_events',(SELECT md5(string_agg(to_jsonb(e)::text,'' ORDER BY id)) FROM trainer_reallocation_event e),
  'audit',(SELECT md5(string_agg(to_jsonb(e)::text,'' ORDER BY id)) FROM schedule_change_event e));`);
let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log(`PASS ${name}`);
}
try {
  const installed = read(
    "SELECT jsonb_build_object('ready',to_regprocedure('public.trainer_coverage_reactivated_at(uuid)') IS NOT NULL);",
  );
  if (!installed.ready)
    sql(
      sandbox.db,
      `BEGIN; ${readFileSync("supabase/migrations/20261021120000_reconcile_reactivated_trainer_coverage.sql", "utf8")} COMMIT;`,
    );
  // See stuck-sla-db.mjs: schema-only clone lacks the trainer_coverage
  // app_settings row that 20261021140000_phase1_stuck_and_sla.sql seeds;
  // get_trainer_reallocation_progress -> get_trainer_coverage ->
  // trainer_coverage_signals now requires it unconditionally.
  sql(
    sandbox.db,
    `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  );
  sql(
    sandbox.db,
    `TRUNCATE "Schedule",schedule_change_event,schedule_no_show,trainer_reallocation CASCADE;
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
    (100,'${learner}','${source}','${course}','${lesson}','${enrollment}','${day(2)}','09:00','10:00','booked',false),
    (101,'${learner}','${source}','${course}','00000000-0000-4000-8000-000000000012','${enrollment}','${day(3)}','09:00','10:00','booked',false);
    INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,schedule_id,status,reason,escalation_reason)
    VALUES('${enrollment}','${learner}','${source}',100,'no_replacement','Synthetic escalation','no_replacement:no_available_slot');`,
  );
  // An active instructor can still develop genuinely new incidents. Reactivation
  // clears only the old window, not this established detection functionality.
  for (const [start, end] of [
    ["09:30", "10:30"],
    ["10:00", "11:00"],
    ["10:30", "11:30"],
  ])
    move(100, source, start, end);
  check(
    "three actual committed reschedules affect the active pair before reactivation",
    () => {
      assert.equal(
        progress().data.coverage.detection_signals[0].reschedule_count,
        3,
      );
      assert.equal(progress().view.learners.length, 1);
    },
  );
  for (const status of ["on_break", "inactive", "suspended", "offboarded"]) {
    sql(
      sandbox.db,
      `UPDATE "Instructor" SET status='${status}',enabled=${status === "on_break"} WHERE id_instructor='${source}';`,
    );
    check(`${status} admits the pending class and its saved escalation`, () => {
      assert.equal(progress().view.learners[0].coverageStatus, "pending");
      assert.equal(counts()[4], 1);
    });
    const unchanged = historyHashes();
    sql(
      sandbox.db,
      `UPDATE "Instructor" SET status='active',enabled=true WHERE id_instructor='${source}';`,
    );
    check(
      `${status} -> active removes unfinished classes from all five counts without rewriting them`,
      () => {
        assert.deepEqual(counts(), [0, 0, 0, 0, 0]);
        assert.deepEqual(progress().data.coverage.detection_signals, []);
        assert.deepEqual(historyHashes(), unchanged);
        assert.equal(rules.findReplacements(context(100)).candidates.length, 0);
      },
    );
    check(`${status} -> active records exactly one atomic status audit`, () => {
      const rows = read(
        `SELECT jsonb_agg(row_to_json(l)) FROM instructor_status_log l WHERE instructor_id='${source}' AND old_status='${status}' AND new_status='active';`,
      );
      assert.equal(rows.length, 1);
    });
  }
  for (const [index, [start, end]] of [
    ["11:00", "12:00"],
    ["11:30", "12:30"],
    ["12:00", "13:00"],
  ].entries()) {
    move(100, source, start, end);
    check(
      `${index + 1} new reschedules after reactivation do not accumulate old incidents`,
      () => assert.equal(progress().view.learners.length, index === 2 ? 1 : 0),
    );
  }
  sql(
    sandbox.db,
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
    (200,'${learner}','${source}','${course}','${lesson}','${enrollment}','${day(-2)}','09:00','10:00','booked',false);
    INSERT INTO schedule_no_show(schedule_id,no_show_party,reported_by) VALUES(200,'instructor','admin');`,
  );
  check(
    "late reports about pre-reactivation missed classes cannot revive the old incident",
    () =>
      assert.equal(
        progress().data.coverage.detection_signals[0].trainer_missed_count,
        0,
      ),
  );
  sql(
    sandbox.db,
    `BEGIN;
    SELECT set_config('phase0.change_context','{"source":"daily_closeout","initiator":"operations","responsible_party":"instructor","reason_code":"stale_unstarted_class"}',true);
    UPDATE "Schedule" SET status='missed' WHERE id=200; COMMIT;`,
  );
  check(
    "late Phase 0 outcomes about old missed classes also respect the reactivation boundary",
    () =>
      assert.equal(
        progress().data.coverage.detection_signals[0].trainer_missed_count,
        0,
      ),
  );
  sql(
    sandbox.db,
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';`,
  );
  // Deliberately use the ordinary Operations reason, not trainer_unavailable:
  // completion must preserve the source's historical status, not today's status.
  move(101, replacement, "09:00", "10:00", "no_available_slot");
  sql(
    sandbox.db,
    `INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,replacement_instructor_id,schedule_id,status,reason)
    VALUES('${enrollment}','${learner}','${source}','${replacement}',101,'reallocated','Synthetic completed case backed by a real Operations commit');`,
  );
  check(
    "partial learner keeps only the original unfinished class pending",
    () => {
      const row = progress().view.learners[0];
      assert.equal(row.coverageStatus, "pending");
      assert.deepEqual(
        row.schedules.map((s) => s.id),
        [100],
      );
      assert.deepEqual(
        row.reallocatedClasses.map((e) => e.schedule_id),
        [101],
      );
    },
  );
  const unchanged = historyHashes();
  sql(
    sandbox.db,
    `UPDATE "Instructor" SET status='active',enabled=true WHERE id_instructor='${source}';`,
  );
  check(
    "reactivation preserves completed coverage and removes only the unfinished original class",
    () => {
      const row = progress().view.learners[0];
      assert.equal(row.coverageStatus, "reallocated");
      assert.deepEqual(
        row.schedules.map((s) => s.id),
        [101],
      );
      assert.equal(row.schedules[0].instructor_id, replacement);
      assert.deepEqual(counts(), [1, 0, 1, 0, 0]);
      assert.deepEqual(historyHashes(), unchanged);
    },
  );
  check(
    "repeat reads cannot alter completion, current assignments, escalations or immutable history",
    () => {
      progress();
      progress();
      assert.deepEqual(historyHashes(), unchanged);
    },
  );
  sql(
    sandbox.db,
    `INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng) VALUES('${other}','Other synthetic learner','910000000005',true,12.97,77.59);
    INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type,unlocked_lessons) VALUES('00000000-0000-4000-8000-000000000031','${other}','${course}','active','full_paid','four_wheeler',ARRAY[1,2]);
    INSERT INTO "Instructor"(id_instructor,name,phone,status,enabled,car_make,latitude,longitude) VALUES('${unavailable}','Unavailable synthetic','910000000006','inactive',false,'manual',12.97,77.59);
    INSERT INTO instructor_service_zones(instructor_id,coordinates,is_rough) SELECT '${source}',coordinates,false FROM instructor_service_zones WHERE instructor_id='${replacement}';
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
    (201,'${other}','${unavailable}','${course}','${lesson}','00000000-0000-4000-8000-000000000031','${day(3)}','09:00','10:00','booked',false);`,
  );
  check(
    "canonical availability frees the original trainer's exact slot, not the replacement's booking",
    () => {
      const c = context(201);
      const ranked = rules.findReplacements(c);
      assert.ok(ranked.candidates.some((i) => i.id === source));
      assert.ok(!ranked.candidates.some((i) => i.id === replacement));
      assert.equal(
        c.schedules.find((s) => s.id === 101).instructor_id,
        replacement,
      );
    },
  );
  const completed = read('SELECT to_jsonb(s) FROM "Schedule" s WHERE id=101;');
  move(201, source, "09:00", "10:00", "trainer_unavailable");
  check(
    "Operations can actually book the freed source slot while the replacement remains unchanged",
    () =>
      assert.deepEqual(
        read('SELECT to_jsonb(s) FROM "Schedule" s WHERE id=101;'),
        completed,
      ),
  );
  sql(
    sandbox.db,
    `INSERT INTO instructor_leave_request(id,instructor_id,leave_type,from_date,to_date,all_day,status)
    VALUES('00000000-0000-4000-8000-000000000060','${source}','planned','${day(2)}','${day(2)}',true,'approved');`,
  );
  check(
    "genuine current approved leave remains independent of status reactivation",
    () =>
      assert.ok(
        progress().view.learners.some((row) =>
          row.schedules.some((s) => s.id === 100),
        ),
      ),
  );
  check(
    "new metadata helpers are not exposed to browser or service RPC clients",
    () => {
      assert.notEqual(
        request(
          "trainer_coverage_reactivated_at",
          { p_instructor_id: source },
          service,
        ).status,
        200,
      );
      assert.notEqual(
        request("trainer_coverage_unavailable_at", {
          p_instructor_id: source,
          p_at: new Date().toISOString(),
        }).status,
        200,
      );
    },
  );
  console.log(
    `${checks} isolated reactivation/availability/history checks passed.`,
  );
} finally {
  await sandbox.cleanup();
}
