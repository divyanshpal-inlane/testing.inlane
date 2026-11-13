import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids, now } from "./fixtures.mjs";

const { affectedLearners, findReplacements, isReallocationSource } =
  await import(
    `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
  );
const view = (c) => ({
  instructor: c.instructors[0],
  learners: [c.learner],
  schedules: c.schedules,
  leaves: c.leaves,
  history: [],
  detection_signals: c.detection_signals,
});
const active = () => {
  const c = context();
  Object.assign(c.instructors[0], { status: "active", enabled: true });
  return c;
};
const signal = (overrides) => ({
  instructor_id: ids.source,
  learner_id: ids.learner,
  reschedule_count: 3,
  trainer_missed_count: 0,
  is_affected: true,
  ...overrides,
});
for (const status of ["inactive", "on_break", "suspended", "offboarded"])
  test(`${status} identifies assigned learners and permits the same eligible-replacement search`, () => {
    const c = active();
    c.instructors[0].status = status;
    assert.equal(isReallocationSource(c.instructors[0]), true);
    assert.equal(affectedLearners(view(c), now).learners.length, 1);
    assert.equal(findReplacements(c, now).candidates.length, 1);
  });
test("Active alone never triggers; the legacy enabled fallback still works", () => {
  const c = active();
  assert.equal(isReallocationSource(c.instructors[0]), false);
  assert.equal(affectedLearners(view(c), now).learners.length, 0);
  assert.equal(findReplacements(c, now).candidates.length, 0);
  assert.equal(isReallocationSource({ status: null, enabled: false }), true);
  assert.equal(
    isReallocationSource({ status: "active", enabled: false }),
    false,
  );
});
for (const metrics of [
  { reschedule_count: 3, trainer_missed_count: 0 },
  { reschedule_count: 0, trainer_missed_count: 1 },
  { reschedule_count: 7, trainer_missed_count: 2 },
])
  test(`both discovery and matching reuse the scoped Phase 0 signal ${JSON.stringify(metrics)}`, () => {
    const c = active();
    c.detection_signals = [signal(metrics)];
    const rows = affectedLearners(view(c), now).learners;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].detection, c.detection_signals[0]);
    assert.ok(findReplacements(c, now).candidates.length);
    c.instructors[0].status = "inactive";
    assert.equal(affectedLearners(view(c), now).learners.length, 1); // Never duplicate a row.
  });
for (const patch of [
  { instructor_id: ids.candidate },
  { learner_id: "other" },
  { is_affected: false },
])
  test(`an unrelated or nonqualifying signal cannot affect the pair ${JSON.stringify(patch)}`, () => {
    const c = active();
    c.detection_signals = [signal(patch)];
    assert.equal(affectedLearners(view(c), now).learners.length, 0);
    assert.equal(findReplacements(c, now).candidates.length, 0);
  });
test("approved leave remains an independent OR path; non-approved requests do not qualify", () => {
  for (const status of ["pending", "approved", "rejected", "cancelled"]) {
    const c = active();
    c.leaves = [
      {
        instructor_id: ids.source,
        status,
        from_date: c.schedule.date,
        to_date: c.schedule.date,
        all_day: true,
      },
    ];
    assert.equal(
      affectedLearners(view(c), now).learners.length,
      status === "approved" ? 1 : 0,
    );
    assert.equal(
      findReplacements(c, now).candidates.length,
      status === "approved" ? 1 : 0,
    );
  }
});
test("pair incidents do not bypass payment, final outcomes or replacement bookability", () => {
  const c = active();
  c.detection_signals = [signal()];
  c.enrollment.payment_status = "unpaid";
  assert.equal(findReplacements(c, now).candidates.length, 0);
  c.enrollment.payment_status = "full_paid";
  c.schedule.status = "missed";
  assert.equal(affectedLearners(view(c), now).learners.length, 0);
  assert.equal(findReplacements(c, now).candidates.length, 0);
  c.schedule.status = "booked";
  c.instructors[1].status = "suspended";
  assert.equal(findReplacements(c, now).candidates.length, 0);
});
