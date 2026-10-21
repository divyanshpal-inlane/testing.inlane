// Pure TS-level unit tests for the shared stuck/SLA selectors. The real
// six-condition/SLA computation lives in SQL (tests/trainer-reallocation/
// stuck-sla-db.mjs, installed-schema); this file only proves the client
// consumes that ONE canonical projection consistently (dashboard count, queue
// membership, breached report) and falls back sanely when it is absent.
import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids } from "./fixtures.mjs";

const {
  affectedLearners,
  coverageQueueRows,
  countCoverageLearners,
  inCoverageView,
  canonicalStuckLearnerIds,
  breachedSlaCases,
} = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);

function stuckProjection(learnerIds, cases = []) {
  return {
    evaluated_at: "2030-01-01T00:00:00Z",
    policy: {
      stuck_risk_window_hours: 36,
      stuck_no_class_threshold_days: 5,
      reallocation_sla_hours: 24,
      reschedule_search_window_days: 7,
      repeated_reschedule_trigger: 3,
      trainer_caused_miss_trigger: 1,
    },
    learners: learnerIds.map((id) => ({
      learner: { id, name: "Stub" },
      reasons: [{ condition: "A" }],
    })),
    cases,
  };
}
const slaCase = (overrides = {}) => ({
  id: "case-1",
  learner_id: ids.learner,
  learner_name: "Affected Learner",
  schedule_id: ids.candidate,
  previous_instructor_id: ids.source,
  original_instructor_name: "Unavailable",
  current_instructor_id: ids.source,
  current_instructor_name: "Unavailable",
  date: "2030-01-02",
  start_time: "10:00:00",
  end_time: "11:00:00",
  status: "no_replacement",
  opened_at: "2029-12-30T10:00:00Z",
  sla_deadline: "2029-12-31T10:00:00Z",
  open_seconds: 2 * 86400,
  overdue_seconds: 86400,
  sla_breached: true,
  ...overrides,
});

function row(withStuck) {
  const c = context();
  const affected = affectedLearners({
    instructor: c.instructors[0],
    learners: [c.learner],
    schedules: c.schedules,
    leaves: [],
    cases: [],
    history: [],
  });
  return { ...affected, stuck: withStuck };
}

test("canonicalStuckLearnerIds returns null (not empty) when no projection is present, so the caller can fall back", () => {
  assert.equal(canonicalStuckLearnerIds({ stuck: undefined }), null);
  const ids2 = canonicalStuckLearnerIds({
    stuck: stuckProjection([ids.learner]),
  });
  assert.ok(ids2 instanceof Set);
  assert.ok(ids2.has(ids.learner));
});

test("coverageQueueRows uses the canonical projection for Stuck membership when present", () => {
  const stuckCtx = row(stuckProjection([ids.learner]));
  const rows = coverageQueueRows([stuckCtx]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stuck, true);
  assert.ok(inCoverageView(rows[0], "stuck"));
  const notStuckCtx = row(stuckProjection([])); // canonical projection says no-one is stuck
  const rows2 = coverageQueueRows([notStuckCtx]);
  assert.equal(rows2[0].stuck, false);
  assert.equal(inCoverageView(rows2[0], "stuck"), false);
});

test("the canonical projection overrides the legacy case-status predicate: a learner with an open rejected/expired case is NOT forced Stuck if the server says otherwise", () => {
  const c = context();
  const cases = [
    {
      id: "case",
      schedule_id: c.schedule.id,
      status: "expired",
      escalation_reason: "no_replacement:no_available_slot",
      no_replacement: true,
    },
  ];
  const affected = affectedLearners({
    instructor: c.instructors[0],
    learners: [c.learner],
    schedules: c.schedules,
    leaves: [],
    cases,
    history: [],
  });
  const withCanonicalFalse = {
    ...affected,
    cases,
    stuck: stuckProjection([]), // e.g. reactivation already cleared this
  };
  assert.equal(coverageQueueRows([withCanonicalFalse])[0].stuck, false);
  // Without a canonical projection, the legacy fallback still applies -
  // existing behaviour for contexts/fixtures built before this feature.
  const withoutCanonical = { ...affected, cases };
  assert.equal(coverageQueueRows([withoutCanonical])[0].stuck, true);
});

test("Stuck Learners count (dashboard KPI) is the exact same unique-learner count as the queue membership", () => {
  const a = row(stuckProjection([ids.learner]));
  const rows = coverageQueueRows([a]);
  assert.equal(
    countCoverageLearners(rows, "stuck"),
    new Set(
      rows
        .filter((r) => inCoverageView(r, "stuck"))
        .map((r) => r.item.learner.id),
    ).size,
  );
  assert.equal(countCoverageLearners(rows, "stuck"), 1);
});

test("multiple classes for one learner still count as one unique stuck learner", () => {
  const c = context();
  c.schedules.push({ ...c.schedule, id: c.schedule.id + 1 });
  const affected = affectedLearners({
    instructor: c.instructors[0],
    learners: [c.learner],
    schedules: c.schedules,
    leaves: [],
    cases: [],
    history: [],
  });
  const ctx = { ...affected, stuck: stuckProjection([ids.learner]) };
  const rows = coverageQueueRows([ctx]);
  assert.equal(rows.length, 1);
  assert.equal(countCoverageLearners(rows, "stuck"), 1);
  assert.equal(rows[0].item.schedules.length, 2);
});

test("a learner already reallocated never counts as Stuck even if a stale canonical projection still names them", () => {
  const c = row(stuckProjection([ids.learner]));
  c.learners[0].coverageStatus = "reallocated";
  const rows = coverageQueueRows([c]);
  assert.equal(rows[0].stuck, false);
});

test("breachedSlaCases filters to sla_breached only, de-dupes by id, and sorts most overdue first", () => {
  const breachedA = slaCase({ id: "a", overdue_seconds: 3600 });
  const breachedB = slaCase({ id: "b", overdue_seconds: 7200 });
  const withinSla = slaCase({
    id: "c",
    sla_breached: false,
    overdue_seconds: 0,
  });
  const duplicate = slaCase({ id: "a", overdue_seconds: 3600 });
  const contexts = [
    { stuck: stuckProjection([], [breachedA, withinSla]) },
    { stuck: stuckProjection([], [breachedB, duplicate]) },
    { stuck: undefined },
  ];
  const result = breachedSlaCases(contexts);
  assert.deepEqual(
    result.map((c) => c.id),
    ["b", "a"],
  );
});

test("breachedSlaCases is empty when no context has a canonical projection yet", () => {
  assert.deepEqual(breachedSlaCases([{}, { stuck: undefined }]), []);
});

test("breachedSlaCases never includes a resolved case: the canonical SQL projection already excludes resolved/reallocated statuses, and this selector does no independent status filtering of its own", () => {
  // Simulates what the server sends once a case resolves: it simply stops
  // appearing in `stuck.cases` at all (see stuck-sla-db.mjs). The selector
  // must not need a "status" check of its own to get this right.
  const resolvedGoneFromPayload = stuckProjection([], []);
  assert.deepEqual(breachedSlaCases([{ stuck: resolvedGoneFromPayload }]), []);
});
