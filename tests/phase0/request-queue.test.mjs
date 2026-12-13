import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
const helper = { exports: {} };
new Function(
  "module",
  "exports",
  ts.transpileModule(readFileSync("src/lib/scheduling-requests.ts", "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText,
)(helper, helper.exports);
const { filterUnfulfilledSchedulingRequests, withScheduleProgress } =
  helper.exports;
const source = ts.createSourceFile(
  "preferences.ts",
  readFileSync("src/queries/preferences.ts", "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
function query(name) {
  let expression;
  function find(n) {
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) {
      function inner(p) {
        if (ts.isPropertyAssignment(p) && p.name.getText(source) === "queryFn")
          expression = p.initializer.getText(source);
        ts.forEachChild(p, inner);
      }
      inner(n);
    }
    ts.forEachChild(n, find);
  }
  find(source);
  assert.ok(expression);
  return ts
    .transpileModule(`(${expression})`, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.None,
      },
    })
    .outputText.trim()
    .replace(/;$/, "");
}
const request = {
  id: "request",
  learner_id: "learner",
  enrollment_id: "actual",
  type: "new",
  lesson_ids: ["virtual-lesson-1"],
  created_at: "2035-06-02T00:00:00Z",
};
const scheduled = {
  learner_id: "learner",
  enrollment_id: "actual",
  lesson_id: null,
  status: "completed",
  isTentative: false,
  created_at: "2035-06-02T01:00:00Z",
};
function client(req, rows) {
  return {
    from: (name) => {
      let data = name === "reschedule_requests" ? [req] : rows;
      const q = {
        select: () => q,
        eq: () => q,
        order: () => q,
        range: () => q,
        in: (col, values) => {
          if (col === "status")
            data = data.filter((r) => values.includes(r.status));
          return q;
        },
        or: () => {
          data = data.filter((r) => r.isTentative !== true);
          return q;
        },
        then: (resolve) => Promise.resolve(resolve({ data, error: null })),
      };
      return q;
    },
  };
}
for (const name of ["useSchedulingRequests", "useInfiniteSchedulingRequests"]) {
  const factory = new Function(
    "supabase",
    "console",
    "filterUnfulfilledSchedulingRequests",
    "withScheduleProgress",
    `return ${query(name)}`,
  );
  async function run(req, rows) {
    const result = await factory(
      client(req, rows),
      { error() {} },
      filterUnfulfilledSchedulingRequests,
      withScheduleProgress,
    )({
      pageParam: 0,
    });
    return Array.isArray(result) ? result : result.data;
  }
  // enrollment_id is no longer consulted at all when checking fulfillment:
  // verified live (2026-11) that a real request's enrollment_id can itself
  // be stale (a second/duplicate enrollment row for the same learner+course
  // existed, and every one of the learner's real classes was filed under
  // THAT one instead) -- so a schedule under a *different* enrollment_id is
  // exactly the case that must still count. The exact lesson_id match (or,
  // for virtual lessons, the recent-class count) is the real guarantee.
  test(`${name}: a schedule under a different enrollment_id still fulfills the request`, async () => {
    assert.equal(
      (await run(request, [{ ...scheduled, enrollment_id: "other-course" }]))
        .length,
      0,
    );
  });
  test(`${name}: missed/cancelled/tentative classes cannot fulfill the queue`, async () => {
    for (const row of [
      { ...scheduled, status: "missed" },
      { ...scheduled, status: "cancelled" },
      { ...scheduled, isTentative: true },
    ])
      assert.equal((await run(request, [row])).length, 1);
  });
  // A request with no enrollment_id (e.g. every row the one-time
  // 20261006000000_recover_missing_new_scheduling_requests.sql backfill
  // created, which never set it) used to stay "ambiguous" and visible
  // forever, however many real classes the learner had since been
  // scheduled for. Verified against live production data (2026-11): 66 of
  // 74 "Learners Needing Schedule" rows had null enrollment_id, most
  // already fully scheduled. It now falls back to the learner's schedules
  // across every enrollment -- the exact lesson_id match is what actually
  // proves fulfillment, the enrollment key was only ever a first-pass
  // narrowing.
  test(`${name}: no enrollment_id falls back to the learner's schedules across every enrollment`, async () => {
    assert.equal(
      (await run({ ...request, enrollment_id: null }, [scheduled])).length,
      0,
    );
    // A virtual-lesson request is fulfilled by having enough recent
    // qualifying classes at all -- a real (non-null) lesson_id counts too,
    // not just a null one (see the dedicated virtual-fulfillment test below).
    assert.equal(
      (
        await run({ ...request, enrollment_id: null }, [
          { ...scheduled, lesson_id: "unrelated-lesson" },
        ])
      ).length,
      0,
    );
    assert.equal(
      (await run({ ...request, enrollment_id: null }, [])).length,
      1,
    );
  });
  test(`${name}: legitimate fulfilled requests and explicit reschedules retain existing behavior`, async () => {
    assert.equal((await run(request, [scheduled])).length, 0);
    assert.equal(
      (await run({ ...request, type: "reschedule" }, [scheduled])).length,
      1,
    );
  });
}
