// Offline only: node --test tests/trainer-reallocation/learner-schedule.test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../../src/lib/trainer-reallocation/learner-schedule.ts",
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const {
  excludeLearnerConflicts,
  otherLearnerClasses,
  coversMinute,
  learnerUnavailableAt,
  summarizePreferenceWindows,
  learnerCellStatus,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);
const status = (over = {}) =>
  learnerCellStatus({
    hasInstructorSelected: false,
    hasEligibleSlot: false,
    isSelected: false,
    isPast: false,
    isLearnerClass: false,
    isAffected: false,
    isTentative: false,
    isLearnerBlocked: false,
    isPreferred: false,
    isSameAsAffected: false,
    ...over,
  });
const slot = {
  date: "2030-01-02",
  start_time: "12:00",
  end_time: "13:00",
  preferred: true,
};
const cls = (over = {}) => ({
  id: 1,
  learner_id: "l",
  instructor_id: "i",
  date: "2030-01-02",
  start_time: "11:30:00",
  end_time: "12:30:00",
  status: "booked",
  isTentative: false,
  ...over,
});
test("affected, tentative, cancelled and malformed classes are not 'other lessons'", () => {
  assert.deepEqual(
    otherLearnerClasses(
      [
        cls({ id: 1 }),
        cls({ id: 2, isTentative: true }),
        cls({ id: 3, status: "cancelled" }),
        cls({ id: 4, end_time: "bad" }),
      ],
      new Set([1]),
    ),
    [],
  );
  assert.deepEqual(
    otherLearnerClasses([cls({ id: 5 })], new Set()).map((c) => c.id),
    [5],
  );
});
test("overlap removes a start; adjacency keeps it", () => {
  assert.deepEqual(excludeLearnerConflicts([slot], [cls()], []), []);
  assert.deepEqual(
    excludeLearnerConflicts(
      [slot],
      [
        cls({ start_time: "11:00:00", end_time: "12:00:00" }),
        cls({ id: 2, start_time: "13:00:00", end_time: "14:00:00" }),
      ],
      [],
    ),
    [slot],
  );
  assert.deepEqual(
    excludeLearnerConflicts([slot], [cls({ date: "2030-01-03" })], []),
    [slot],
  );
});
test("learner marked-unavailable times remove only overlapping starts", () => {
  const blocked = [
    {
      booked_date: "2030-01-02",
      booked_start_time: "12:30",
      booked_end_time: "13:00",
    },
  ];
  assert.deepEqual(excludeLearnerConflicts([slot], [], blocked), []);
  assert.deepEqual(
    excludeLearnerConflicts(
      [slot],
      [],
      [{ booked_date: "2030-01-03", all_day: true }],
    ),
    [slot],
  );
  assert.deepEqual(
    excludeLearnerConflicts(
      [slot],
      [],
      [{ day_of_week: "wednesday", all_day: true }],
    ),
    [],
  );
  assert.equal(learnerUnavailableAt(null, "2030-01-02", 720), false);
});
test("never creates or mutates slots", () => {
  const slots = [Object.freeze({ ...slot })];
  const out = excludeLearnerConflicts(slots, [], []);
  assert.equal(out[0], slots[0]);
  assert.deepEqual(
    excludeLearnerConflicts([{ ...slot, end_time: "12:00" }], [], []),
    [],
  );
});
test("coversMinute is half-open", () => {
  const row = cls();
  assert.equal(coversMinute(row, "2030-01-02", 690), true);
  assert.equal(coversMinute(row, "2030-01-02", 750), false);
  assert.equal(coversMinute(row, "2030-01-03", 700), false);
});

