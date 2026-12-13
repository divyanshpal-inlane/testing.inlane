import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";

const { buildCoverageProgress } = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const now = new Date("2030-01-01T00:00:00Z");
const learner = { id: "learner", name: "Test learner", enabled: true };
const schedule = {
  id: 100,
  learner_id: "learner",
  instructor_id: "replacement",
  date: "2030-01-03",
  start_time: "09:00:00",
  end_time: "10:00:00",
  status: "booked",
  isTentative: false,
  started_at: null,
  ended_at: null,
};
const evidence = () => ({
  audit_id: "phase0-event",
  original_instructor_id: "source",
  learner_id: "learner",
  schedule_id: 100,
  new_instructor_id: "replacement",
  new_instructor_name: "Replacement",
  reassigned_at: "2030-01-01T00:00:00Z",
  awaiting_acceptance: false,
  schedule: { ...schedule },
});
const affected = (pending = false) => ({
  instructor: { id_instructor: "source" },
  learners: pending
    ? [
        {
          learner: { ...learner },
          schedules: [{ ...schedule, instructor_id: "source" }],
          risk: "Reallocation Required",
          reallocationStatus: "Reallocation Required",
        },
      ]
    : [],
  history: [],
});
const progress = (records = [evidence()]) => ({
  learners: [{ ...learner }],
  reassignments: records,
});

test("Affected becomes Pending, then Reallocated only after audited assignment and a real scheduled class", () => {
  const pending = buildCoverageProgress(affected(true), progress([]), now);
  assert.equal(pending.learners[0].coverageStatus, "pending");
  const committed = buildCoverageProgress(affected(), progress(), now);
  assert.equal(committed.learners[0].coverageStatus, "reallocated");
  assert.equal(committed.learners[0].schedules[0].instructor_id, "replacement");
});
test("old reallocated history labels and candidate selections are not assignment proof", () => {
  const input = affected(true);
  input.history = [{ status: "reallocated", learner_id: "learner" }];
  assert.equal(
    buildCoverageProgress(input, progress([]), now).learners[0].coverageStatus,
    "pending",
  );
  assert.equal(
    buildCoverageProgress(affected(), progress([]), now).learners.length,
    0,
  );
});
test("partial completion stays Pending until every remaining affected class is covered", () => {
  const pending = affected(true);
  pending.learners[0].schedules[0].id = 101;
  const row = buildCoverageProgress(pending, progress(), now).learners[0];
  assert.equal(row.coverageStatus, "pending");
  assert.deepEqual(
    row.schedules.map((s) => s.id),
    [101],
  );
  assert.equal(row.reallocatedClasses.length, 1);
});
for (const status of [
  "cancelled",
  "pending_payment",
  "hold",
  "missed",
  "rejected",
])
  test(`${status} is not a confirmed future replacement class`, () => {
    const record = evidence();
    record.schedule.status = status;
    assert.equal(
      buildCoverageProgress(affected(), progress([record]), now).learners
        .length,
      0,
    );
  });
for (const [label, change] of [
  [
    "tentative booking",
    (e) => {
      e.schedule.isTentative = true;
    },
  ],
  [
    "deleted/missing class",
    (e) => {
      e.schedule = null;
    },
  ],
  [
    "different learner",
    (e) => {
      e.schedule.learner_id = "someone-else";
    },
  ],
  [
    "different original instructor",
    (e) => {
      e.original_instructor_id = "someone-else";
    },
  ],
  [
    "superseded replacement",
    (e) => {
      e.schedule.instructor_id = "third-instructor";
    },
  ],
  [
    "returned to original instructor",
    (e) => {
      e.new_instructor_id = "source";
      e.schedule.instructor_id = "source";
    },
  ],
  [
    "different class id",
    (e) => {
      e.schedule.id = 999;
    },
  ],
  [
    "no committed audit",
    (e) => {
      e.audit_id = "";
    },
  ],
  [
    "past class",
    (e) => {
      e.schedule.date = "2029-01-03";
    },
  ],
  [
    "invalid times",
    (e) => {
      e.schedule.end_time = "08:00";
    },
  ],
  [
    "impossible future start timestamp",
    (e) => {
      e.schedule.started_at = "2030-01-03T03:30:00Z";
    },
  ],
])
  test(`${label} cannot incorrectly move a learner to Reallocated`, () => {
    const record = evidence();
    change(record);
    assert.equal(
      buildCoverageProgress(affected(), progress([record]), now).learners
        .length,
      0,
    );
  });
test("existing incomplete instructor assignment stays Pending, never Reallocated", () => {
  const e = evidence();
  e.awaiting_acceptance = true;
  const row = buildCoverageProgress(affected(), progress([e]), now).learners[0];
  assert.equal(row.coverageStatus, "pending");
  assert.deepEqual(row.unconfirmedScheduleIds, [100]);
  assert.equal(row.reallocatedClasses.length, 0);
});

test("reschedule-requested but still scheduled class is retained with actual current timings", () => {
  const e = evidence();
  e.schedule.status = "reschedule_requested";
  e.schedule.start_time = "11:30";
  e.schedule.end_time = "12:30";
  const row = buildCoverageProgress(affected(), progress([e]), now).learners[0];
  assert.equal(row.coverageStatus, "reallocated");
  assert.equal(row.schedules[0].start_time, "11:30");
});
test("completed and already-started classes retain proof of successful scheduling", () => {
  for (const status of ["completed", "booked"]) {
    const e = evidence();
    e.reassigned_at = "2029-12-30T00:00:00Z";
    e.schedule.date = "2029-12-31";
    e.schedule.status = status;
    e.schedule.started_at = "2029-12-31T03:30:00Z";
    e.schedule.ended_at =
      status === "completed" ? "2029-12-31T04:30:00Z" : null;
    assert.equal(
      buildCoverageProgress(affected(), progress([e]), now).learners[0]
        .coverageStatus,
      "reallocated",
    );
  }
});

test("duplicate audit anchors do not duplicate the learner or class", () => {
  const data = progress([evidence(), evidence()]);
  const result = buildCoverageProgress(affected(), data, now);
  assert.equal(result.learners.length, 1);
  assert.equal(result.learners[0].reallocatedClasses.length, 1);
});
test("projection does not mutate the original query/context arrays", () => {
  const input = affected(true);
  const proof = progress();
  const before = JSON.stringify({ input, proof });
  buildCoverageProgress(input, proof, now);
  assert.equal(JSON.stringify({ input, proof }), before);
});
