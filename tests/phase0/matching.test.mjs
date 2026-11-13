import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import {
  context,
  ids,
  instructor,
  now,
  ring,
  schedule,
} from "../trainer-reallocation/fixtures.mjs";
const { findExactSlotReplacements, findReplacements } = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);

for (const status of ["full_paid", "half_paid"])
  test(`${status} remains eligible for exact replacement`, () => {
    const c = context();
    c.enrollment.payment_status = status;
    c.preferences = []; // Leave exact-slot search still needs no learner selection.
    const result = findExactSlotReplacements(c, now);
    assert.equal(result.candidates.length, 1);
    assert.deepEqual(result.candidates[0].slots, [
      {
        date: schedule.date,
        start_time: schedule.start_time,
        end_time: schedule.end_time,
        preferred: false,
      },
    ]);
  });
for (const status of [
  null,
  undefined,
  "pending",
  "unpaid",
  "completed",
  "compeled",
  "paid",
  "unknown",
])
  test(`payment ${String(status)} fails closed in both search modes`, () => {
    const c = context();
    c.enrollment.payment_status = status;
    for (const search of [findExactSlotReplacements, findReplacements]) {
      const result = search(c, now);
      assert.equal(result.candidates.length, 0);
      assert.equal(result.reasonCodes.payment_operational_hold, 1);
    }
  });
test("exact search does not substitute a free alternative time", () => {
  const c = context();
  c.instructors[1].unavailability = [
    {
      booked_date: schedule.date,
      booked_start_time: "10:18",
      booked_end_time: "10:25",
    },
  ];
  assert.equal(findExactSlotReplacements(c, now).candidates.length, 0);
  assert.ok(findReplacements(c, now).candidates.length > 0);
});
test("exact off-grid interval preserves seconds and the original class duration", () => {
  const c = context();
  c.schedule.start_time = "10:15:30";
  c.schedule.end_time = "11:15:30";
  const slot = findExactSlotReplacements(c, now).candidates[0].slots[0];
  assert.equal(slot.start_time, "10:15:30");
  assert.equal(slot.end_time, "11:15:30");
});
test("full interval rejects a conflict in the final thirty seconds", () => {
  const c = context();
  c.schedule.start_time = "10:15:30";
  c.schedule.end_time = "11:15:30";
  c.config.instructor_gap_minutes = 0;
  c.schedules.push({
    ...schedule,
    id: 999,
    learner_id: "other",
    instructor_id: ids.candidate,
    start_time: "11:15:15",
    end_time: "12:15:15",
  });
  assert.equal(findExactSlotReplacements(c, now).candidates.length, 0);
});
test("missed classes do not block time or count towards daily capacity", () => {
  const c = context();
  c.instructors[1].max_daily_classes = 1;
  c.schedules.push({
    ...schedule,
    id: 998,
    learner_id: "other",
    instructor_id: ids.candidate,
    status: "missed",
  });
  assert.equal(findExactSlotReplacements(c, now).candidates.length, 1);
});
test("mandatory female preference fails closed on missing gender", () => {
  const c = context();
  c.female_preference = true;
  c.config.female_instructor_mode = "mandatory";
  assert.equal(findExactSlotReplacements(c, now).candidates.length, 0);
  c.instructors[1].gender = "female";
  assert.equal(findExactSlotReplacements(c, now).candidates.length, 1);
});
test("workload ranks ahead of distance within verified service areas", () => {
  const c = context();
  const second = "10000000-0000-4000-8000-000000000003";
  c.instructors.push(
    instructor(second, { name: "Lower load", latitude: 12.01 }),
  );
  c.zones.push({ instructor_id: second, coordinates: ring, is_rough: false });
  c.schedules.push({
    ...schedule,
    id: 990,
    learner_id: "other",
    instructor_id: ids.candidate,
    start_time: "15:00",
    end_time: "16:00",
  });
  assert.equal(findExactSlotReplacements(c, now).candidates[0].id, second);
});
test("missing date on an occupying row cannot prove an instructor free", () => {
  const c = context();
  c.schedules.push({
    ...schedule,
    id: 989,
    date: null,
    instructor_id: ids.candidate,
    learner_id: "other",
  });
  assert.equal(findExactSlotReplacements(c, now).candidates.length, 0);
});
test("same-learner consecutive hours need no travel between themselves", () => {
  const c = context();
  c.schedules.push({
    ...schedule,
    id: 988,
    instructor_id: ids.candidate,
    start_time: "11:00",
    end_time: "12:00",
  });
  assert.equal(findExactSlotReplacements(c, now).candidates.length, 1);
});
test("incomplete booking configuration fails closed instead of inventing working hours", () => {
  const c = context();
  delete c.config.slot_duration_minutes;
  for (const search of [findExactSlotReplacements, findReplacements])
    assert.equal(search(c, now).candidates.length, 0);
});
test("missed is a final source outcome in both replacement modes", () => {
  const c = context();
  c.schedule.status = "missed";
  for (const search of [findExactSlotReplacements, findReplacements])
    assert.equal(search(c, now).candidates.length, 0);
});
test("rough and company polygons never enable automatic replacements", () => {
  for (const invalid of ["rough", "company"]) {
    const c = context();
    if (invalid === "rough") c.zones[0].is_rough = true;
    else c.instructors[1].is_company_instructor = true;
    assert.equal(findExactSlotReplacements(c, now).candidates.length, 0);
  }
});
