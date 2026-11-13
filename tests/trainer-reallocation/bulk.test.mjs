/* eslint-env es2020 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import {
  context,
  ids,
  learner as learnerFixture,
  now,
  schedule as scheduleFixture,
} from "./fixtures.mjs";
const learner = (id) => ({ ...structuredClone(learnerFixture), id });
const schedule = (patch) => ({ ...structuredClone(scheduleFixture), ...patch });

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const output = await build({
  entryPoints: ["src/lib/trainer-reallocation/bulk.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const bulk = await import(
  `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);
const { affectedLearners, buildCoverageProgress, findReplacements } =
  await import(
    `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
  );
function cohort() {
  const c = context();
  const learners = [
    learner(ids.learner),
    learner("learner-b"),
    learner("learner-c"),
  ];
  const schedules = [
    schedule({ id: 100 }),
    schedule({ id: 101, date: "2030-01-04" }),
    schedule({ id: 102, learner_id: "learner-b", date: "2030-01-05" }),
    schedule({ id: 103, learner_id: "learner-c", date: "2030-01-06" }),
  ];
  return affectedLearners(
    {
      instructor: c.instructors[0],
      learners,
      schedules,
      leaves: [],
      history: [],
      cases: [],
    },
    now,
  );
}
const sources = () => bulk.bulkSources([cohort()], ids.source);
const choice = {
  instructorId: ids.candidate,
  instructorName: "Selected eligible trainer",
  slot: {
    date: "2030-01-03",
    start_time: "09:00",
    end_time: "10:00",
    preferred: true,
  },
};
const result = (options = [choice]) => ({
  candidates: options.map((c) => ({
    id: c.instructorId,
    name: c.instructorName,
    slots: [c.slot],
  })),
  marketSearchComplete: true,
  stage: "service-area",
});
const draft = (source = sources()[0]) => ({
  ...bulk.newBulkDraft(source),
  choice: structuredClone(choice),
  suggestion: structuredClone(choice),
  reason: "Trainer unavailable",
  reviewed: true,
  selected: true,
});
const validate = (
  d,
  search = { data: result(), fetching: false },
  ready = true,
) => bulk.bulkValidation(d, search, ready);

test("one unavailable trainer produces all four class rows for three learners with stable scoped identities", () => {
  const rows = sources();
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map((s) => s.learnerId)).size, 3);
  assert.equal(new Set(rows.map((s) => s.key)).size, 4);
  assert.equal(bulk.bulkSources([cohort()], "other-source").length, 0);
});
test("canonical Phase 1 discovery excludes paused, unpaid/locked, started, tentative and disabled-learner rows", () => {
  for (const patch of [
    { status: "paused" },
    { status: "pending_payment" },
    { payment_locked: true },
    { pause_reason: "payment" },
    { started_at: "2030-01-01T00:00:00Z" },
    { isTentative: true },
  ]) {
    const c = context();
    const response = affectedLearners(
      {
        instructor: c.instructors[0],
        learners: [c.learner],
        schedules: [{ ...c.schedule, ...patch }],
        leaves: [],
        history: [],
      },
      now,
    );
    assert.equal(bulk.bulkSources([response], ids.source).length, 0);
  }
  const c = context();
  const disabled = affectedLearners(
    {
      instructor: c.instructors[0],
      learners: [{ ...c.learner, enabled: false }],
      schedules: [c.schedule],
      leaves: [],
      history: [],
    },
    now,
  );
  assert.equal(bulk.bulkSources([disabled], ids.source).length, 0);
});
test("suggestions retain existing matcher candidate ranking and exact returned intervals", () => {
  const c = context();
  const ranked = findReplacements(c, now);
  assert(ranked.candidates.length);
  const suggestion = bulk.bestBulkSuggestion(ranked);
  assert.equal(suggestion.instructorId, ranked.candidates[0].id);
  assert(
    ranked.candidates[0].slots.some((s) =>
      bulk.sameBulkSlot(s, suggestion.slot),
    ),
  );
  const second = { ...choice, instructorId: "ranked-second" };
  assert.equal(
    bulk.bestBulkSuggestion(result([second, choice])).instructorId,
    "ranked-second",
  );
});
test("zero, failed/incomplete search never invents a suggestion", () => {
  assert.equal(bulk.bestBulkSuggestion(undefined), null);
  assert.equal(bulk.bestBulkSuggestion(result([])), null);
  assert.equal(
    bulk.bestBulkSuggestion({ ...result(), marketSearchComplete: false }),
    null,
  );
});
for (const [name, patch] of [
  ["reason missing", { reason: "" }],
  ["oversized reason", { reason: "x".repeat(481) }],
  ["not active", { active: false }],
  ["failed requires refresh", { needsRefresh: true }],
  ["already saved", { outcome: "succeeded" }],
  ["missing selection", { choice: null }],
])
  test(`invalid selection is blocked: ${name}`, () => {
    assert(validate({ ...draft(), ...patch }));
  });
test("ordinary bulk override requires a currently ranked eligible candidate/slot, not the special escalation exception", () => {
  const row = draft();
  assert.equal(validate(row), null);
  assert(validate(row, { data: result([]), fetching: false }));
  assert(
    validate(row, {
      data: result([
        {
          ...choice,
          slot: { ...choice.slot, start_time: "12:00", end_time: "13:00" },
        },
      ]),
      fetching: false,
    }),
  );
  assert(
    validate({
      ...row,
      source: {
        ...row.source,
        escalation: {
          id: "case",
          status: "no_replacement",
          escalation_reason: "no_replacement:conflict",
        },
      },
    }),
  );
  assert(
    validate({ ...row, source: { ...row.source, awaitingAcceptance: true } }),
  );
});
for (const search of [
  { fetching: true },
  { fetching: false, error: new Error("Search failed") },
  { fetching: false, data: { ...result(), marketSearchComplete: false } },
])
  test(`loading/error/incomplete options cannot validate a row: ${JSON.stringify(search)}`, () => {
    assert(validate(draft(), search));
  });
test("incomplete discovery blocks submission even if a cached candidate still exists", () => {
  assert(validate(draft(), undefined, false));
});
test("reconciliation preserves independent row choices/reasons/review state across refreshed discovery", () => {
  const rows = sources().map((s, i) => ({
    ...draft(s),
    reason: `Reason ${i}`,
    choice: { ...structuredClone(choice), instructorId: `selected-${i}` },
  }));
  const next = bulk.reconcileBulkDrafts(rows, [cohort()], ids.source);
  assert.deepEqual(
    next.map((r) => [r.choice.instructorId, r.reason, r.reviewed, r.selected]),
    rows.map((r) => [r.choice.instructorId, r.reason, r.reviewed, r.selected]),
  );
});
test("a changed class invalidates only that row's review, retaining the chosen assignment and other rows", () => {
  const rows = sources().map(draft),
    updated = cohort();
  updated.learners[0].schedules[0] = {
    ...updated.learners[0].schedules[0],
    start_time: "11:00:00",
    end_time: "12:00:00",
  };
  const next = bulk.reconcileBulkDrafts(rows, [updated], ids.source);
  assert.equal(next[0].selected, false);
  assert.equal(next[0].reviewed, false);
  assert.deepEqual(next[0].choice, rows[0].choice);
  assert.equal(next[1].selected, true);
  assert.equal(next[1].reason, rows[1].reason);
});
test("disappearance is not fabricated success, while known successful rows survive refresh", () => {
  const rows = [
    draft(),
    { ...draft(sources()[1]), outcome: "succeeded", selected: false },
  ];
  const next = bulk.reconcileBulkDrafts(rows, [], ids.source);
  assert.equal(next[0].outcome, "idle");
  assert.equal(next[0].active, false);
  assert.equal(next[1].outcome, "succeeded");
});
test("ambiguous failures reconcile only exact audited learner/source/class/trainer/slot evidence", () => {
  const row = { ...draft(), outcome: "failed", needsRefresh: true };
  const c = cohort();
  const proof = {
    audit_id: "existing-audit",
    original_instructor_id: ids.source,
    learner_id: row.source.learnerId,
    schedule_id: row.source.schedule.id,
    new_instructor_id: choice.instructorId,
    awaiting_acceptance: false,
    schedule: {
      ...row.source.schedule,
      instructor_id: choice.instructorId,
      ...choice.slot,
    },
  };
  c.learners[0].reallocatedClasses = [proof];
  let next = bulk.reconcileBulkDrafts([row], [c], ids.source);
  assert.equal(next[0].outcome, "succeeded");
  assert.equal(next[0].selected, false);
  for (const patch of [
    { new_instructor_id: "wrong" },
    { audit_id: "" },
    { learner_id: "other" },
    { awaiting_acceptance: true },
    {
      schedule: {
        ...proof.schedule,
        start_time: "12:00:00",
        end_time: "13:00:00",
      },
    },
  ]) {
    c.learners[0].reallocatedClasses = [{ ...proof, ...patch }];
    next = bulk.reconcileBulkDrafts([row], [c], ids.source);
    assert.equal(next[0].outcome, "failed");
  }
});
test("multiple independent commits: first success, conflict failure, later success; per-row outcomes/summary stay accurate", async () => {
  const rows = sources().slice(0, 3).map(draft),
    calls = [];
  await bulk.executeBulkAssignments(rows, {
    stop: () => false,
    saved: () => {},
    commit: async (r) => {
      calls.push(r.source.schedule.id);
      if (calls.length === 2)
        throw new Error("Slot conflict: trainer became unavailable");
      return { status: "reallocated" };
    },
    result: (key, outcome, error, savedStatus) => {
      const row = rows.find((d) => d.source.key === key);
      Object.assign(row, {
        outcome,
        error,
        savedStatus,
        ...(outcome === "succeeded" ? { selected: false } : {}),
      });
    },
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(
    rows.map((r) => r.outcome),
    ["succeeded", "failed", "succeeded"],
  );
  assert.match(rows[1].error, /Slot conflict/);
  assert.deepEqual(bulk.bulkSummary(rows), {
    total: 3,
    learners: 2,
    completed: 2,
    failed: 1,
    pending: 0,
    selected: 1,
  });
});
test("saved rows are never retried and unreviewed/unselected/missing-reason/duplicate classes are not submitted", async () => {
  const a = draft(),
    b = draft(sources()[1]),
    seen = [];
  await bulk.executeBulkAssignments(
    [
      { ...a, outcome: "succeeded" },
      { ...b, reviewed: false },
      { ...b, selected: false },
      { ...b, reason: "" },
      b,
      b,
    ],
    {
      stop: () => false,
      saved: () => {},
      result: () => {},
      commit: async (r) => {
        seen.push(r.source.schedule.id);
        return {};
      },
    },
  );
  assert.deepEqual(seen, [b.source.schedule.id]);
});
test("reviewed plan is frozen: later candidate/slot changes cannot silently substitute another trainer", async () => {
  const rows = sources().slice(0, 2).map(draft),
    seen = [];
  await bulk.executeBulkAssignments(rows, {
    stop: () => false,
    saved: () => {},
    result: () => {},
    commit: async (r) => {
      seen.push(structuredClone(r.choice));
      rows[1].choice.instructorId = "changed-after-review";
      rows[1].choice.slot.start_time = "15:00";
      return {};
    },
  });
  assert.equal(seen[1].instructorId, choice.instructorId);
  assert.equal(seen[1].slot.start_time, "09:00");
});
test("post-commit refresh failure never changes a committed success into a failure", async () => {
  const outcomes = [];
  await bulk.executeBulkAssignments([draft()], {
    stop: () => false,
    commit: async () => ({ status: "reallocated" }),
    result: (_key, outcome) => outcomes.push(outcome),
    saved: () => {
      throw new Error("refresh failed");
    },
  });
  assert.deepEqual(outcomes, ["submitting", "succeeded"]);
});
test("stop/unmount leaves unsubmitted rows untouched after the current successful class", async () => {
  let stop = false;
  const seen = [];
  await bulk.executeBulkAssignments(sources().map(draft), {
    stop: () => stop,
    commit: async (r) => {
      seen.push(r.source.key);
      return {};
    },
    result: () => {},
    saved: () => {
      stop = true;
    },
  });
  assert.equal(seen.length, 1);
});
test("server permission rejection stops further attempts without pretending other rows succeeded", async () => {
  let calls = 0;
  const results = [];
  await bulk.executeBulkAssignments(sources().map(draft), {
    stop: () => false,
    saved: () => {},
    commit: async () => {
      calls++;
      throw new Error("Trainer Coverage permission required");
    },
    result: (_k, s) => results.push(s),
  });
  assert.equal(calls, 1);
  assert.deepEqual(results, ["submitting", "failed"]);
});
test("existing canonical progress, not successful-row counts, controls multi-class learner completion", () => {
  const affected = cohort(),
    l = affected.learners[0].learner;
  const proof = (s) => ({
    audit_id: `audit-${s.id}`,
    original_instructor_id: ids.source,
    learner_id: l.id,
    schedule_id: s.id,
    new_instructor_id: ids.candidate,
    new_instructor_name: "Replacement",
    reassigned_at: now.toISOString(),
    awaiting_acceptance: false,
    schedule: { ...s, instructor_id: ids.candidate },
  });
  const classes = affected.learners[0].schedules;
  const remaining = {
    ...affected,
    learners: affected.learners.map((r) =>
      r.learner.id === l.id ? { ...r, schedules: r.schedules.slice(1) } : r,
    ),
  };
  const partial = buildCoverageProgress(
    remaining,
    { learners: [l], reassignments: [proof(classes[0])] },
    now,
  );
  assert.equal(
    partial.learners.find((r) => r.learner.id === l.id).coverageStatus,
    "pending",
  );
  const complete = buildCoverageProgress(
    {
      ...affected,
      learners: affected.learners.filter((r) => r.learner.id !== l.id),
    },
    { learners: [l], reassignments: classes.map(proof) },
    now,
  );
  assert.equal(
    complete.learners.find((r) => r.learner.id === l.id).coverageStatus,
    "reallocated",
  );
});
