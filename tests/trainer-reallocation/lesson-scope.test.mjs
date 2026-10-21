import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids, now } from "./fixtures.mjs";

const {
  affectedLearners,
  buildCoverageProgress,
  coverageQueueRows,
  findReplacements,
} = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const discovery = (c, schedules, instructor = c.instructors[0]) => ({
  instructor,
  learners: [c.learner],
  schedules,
  leaves: [],
  history: [],
});
const completed = (c) =>
  [1, 2].map((id) => ({
    ...c.schedule,
    id,
    status: "completed",
    date: "2029-12-30",
  }));

test("completed lessons with an unavailable old trainer do not affect lessons 3–10 assigned to an active trainer", () => {
  const c = context();
  const remaining = Array.from({ length: 8 }, (_, i) => ({
    ...c.schedule,
    id: i + 3,
    instructor_id: ids.candidate,
    date: `2030-01-${String(i + 2).padStart(2, "0")}`,
  }));
  const schedules = [...completed(c), ...remaining];
  for (const instructor of c.instructors)
    assert.equal(
      affectedLearners(discovery(c, schedules, instructor), now).learners
        .length,
      0,
    );
  // No learner-level blacklist: a remaining class actually assigned to the
  // unavailable trainer must still be returned, and only under that trainer.
  remaining[4].instructor_id = ids.source;
  const rows = affectedLearners(
    discovery(c, [...completed(c), ...remaining]),
    now,
  ).learners;
  assert.deepEqual(
    rows[0].schedules.map((s) => s.id),
    [7],
  );
});

test("completed first two classes plus eight payment-paused active-trainer classes create no affected learner", () => {
  const c = context();
  const schedules = [
    ...completed(c),
    ...Array.from({ length: 8 }, (_, i) => ({
      ...c.schedule,
      id: i + 3,
      instructor_id: ids.candidate,
      status: "paused",
      pause_reason: "payment",
    })),
  ];
  for (const instructor of c.instructors)
    assert.equal(
      affectedLearners(discovery(c, schedules, instructor), now).learners
        .length,
      0,
    );
});

for (const patch of [
  { status: "completed" },
  { ended_at: "2030-01-02T05:30:00Z" },
  { status: "paused", pause_reason: "payment" },
  { status: "pending_payment" },
  { status: "booked", pause_reason: " Payment " },
  { status: "booked", payment_locked: true },
])
  test(`a per-class hold excludes discovery, search and cached queues: ${JSON.stringify(patch)}`, () => {
    const c = context();
    Object.assign(c.schedule, patch);
    assert.equal(
      affectedLearners(discovery(c, [c.schedule]), now).learners.length,
      0,
    );
    assert.equal(findReplacements(c, now).candidates.length, 0);
    const stale = {
      ...discovery(c, []),
      learners: [
        {
          learner: c.learner,
          schedules: [c.schedule],
          coverageStatus: "pending",
        },
      ],
    };
    assert.equal(coverageQueueRows([stale]).length, 0);
  });

test("a legacy Schedule.enabled=false does not hide a booked unlocked class", () => {
  const c = context();
  c.schedule.enabled = false;
  const result = affectedLearners(discovery(c, [c.schedule]), now);
  assert.equal(result.learners.length, 1);
  assert.equal(coverageQueueRows([result]).length, 1);
  assert.equal(findReplacements(c, now).candidates.length, 1);
});

test("a payment hold on one class neither blocks nor changes the trainer of another eligible class", () => {
  const c = context();
  const blocked = { ...c.schedule, id: 102, payment_locked: true };
  const activeTrainerClass = {
    ...c.schedule,
    id: 103,
    instructor_id: ids.candidate,
  };
  const input = discovery(c, [c.schedule, blocked, activeTrainerClass]);
  const before = structuredClone(input);
  const result = affectedLearners(input, now);
  assert.deepEqual(
    result.learners[0].schedules.map((s) => s.id),
    [101],
  );
  assert.equal(result.instructor.id_instructor, ids.source);
  assert.deepEqual(input, before);
});

test("completed reassignment proof is retained for history but cannot put a learner back into active affected queues", () => {
  const c = context();
  const schedule = {
    ...c.schedule,
    instructor_id: ids.candidate,
    status: "completed",
    date: "2029-12-30",
  };
  const result = buildCoverageProgress(
    { instructor: c.instructors[0], learners: [], history: [] },
    {
      learners: [c.learner],
      reassignments: [
        {
          audit_id: "completed-event",
          original_instructor_id: ids.source,
          new_instructor_id: ids.candidate,
          new_instructor_name: "Active trainer",
          schedule_id: schedule.id,
          learner_id: c.learner.id,
          reassigned_at: "2029-12-29T00:00:00Z",
          awaiting_acceptance: false,
          schedule,
        },
      ],
    },
    now,
  );
  assert.equal(result.learners[0].reallocatedClasses.length, 1);
  assert.equal(coverageQueueRows([result]).length, 0);
});

for (const patch of [
  { payment_locked: true },
  { pause_reason: "payment" },
  { status: "paused" },
])
  test(`historical reassignment proof cannot resurrect a held class: ${JSON.stringify(patch)}`, () => {
    const c = context();
    const schedule = { ...c.schedule, instructor_id: ids.candidate, ...patch };
    const result = buildCoverageProgress(
      { instructor: c.instructors[0], learners: [], history: [] },
      {
        learners: [c.learner],
        reassignments: [
          {
            audit_id: "saved-event",
            original_instructor_id: ids.source,
            new_instructor_id: ids.candidate,
            new_instructor_name: "Active trainer",
            schedule_id: schedule.id,
            learner_id: c.learner.id,
            reassigned_at: "2029-12-31T00:00:00Z",
            awaiting_acceptance: false,
            schedule,
          },
        ],
      },
      now,
    );
    assert.equal(result.learners.length, 0);
  });
