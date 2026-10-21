// Installed LOCAL projection -> pure matcher/queues. Synthetic writes are
// restricted to an isolated schema-only clone, never original/production rows.
import assert from "node:assert/strict";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const {
  affectedLearners,
  buildCoverageProgress,
  coverageQueueRows,
  findReplacements,
} = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const sandbox = await installedSandbox();
// See detection-db.mjs: schema-only clone lacks the trainer_coverage
// app_settings row that 20261021140000_phase1_stuck_and_sla.sql seeds; the
// coverage RPCs this test exercises now require it unconditionally.
sql(
  sandbox.db,
  `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
);
const source = "00000000-0000-4000-8000-000000000040";
const active = "00000000-0000-4000-8000-000000000041";
const learner = "00000000-0000-4000-8000-000000000020";
const enrollment = "00000000-0000-4000-8000-000000000030";
const course = "00000000-0000-4000-8000-000000000010";
const lesson = (n) =>
  n <= 2
    ? `00000000-0000-4000-8000-${String(n + 10).padStart(12, "0")}`
    : `00000000-0000-4000-8000-${String(n + 100).padStart(12, "0")}`;
const day = (n) =>
  new Date(Date.now() + (n * 24 + 5.5) * 3600000).toISOString().slice(0, 10);
const read = (query) =>
  JSON.parse(
    sql(sandbox.db, query, { readOnly: true })
      .split(/\r?\n/)
      .find((s) => s.startsWith("{")),
  );
const progress = (id) => {
  const p = read(`SELECT public.get_trainer_reallocation_progress('${id}');`);
  return {
    ...buildCoverageProgress(affectedLearners(p.coverage), p),
    cases: p.coverage.cases,
  };
};
const context = (id) =>
  read(
    `SELECT public.get_trainer_reallocation_context(${id},'${day(0)}'::date);`,
  ).context;
const token = sandbox.token({
  sub: "00000000-0000-4000-8000-000000000001",
  phone: "910000000001",
  role: "authenticated",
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
    `TRUNCATE "Schedule",schedule_change_event CASCADE;
    UPDATE "Courses" SET total_lessons=10 WHERE id='${course}';
    UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';
    UPDATE enrollment SET payment_status='full_paid',progress='{"completed_lessons":[1,2],"current_lesson":3}' WHERE id='${enrollment}';
    INSERT INTO "Lesson"(id,course_id,number,duration) VALUES ${Array.from({ length: 8 }, (_, i) => `('${lesson(i + 3)}','${course}',${i + 3},60)`).join(",")};
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",pause_reason)
    VALUES ${Array.from({ length: 10 }, (_, i) => {
      const n = i + 1;
      return `(${1000 + n},'${learner}','${n <= 2 ? source : active}','${course}','${lesson(n)}','${enrollment}','${day(n <= 2 ? n - 4 : n + 1)}','07:00','08:00','${n <= 2 ? "completed" : "paused"}',false,${n <= 2 ? "NULL" : "'payment'"})`;
    }).join(",")};`,
  );
  check(
    "completed old-trainer lessons plus active-trainer payment-paused lessons create zero affected rows",
    () => {
      assert.equal(progress(source).learners.length, 0);
      assert.equal(progress(active).learners.length, 0);
      assert.equal(context(1003).schedule.instructor_id, active);
      assert.equal(context(1003).payment_locked, true);
      assert.equal(findReplacements(context(1003)).candidates.length, 0);
    },
  );
  sql(
    sandbox.db,
    `TRUNCATE "Schedule",schedule_change_event CASCADE;
    UPDATE enrollment SET payment_status='half_paid',unlocked_lessons=ARRAY[3,4,7,10] WHERE id='${enrollment}';
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",pause_reason,enabled)
    VALUES ${Array.from({ length: 10 }, (_, i) => {
      const n = i + 1;
      const state =
        n <= 2
          ? "completed"
          : n === 6
            ? "paused"
            : n === 8
              ? "pending_payment"
              : "booked";
      return `(${1000 + n},'${learner}','${n === 3 || n === 6 ? active : source}','${course}','${lesson(n)}','${enrollment}','${day(n <= 2 ? n - 4 : n + 1)}','07:00','08:00','${state}',false,${n === 7 ? "'payment'" : "NULL"},${n === 9 ? "false" : "true"})`;
    }).join(",")};`,
  );
  check(
    "each remaining lesson uses its own instructor and paid unlock; the same learner is counted once",
    () => {
      const p = progress(source);
      assert.equal(p.learners.length, 1);
      assert.deepEqual(
        p.learners[0].schedules.map((s) => s.id),
        [1004, 1010],
      );
      assert.equal(p.learners[0].learner.remaining_classes, 8);
      assert.equal(coverageQueueRows([p]).length, 1);
      assert.equal(progress(active).learners.length, 0);
      assert.equal(context(1004).payment_locked, false);
      assert.equal(context(1005).payment_locked, true);
      assert.equal(context(1007).payment_locked, true);
    },
  );
  sql(
    sandbox.db,
    `UPDATE enrollment SET unlocked_lessons=array_append(unlocked_lessons,9) WHERE id='${enrollment}';`,
  );
  check("legacy enabled=false does not hide a booked paid lesson", () => {
    assert.equal(context(1009).payment_locked, false);
    assert.deepEqual(
      progress(source).learners[0].schedules.map((s) => s.id),
      [1004, 1009, 1010],
    );
  });
  sql(
    sandbox.db,
    `UPDATE enrollment SET unlocked_lessons=array_remove(unlocked_lessons,9) WHERE id='${enrollment}';`,
  );
  sql(
    sandbox.db,
    `INSERT INTO enrollment(id,learner_id,course_id,status,payment_status)
    VALUES('00000000-0000-4000-8000-000000000031','${learner}','${course}','active','full_paid');`,
  );
  check(
    "a separate paid enrollment cannot unlock a different enrollment's classes",
    () => {
      assert.equal(context(1005).payment_locked, true);
      assert.deepEqual(
        progress(source).learners[0].schedules.map((s) => s.id),
        [1004, 1010],
      );
    },
  );
  check(
    "admin planning remains permitted for locked future lessons; only the coverage queue is filtered",
    () => {
      const r = read(
        `SELECT jsonb_build_object('planning',public.phase0_payment_eligible(s),'coverage',public.trainer_coverage_payment_eligible(s)) FROM "Schedule" s WHERE id=1005;`,
      );
      assert.equal(r.planning, true);
      assert.equal(r.coverage, false);
    },
  );
  const assigned = sandbox.request("/rest/v1/rpc/ops_apply_schedule_changes", {
    method: "POST",
    token,
    body: {
      p_changes: [
        {
          id: 1004,
          instructor_id: active,
          expected: {
            instructor_id: source,
            date: day(5),
            start_time: "07:00:00",
            end_time: "08:00:00",
            status: "booked",
          },
        },
      ],
      p_reason_code: "trainer_unavailable",
      p_responsible_party: "instructor",
    },
  });
  assert.equal(assigned.status, 200, assigned.text);
  sql(
    sandbox.db,
    `UPDATE "Schedule" SET status='paused',pause_reason='payment' WHERE id IN (1004,1010);`,
  );
  check(
    "old reassignment audit or trainer history cannot resurrect a learner whose remaining affected lessons are payment-paused",
    () => {
      const p = progress(source);
      assert.equal(p.learners.length, 0);
      assert.equal(coverageQueueRows([p]).length, 0);
    },
  );
  // Reproduce the reported five-vs-two scenario for TWO learners, using only
  // persisted Schedule changes. No dates/trainers are inferred from screenshots.
  const secondLearner = "00000000-0000-4000-8000-000000000028";
  const secondEnrollment = "00000000-0000-4000-8000-000000000038";
  const cohort = [
    { learner, enrollment, base: 2000, start: "17:00:00", end: "18:00:00" },
    {
      learner: secondLearner,
      enrollment: secondEnrollment,
      base: 2100,
      start: "18:30:00",
      end: "19:30:00",
    },
  ];
  sql(
    sandbox.db,
    `TRUNCATE "Schedule",schedule_change_event CASCADE;
    UPDATE enrollment SET payment_status='full_paid',progress='{}' WHERE id='${enrollment}';
    INSERT INTO "Learner"(id,name,phone,enabled) VALUES('${secondLearner}','Second refresh regression learner','910000000009',true);
    INSERT INTO enrollment(id,learner_id,course_id,status,payment_status)
      VALUES('${secondEnrollment}','${secondLearner}','${course}','active','full_paid');
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
    ${cohort.flatMap((c) => Array.from({ length: 6 }, (_, i) => `(${c.base + i + 1},'${c.learner}','${source}','${course}','${lesson(i + 1)}','${c.enrollment}','${day(i + 3)}','${c.start}','${c.end}','booked',${i === 5})`)).join(",")};`,
  );
  check(
    "five booked source-instructor lessons per learner exclude the extra tentative class",
    () => {
      const p = progress(source);
      assert.equal(p.learners.length, 2);
      for (const c of cohort)
        assert.equal(
          p.learners.find((l) => l.learner.id === c.learner).schedules.length,
          5,
        );
    },
  );
  // Appointments are changed through the SAME audited Operations RPC as the
  // admin screens; no scheduling guard is disabled for this regression.
  sql(
    sandbox.db,
    `UPDATE "Instructor" SET status='active',enabled=true WHERE id_instructor='${source}';`,
  );
  for (const c of cohort) {
    const changed = sandbox.request("/rest/v1/rpc/ops_apply_schedule_changes", {
      method: "POST",
      token,
      body: {
        p_changes: [1, 2, 3].map((n) => ({
          id: c.base + n,
          ...(n === 3 ? { instructor_id: active } : { date: day(n + 9) }),
          expected: {
            instructor_id: source,
            date: day(n + 2),
            start_time: c.start,
            end_time: c.end,
            status: "booked",
          },
        })),
        p_reason_code: "trainer_unavailable",
        p_responsible_party: "operations",
      },
    });
    assert.equal(changed.status, 200, changed.text);
  }
  sql(
    sandbox.db,
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';
    ${cohort
      .map(
        (
          c,
        ) => `UPDATE "Schedule" SET status='paused',pause_reason='payment' WHERE id=${c.base + 4};
      DELETE FROM "Schedule" WHERE id=${c.base + 5};`,
      )
      .join("\n")}`,
  );
  check(
    "after reassignment, pause, deletion and date moves, both learners have exactly two affected lessons matching Schedule Management records",
    () => {
      const p = progress(source);
      assert.equal(p.learners.length, 2);
      assert.equal(coverageQueueRows([p]).length, 2);
      const fields = [
        "id",
        "learner_id",
        "instructor_id",
        "date",
        "start_time",
        "end_time",
        "status",
      ];
      for (const c of cohort) {
        const schedules = p.learners.find(
          (l) => l.learner.id === c.learner,
        ).schedules;
        assert.deepEqual(
          schedules.map((s) => s.id),
          [c.base + 1, c.base + 2],
        );
        assert.deepEqual(
          schedules.map((s) => s.date),
          [day(10), day(11)],
        );
        const stored = read(
          `SELECT jsonb_build_object('schedules',jsonb_agg(jsonb_build_object(${fields.map((f) => `'${f}',s."${f}"`).join(",")}) ORDER BY s.date,s.start_time)) FROM "Schedule" s WHERE id IN (${c.base + 1},${c.base + 2});`,
        ).schedules;
        assert.deepEqual(
          schedules.map((s) =>
            Object.fromEntries(fields.map((f) => [f, s[f]])),
          ),
          stored,
        );
        assert.ok(
          schedules.every((s) => s.date !== day(4)),
          "the superseded appointment date cannot remain in the dropdown",
        );
      }
      assert.equal(progress(active).learners.length, 0);
    },
  );
  const finalReassignment = sandbox.request(
    "/rest/v1/rpc/ops_apply_schedule_changes",
    {
      method: "POST",
      token,
      body: {
        p_changes: [1, 2].map((n) => ({
          id: 2000 + n,
          instructor_id: active,
          expected: {
            instructor_id: source,
            date: day(n + 9),
            start_time: cohort[0].start,
            end_time: cohort[0].end,
            status: "booked",
          },
        })),
        p_reason_code: "trainer_unavailable",
        p_responsible_party: "instructor",
      },
    },
  );
  assert.equal(finalReassignment.status, 200, finalReassignment.text);
  check(
    "reassigning a learner's final two source classes leaves only the other learner pending; saved history cannot invent old-source lessons",
    () => {
      const rows = coverageQueueRows([progress(source)]);
      const pending = rows.filter(
        (row) => row.item.coverageStatus !== "reallocated",
      );
      assert.equal(pending.length, 1);
      assert.equal(pending[0].item.learner.id, secondLearner);
      assert.deepEqual(
        pending[0].item.schedules.map((s) => s.id),
        [2101, 2102],
      );
      assert.ok(
        rows
          .flatMap((row) => row.item.schedules)
          .filter((s) => s.learner_id === learner)
          .every((s) => s.instructor_id === active),
      );
    },
  );
  console.log(
    `${checks} lesson-level instructor/payment checks passed; no original business records changed.`,
  );
} finally {
  await sandbox.cleanup();
}