test("saved preference windows are summarised per day, merged only when touching, and malformed rows are ignored", () => {
  assert.deepEqual(summarizePreferenceWindows(undefined), []);
  assert.deepEqual(summarizePreferenceWindows([]), []);
  assert.deepEqual(
    summarizePreferenceWindows([
      { day_of_week: 3, time_slot: "12-15" },
      { day_of_week: 1, time_slot: "9-12" },
      { day_of_week: 1, time_slot: "6-9" },
      { day_of_week: 1, time_slot: "18-21" },
      { day_of_week: 0, time_slot: "21-24" },
      { day_of_week: 9, time_slot: "6-9" },
      { day_of_week: 2, time_slot: "bad" },
      { day_of_week: 2, time_slot: "9-6" },
      null,
    ]),
    [
      { day: "Sunday", windows: ["9 PM–12 AM"] },
      { day: "Monday", windows: ["6 AM–12 PM", "6 PM–9 PM"] },
      { day: "Wednesday", windows: ["12 PM–3 PM"] },
    ],
  );
});
test("summarising never mutates the supplied preferences", () => {
  const input = [
    { day_of_week: 1, time_slot: "9-12" },
    { day_of_week: 1, time_slot: "6-9" },
  ];
  const before = JSON.stringify(input);
  summarizePreferenceWindows(input);
  assert.equal(JSON.stringify(input), before);
});

// learnerCellStatus: every branch, in the SAME priority order the grid's own
// colour ternary uses, so the text shown can never disagree with the colour.
test("selected always wins, regardless of every other flag", () => {
  assert.equal(
    status({
      isSelected: true,
      isPast: true,
      isLearnerClass: true,
      isAffected: true,
      isTentative: true,
      isLearnerBlocked: true,
      hasEligibleSlot: true,
    }),
    "Selected",
  );
});
test("past beats every later flag except selected", () => {
  assert.equal(
    status({ isPast: true, isLearnerClass: true, isAffected: true }),
    "This time has already passed",
  );
});
test("a real eligible slot is reported as available", () => {
  assert.equal(
    status({ hasEligibleSlot: true }),
    "Available for this instructor at this time",
  );
});
test("an eligible slot inside the learner's preferred hours says so", () => {
  assert.equal(
    status({ hasEligibleSlot: true, isPreferred: true }),
    "Available — within the learner's preferred hours. Select to reallocate here.",
  );
});
test("an eligible slot that IS the affected class's own time names that explicitly, even though isAffected is also true", () => {
  assert.equal(
    status({
      hasEligibleSlot: true,
      isAffected: true,
      isSameAsAffected: true,
    }),
    "Available — keep the affected class at this time with the selected instructor",
  );
});
test("the learner's own other class is reported as unavailable, not a generic status", () => {
  assert.equal(
    status({ isLearnerClass: true }),
    "The learner already has another class at this time — unavailable",
  );
});
test("the affected class's own time, with no eligible slot offered there, is informational only", () => {
  assert.equal(
    status({ isAffected: true }),
    "This is the affected class being reallocated",
  );
});
test("a tentative hold is reported distinctly from a confirmed booking", () => {
  assert.equal(
    status({ isTentative: true }),
    "A tentative hold exists at this time — unavailable",
  );
});
test("the learner's own marked-unavailable time is reported distinctly", () => {
  assert.equal(
    status({ isLearnerBlocked: true }),
    "The learner has marked this time unavailable",
  );
});
test("inside the preferred window but not offered, before an instructor is chosen, invites picking one", () => {
  assert.equal(
    status({ isPreferred: true, hasInstructorSelected: false }),
    "Within the learner's preferred hours — select an instructor to see availability here",
  );
});
test("inside the preferred window but not offered, with an instructor chosen, names that instructor's gap", () => {
  assert.equal(
    status({ isPreferred: true, hasInstructorSelected: true }),
    "Within the learner's preferred hours, but the selected instructor does not have this exact start available",
  );
});
test("outside every preferred window and not offered is the plain fallback", () => {
  assert.equal(status(), "Outside the learner's preferred hours — not offered");
});
test("an eligible slot can never be silently downgraded by a flag that should not coexist with it (defence in depth)", () => {
  // excludeLearnerConflicts already guarantees hasEligibleSlot and
  // isLearnerClass/isTentative/isLearnerBlocked never coexist in practice;
  // this only proves the priority order itself still prefers the slot if it
  // somehow did, since a real but unreported slot must never read as unusable.
  assert.equal(
    status({ hasEligibleSlot: true, isLearnerClass: true }),
    "Available for this instructor at this time",
  );
  assert.equal(
    status({ hasEligibleSlot: true, isTentative: true }),
    "Available for this instructor at this time",
  );
  assert.equal(
    status({ hasEligibleSlot: true, isLearnerBlocked: true }),
    "Available for this instructor at this time",
  );
});
