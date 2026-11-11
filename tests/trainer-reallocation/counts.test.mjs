import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
  entryPoints: [
    fileURLToPath(
      new URL("../../src/lib/trainer-reallocation/queue.ts", import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const {
  countCoverageLearners,
  countReallocatedRecords,
  reallocatedRecords,
  coverageQueueRows,
  coverageViewRows,
  inCoverageView,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const views = ["affected", "pending", "reallocated", "no_replacement"];
const available = {
  candidates: [{ id: "eligible", slots: [{}] }],
  marketSearchComplete: true,
  stage: 3,
};
const none = {
  candidates: [],
  marketSearchComplete: true,
  stage: "service-area",
};
const incomplete = { ...none, marketSearchComplete: false };
// A broad search LISTS instructors who cannot take the class (no slots).
const listedOnly = {
  candidates: [
    { id: "busy", slots: [], unassignableReasons: ["Approved leave"] },
  ],
  marketSearchComplete: true,
  stage: "service-area",
};
const learner = (id, overrides = {}) => ({
  learner: { id },
  coverageStatus: "pending",
  ...overrides,
  schedules: (overrides.schedules ?? [{ id: 1 }, { id: 2 }]).map((s) => ({
    status: "booked",
    ...s,
  })),
});
const context = (learners, cases = []) => ({
  instructor: { id_instructor: "source" },
  learners,
  cases,
});
const eligibleSearches = (contexts) =>
  new Map(
    contexts.flatMap((c) =>
      c.learners.flatMap((l) => l.schedules.map((s) => [s.id, available])),
    ),
  );
const counts = (contexts, searches = eligibleSearches(contexts)) => {
  const rows = coverageQueueRows(contexts, searches);
  return views.map((view) => countCoverageLearners(rows, view));
};
const escalation = (schedule_id, status = "no_replacement") => ({
  schedule_id,
  status,
  escalation_reason: "no_replacement:no_available_slot",
  no_replacement: true,
});

test("empty categories show zero, not missing counts", () => {
  assert.deepEqual(counts([]), [0, 0, 0, 0]);
});
test("counts learners, not classes; mixed Pending and No Replacement membership uses different classes", () => {
  const data = context(
    [learner("pending"), learner("done", { coverageStatus: "reallocated" })],
    [escalation(1, "expired")],
  );
  assert.deepEqual(
    counts(
      [data],
      new Map([
        [1, none],
        [2, available],
      ]),
    ),
    [2, 1, 1, 1],
  );
});
test("zero eligible instructors excludes every affected class from Pending", () => {
  const data = context([learner("no-match")]);
  const searches = new Map([
    [1, none],
    [2, none],
  ]);
  assert.deepEqual(counts([data], searches), [1, 0, 0, 1]);
  assert.deepEqual(
    coverageViewRows(coverageQueueRows([data], searches), "pending"),
    [],
  );
});
test("mixed class results are partitioned in lists, selectors and counts without mutating the source", () => {
  const data = context(
    [learner("mixed", { reallocationStatus: "No Replacement" })],
    [escalation(1)],
  );
  const rows = coverageQueueRows(
    [data],
    new Map([
      [1, none],
      [2, available],
    ]),
  );
  assert.deepEqual(
    coverageViewRows(rows, "pending")[0].item.schedules.map((s) => s.id),
    [2],
  );
  assert.deepEqual(
    coverageViewRows(rows, "no_replacement")[0].item.schedules.map((s) => s.id),
    [1],
  );
  assert.deepEqual(coverageViewRows(rows, "pending")[0].cases, []);
  assert.equal(countCoverageLearners(rows, "pending"), 1);
  assert.equal(countCoverageLearners(rows, "no_replacement"), 1);
  assert.deepEqual(
    data.learners[0].schedules.map((s) => s.id),
    [1, 2],
  );
});
test("instructors who are only listed (no assignable slot) do not make a class Pending", () => {
  const data = context([learner("busy-only", { schedules: [{ id: 1 }] })]);
  assert.deepEqual(counts([data], new Map([[1, listedOnly]])), [1, 0, 0, 1]);
  const mixed = {
    ...listedOnly,
    candidates: [
      ...listedOnly.candidates,
      { id: "ok", slots: [{}], inServiceArea: true },
    ],
  };
  assert.deepEqual(counts([data], new Map([[1, mixed]])), [1, 1, 0, 0]);
});
test("No Replacement Found tracks 'no NEARBY assignable instructor': a far-only class is also Pending, a nearby one is not", () => {
  const data = context([learner("far-only", { schedules: [{ id: 1 }] })]);
  const far = {
    ...listedOnly,
    candidates: [
      { id: "far", slots: [{}], inServiceArea: false, radiusKm: null },
    ],
  };
  assert.deepEqual(counts([data], new Map([[1, far]])), [1, 1, 0, 1]);
  const radius = {
    ...listedOnly,
    candidates: [{ id: "r", slots: [{}], radiusKm: 5 }],
  };
  assert.deepEqual(counts([data], new Map([[1, radius]])), [1, 1, 0, 0]);
  const area = {
    ...listedOnly,
    candidates: [{ id: "a", slots: [{}], inServiceArea: true }],
  };
  assert.deepEqual(counts([data], new Map([[1, area]])), [1, 1, 0, 0]);
  // A nearby instructor with no slot is not a nearby replacement.
  const nearBusy = {
    ...listedOnly,
    candidates: [{ id: "n", slots: [], inServiceArea: true, radiusKm: 3 }],
  };
  assert.deepEqual(counts([data], new Map([[1, nearBusy]])), [1, 0, 0, 1]);
  // No proximity evidence at all (older server) is never proof of "far".
  const unknown = { ...listedOnly, candidates: [{ id: "u", slots: [{}] }] };
  assert.deepEqual(counts([data], new Map([[1, unknown]])), [1, 1, 0, 0]);
  // Incomplete searches are never evidence of "no nearby".
  const incomplete = { ...far, marketSearchComplete: false };
  assert.deepEqual(counts([data], new Map([[1, incomplete]])), [1, 0, 0, 0]);
});
test("unknown, failed and incomplete searches are not assumed to have eligible instructors or zero matches", () => {
  const data = context([learner("unknown")]);
  for (const searches of [
    new Map(),
    new Map([
      [1, incomplete],
      [2, incomplete],
    ]),
  ])
    assert.deepEqual(counts([data], searches), [1, 0, 0, 0]);
});
test("partial four-class results preserve every record and expose the unchecked class", () => {
  const data = context([
    learner("four", { schedules: [1, 2, 3, 4].map((id) => ({ id })) }),
  ]);
  const searches = new Map([1, 2, 3].map((id) => [id, available]));
  const rows = coverageQueueRows([data], searches);
  const pending = coverageViewRows(rows, "pending")[0];
  assert.deepEqual(
    pending.item.schedules.map((s) => s.id),
    [1, 2, 3],
  );
  assert.deepEqual(
    pending.allSchedules.map((s) => s.id),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    pending.unverifiedSchedules.map((s) => s.id),
    [4],
  );
  assert.deepEqual(pending.noReplacementSchedules, []);
  searches.set(4, available);
  const refreshed = coverageViewRows(
    coverageQueueRows([data], searches),
    "pending",
  )[0];
  assert.equal(refreshed.item.schedules.length, 4);
  assert.deepEqual(refreshed.unverifiedSchedules, []);
});
test("a mixed queue retains the full affected list and all per-class statuses", () => {
  const rows = coverageQueueRows(
    [context([learner("mixed")])],
    new Map([
      [1, none],
      [2, available],
    ]),
  );
  for (const view of ["pending", "no_replacement"]) {
    const row = coverageViewRows(rows, view)[0];
    assert.equal(row.item.schedules.length, 1);
    assert.deepEqual(
      row.allSchedules.map((s) => s.id),
      [1, 2],
    );
    assert.deepEqual(
      row.pendingSchedules.map((s) => s.id),
      [2],
    );
    assert.deepEqual(
      row.noReplacementSchedules.map((s) => s.id),
      [1],
    );
    assert.deepEqual(row.unverifiedSchedules, []);
  }
});
test("incomplete positive payloads are unverified, and completed reassignments are not unchecked", () => {
  const data = context([learner("unchecked")]);
  const rows = coverageQueueRows(
    [data],
    new Map([[1, { ...available, marketSearchComplete: false }]]),
  );
  assert.equal(rows[0].pendingSchedules.length, 0);
  assert.deepEqual(
    rows[0].unverifiedSchedules.map((s) => s.id),
    [1, 2],
  );
  const completed = coverageQueueRows([
    context([learner("done", { coverageStatus: "reallocated" })]),
  ]);
  assert.deepEqual(completed[0].unverifiedSchedules, []);
});
test("an explicitly failed refresh cannot present a historical no-match case as verified", () => {
  const rows = coverageQueueRows(
    [context([learner("failed")], [escalation(1)])],
    new Map([
      [1, null],
      [2, available],
    ]),
  );
  assert.deepEqual(
    rows[0].allSchedules.map((s) => s.id),
    [1, 2],
  );
  assert.deepEqual(
    rows[0].unverifiedSchedules.map((s) => s.id),
    [1],
  );
  assert.deepEqual(rows[0].noReplacementSchedules, []);
  assert.deepEqual(
    rows[0].pendingSchedules.map((s) => s.id),
    [2],
  );
});
test("saved open no-match evidence is class-specific, not a learner-wide fallback", () => {
  const data = context(
    [learner("mixed", { reallocationStatus: "No Replacement" })],
    [escalation(1)],
  );
  assert.deepEqual(counts([data], new Map()), [1, 0, 0, 1]);
  const rows = coverageQueueRows([data]);
  assert.deepEqual(
    coverageViewRows(rows, "no_replacement")[0].item.schedules.map((s) => s.id),
    [1],
  );
});
test("fresh eligible search supersedes historical no-match evidence; zero results move the class back", () => {
  const data = context(
    [learner("person", { schedules: [{ id: 1 }] })],
    [escalation(1)],
  );
  assert.deepEqual(counts([data], new Map([[1, available]])), [1, 1, 0, 0]);
  assert.deepEqual(counts([data], new Map([[1, none]])), [1, 0, 0, 1]);
});
test("resolved historical cases and learner aggregates cannot classify an unchecked class as No Replacement", () => {
  const data = context(
    [learner("person", { reallocationStatus: "No Replacement" })],
    [escalation(1, "reallocated")],
  );
  assert.deepEqual(counts([data], new Map()), [1, 0, 0, 0]);
});
test("an existing assignment awaiting acceptance preserves Pending without another replacement search", () => {
  const data = context(
    [learner("waiting", { unconfirmedScheduleIds: [1, 2] })],
    [escalation(1)],
  );
  assert.deepEqual(counts([data]), [1, 1, 0, 0]);
});
test("unscheduled learners stay excluded using the existing list projection", () => {
  assert.deepEqual(
    counts([context([learner("unscheduled", { schedules: [] })])]),
    [0, 0, 0, 0],
  );
});
test("one learner under multiple original instructors counts once without merging their rows", () => {
  const a = context([learner("shared")]);
  const b = {
    ...context([learner("shared")]),
    instructor: { id_instructor: "other" },
  };
  const rows = coverageQueueRows([a, b], eligibleSearches([a, b]));
  assert.equal(rows.length, 2);
  assert.deepEqual(counts([a, b]), [1, 1, 0, 0]);
});
test("each category deduplicates independently and instructor scope remains intact", () => {
  const a = context([learner("shared")]);
  const b = context([
    learner("shared", { coverageStatus: "reallocated" }),
    learner("other"),
  ]);
  assert.deepEqual(counts([a, b]), [2, 2, 1, 0]);
  assert.deepEqual(counts([a]), [1, 1, 0, 0]);
  assert.deepEqual(counts([b]), [2, 1, 1, 0]);
});
test("counts follow refreshed completion and the same predicate as each section", () => {
  const data = context([learner("person")]);
  assert.deepEqual(counts([data]), [1, 1, 0, 0]);
  data.learners[0].coverageStatus = "reallocated";
  assert.deepEqual(counts([data]), [1, 0, 1, 0]);
  const rows = coverageQueueRows([data], eligibleSearches([data]));
  for (const view of views)
    assert.equal(
      countCoverageLearners(rows, view),
      rows.filter((row) => inCoverageView(row, view)).length,
    );
});

// ---- Class-level Reallocated records --------------------------------------
const done = (scheduleId, over = {}) => ({
  audit_id: `audit-${scheduleId}`,
  original_instructor_id: "source",
  learner_id: "L",
  schedule_id: scheduleId,
  new_instructor_id: "new",
  new_instructor_name: "Replacement",
  reassigned_at: `2030-01-0${scheduleId}T00:00:00Z`,
  awaiting_acceptance: false,
  schedule: { id: scheduleId, status: "booked", instructor_id: "new" },
  ...over,
});
// A learner with five affected classes, of which `n` have been reallocated.
const fiveClasses = (n, extras = {}) => {
  const all = [1, 2, 3, 4, 5];
  const remaining = all.slice(n).map((id) => ({ id }));
  return context([
    learner("L", {
      coverageStatus: remaining.length ? "pending" : "reallocated",
      schedules: remaining.length
        ? remaining
        : all.map((id) => ({ id, instructor_id: "new" })),
      reallocatedClasses: all.slice(0, n).map((id) => done(id)),
      ...extras,
    }),
  ]);
};
test("one reallocated class becomes one record while the learner keeps the other classes in Pending", () => {
  const contexts = [fiveClasses(1)];
  const rows = coverageQueueRows(contexts, eligibleSearches(contexts));
  assert.equal(countReallocatedRecords(rows), 1);
  assert.deepEqual(
    reallocatedRecords(rows).map((r) => r.record.schedule_id),
    [1],
  );
  const pending = coverageViewRows(rows, "pending");
  assert.equal(pending.length, 1);
  assert.deepEqual(
    pending[0].item.schedules.map((s) => s.id),
    [2, 3, 4, 5],
  );
  // The learner is still ONE pending request, not one per class.
  assert.equal(countCoverageLearners(rows, "pending"), 1);
});
for (const n of [1, 2, 3, 4, 5])
  test(`after ${n} of 5 classes are reallocated there are ${n} separate records and ${5 - n} remaining`, () => {
    const contexts = [fiveClasses(n)];
    const rows = coverageQueueRows(contexts, eligibleSearches(contexts));
    const records = reallocatedRecords(rows);
    assert.equal(records.length, n);
    assert.equal(new Set(records.map((r) => r.record.schedule_id)).size, n);
    assert.equal(countReallocatedRecords(rows), n);
    const pending = coverageViewRows(rows, "pending");
    assert.equal(pending.length, n === 5 ? 0 : 1);
    if (n < 5) assert.equal(pending[0].item.schedules.length, 5 - n);
    // Every record keeps its own audit id and class.
    for (const r of records) {
      assert.equal(r.record.audit_id, `audit-${r.record.schedule_id}`);
      assert.equal(r.learner.id, "L");
    }
  });
test("records are newest-first and never duplicated across repeated rows", () => {
  const contexts = [fiveClasses(3)];
  contexts.push(structuredClone(contexts[0]));
  const rows = coverageQueueRows(contexts, eligibleSearches(contexts));
  assert.deepEqual(
    reallocatedRecords(rows).map((r) => r.record.schedule_id),
    [3, 2, 1],
  );
});
test("a replacement still awaiting confirmation is not a completed record", () => {
  const contexts = [
    fiveClasses(2, {
      reallocatedClasses: [done(1), done(2, { awaiting_acceptance: true })],
    }),
  ];
  const rows = coverageQueueRows(contexts, eligibleSearches(contexts));
  assert.deepEqual(
    reallocatedRecords(rows).map((r) => r.record.schedule_id),
    [1],
  );
});
test("a reassigned class that is no longer upcoming is history, not a record", () => {
  const contexts = [
    fiveClasses(2, {
      reallocatedClasses: [
        done(1),
        done(2, { schedule: { id: 2, status: "completed" } }),
      ],
    }),
  ];
  const rows = coverageQueueRows(contexts, eligibleSearches(contexts));
  assert.deepEqual(
    reallocatedRecords(rows).map((r) => r.record.schedule_id),
    [1],
  );
});
test("reallocating a class does not change learner-level Pending/No Replacement membership of the rest", () => {
  const contexts = [fiveClasses(2)];
  const searches = eligibleSearches(contexts);
  searches.set(5, none);
  const rows = coverageQueueRows(contexts, searches);
  assert.equal(countCoverageLearners(rows, "pending"), 1);
  assert.equal(countCoverageLearners(rows, "no_replacement"), 1);
  assert.equal(countReallocatedRecords(rows), 2);
  assert.deepEqual(
    coverageViewRows(rows, "pending")[0].item.schedules.map((s) => s.id),
    [3, 4],
  );
  assert.deepEqual(
    coverageViewRows(rows, "no_replacement")[0].item.schedules.map((s) => s.id),
    [5],
  );
});
