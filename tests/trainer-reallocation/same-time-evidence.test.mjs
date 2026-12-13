// Offline only: node --test tests/trainer-reallocation/same-time-evidence.test.mjs
// The original-time search must never accept stale or unresolvable evidence.
import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids, now } from "./fixtures.mjs";

const { findSameTimeReplacements } = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
test("a newly booked slot is not accepted using earlier evidence", () => {
  const c = context();
  assert.equal(findSameTimeReplacements(c, now).candidates.length, 1);
  c.schedules.push({
    ...c.schedule,
    id: 999,
    learner_id: "other",
    instructor_id: ids.candidate,
  });
  assert.equal(findSameTimeReplacements(c, now).candidates.length, 0);
});
test("unresolved dates and invalid intervals still block only the affected instructor/learner", () => {
  const c = context();
  c.schedules.push({
    ...c.schedule,
    id: 999,
    learner_id: "other",
    instructor_id: "unrelated",
    date: null,
  });
  assert.equal(findSameTimeReplacements(c, now).candidates.length, 1);
  c.schedules[1].instructor_id = ids.candidate;
  assert.equal(findSameTimeReplacements(c, now).candidates.length, 0);
  c.schedules[1].date = c.schedule.date;
  c.schedules[1].end_time = "invalid";
  assert.equal(findSameTimeReplacements(c, now).candidates.length, 0);
});
