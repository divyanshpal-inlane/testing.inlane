// Offline only: node --test tests/trainer-reallocation/same-time.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids, instructor, now } from "./fixtures.mjs";

const bundle = await bundleRules();
const { findReplacements, findSameTimeReplacements, withSameTimeOptions } =
  await import(
    `data:text/javascript;base64,${Buffer.from(bundle).toString("base64")}`
  );
const original = (c) => ({
  date: c.schedule.date,
  start_time: c.schedule.start_time,
  end_time: c.schedule.end_time,
});
const hasOriginal = (c, candidate) =>
  candidate.slots.some(
    (s) =>
      s.date === c.schedule.date &&
      s.start_time.slice(0, 5) === c.schedule.start_time.slice(0, 5),
  );
// Learner windows that exclude the saved 10:00 class.
const eveningOnly = (c) => {
  c.preferences = Array.from({ length: 7 }, (_, day_of_week) => ({
    day_of_week,
    time_slot: "18-21",
  }));
  return c;
};

test("same-time search returns the saved class time for a free, eligible instructor", () => {
  const c = context();
  const result = findSameTimeReplacements(c, now);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].id, ids.candidate);
  assert.deepEqual(
    result.candidates[0].slots.map((s) => [s.date, s.start_time.slice(0, 5)]),
    [[c.schedule.date, c.schedule.start_time.slice(0, 5)]],
  );
});

test("learner windows that exclude the class hide its time from alternatives, not from the same-time option", () => {
  const c = eveningOnly(context());
  const ranked = findReplacements(c, now);
  assert.ok(ranked.candidates.every((x) => !hasOriginal(c, x)));
  const merged = withSameTimeOptions(ranked, findSameTimeReplacements(c, now));
  assert.equal(merged.candidates.length, 1);
  assert.ok(hasOriginal(c, merged.candidates[0]));
  // Alternatives are still present and keep their order, same-time is appended.
  assert.ok(
    merged.candidates[0].slots.length >= ranked.candidates[0].slots.length,
  );
  assert.deepEqual(
    merged.candidates[0].slots.slice(0, ranked.candidates[0].slots.length),
    ranked.candidates[0].slots,
  );
});

test("an instructor free only at the class time is appended after canonical candidates", () => {
  const c = eveningOnly(context());
  const merged = withSameTimeOptions(
    { ...findReplacements(c, now), candidates: [] },
    findSameTimeReplacements(c, now),
  );
  assert.deepEqual(
    merged.candidates.map((x) => x.id),
    [ids.candidate],
  );
  assert.equal(
    merged.candidates[0].slots.every((s) => s.preferred === false),
    true,
  );
});

test("it never adds an ineligible instructor or relaxes any rule", () => {
  const c = eveningOnly(context());
  c.instructors[1] = instructor(ids.candidate, { status: "on_break" });
  assert.equal(findSameTimeReplacements(c, now).candidates.length, 0);
  const d = eveningOnly(context());
  d.schedules.push({
    ...d.schedule,
    id: 999,
    learner_id: "x",
    instructor_id: ids.candidate,
  });
  assert.equal(findSameTimeReplacements(d, now).candidates.length, 0);
  const e = eveningOnly(context());
  e.zones = [];
  assert.equal(findSameTimeReplacements(e, now).candidates.length, 0);
  const f = eveningOnly(context());
  f.leaves = [
    {
      instructor_id: ids.candidate,
      from_date: f.schedule.date,
      to_date: f.schedule.date,
      all_day: true,
      start_time: null,
      end_time: null,
    },
  ];
  assert.equal(findSameTimeReplacements(f, now).candidates.length, 0);
});

test("duplicate slots are not repeated and inputs are not mutated", () => {
  const c = context();
  const ranked = findReplacements(c, now);
  const same = findSameTimeReplacements(c, now);
  const before = JSON.stringify({ ranked, same });
  const merged = withSameTimeOptions(ranked, same);
  assert.equal(JSON.stringify({ ranked, same }), before);
  const keys = merged.candidates[0].slots.map(
    (s) => `${s.date}|${s.start_time}|${s.end_time}`,
  );
  assert.equal(new Set(keys).size, keys.length);
});

test("an incomplete eligibility check in either search keeps the result incomplete", () => {
  const c = context();
  const ranked = findReplacements(c, now);
  const same = findSameTimeReplacements(c, now);
  assert.equal(
    withSameTimeOptions(ranked, { ...same, marketSearchComplete: false })
      .marketSearchComplete,
    false,
  );
  assert.equal(
    withSameTimeOptions({ ...ranked, marketSearchComplete: false }, same)
      .marketSearchComplete,
    false,
  );
  assert.ok(original(c).date);
});
