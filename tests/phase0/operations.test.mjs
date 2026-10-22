import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
const require = createRequire(import.meta.url);
const ts = require("typescript");
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
  entryPoints: ["src/lib/scheduling/operations.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "no-network-client",
      setup(b) {
        b.onResolve({ filter: /supabaseClient$/ }, () => ({
          path: "client",
          namespace: "mock",
        }));
        b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
          contents:
            "export const supabase={rpc:(...args)=>globalThis.__phase0Rpc(...args)};",
        }));
      },
    },
  ],
});
const { applyScheduleChanges, scheduleIdentity, schedulingQueryKeys } =
  await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
  );
const identity = {
  id: 42,
  instructor_id: "source",
  date: "2035-06-01",
  start_time: "09:00:00",
  end_time: "10:00:00",
  status: "booked",
};
test("Ops adapter sends expected identity and catalog/responsibility, not a forged actor", async () => {
  const calls = [];
  globalThis.__phase0Rpc = async (...a) => {
    calls.push(a);
    return { data: [{ id: 42 }], error: null };
  };
  const reason = {
    reasonCode: "trainer_unavailable",
    responsibleParty: "unknown",
    note: "Needs Operations review",
  };
  assert.deepEqual(
    await applyScheduleChanges(
      [{ id: 42, instructor_id: "replacement", expected: identity }],
      reason,
      true,
    ),
    [{ id: 42 }],
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "ops_apply_schedule_changes");
  assert.deepEqual(calls[0][1], {
    p_changes: [{ id: 42, instructor_id: "replacement", expected: identity }],
    p_reason_code: reason.reasonCode,
    p_responsible_party: "unknown",
    p_note: reason.note,
    p_automatic: true,
  });
});
test("missing reason fails before any RPC; server failure is propagated", async () => {
  let called = 0;
  const failure = new Error("slot changed");
  globalThis.__phase0Rpc = async () => {
    called++;
    return { data: null, error: failure };
  };
  await assert.rejects(
    applyScheduleChanges([], { reasonCode: "", responsibleParty: "unknown" }),
    /Select a reason/,
  );
  assert.equal(called, 0);
  await assert.rejects(
    applyScheduleChanges([{ id: 42, expected: identity }], {
      reasonCode: "ops_reschedule",
      responsibleParty: "unknown",
    }),
    (e) => e === failure,
  );
  assert.equal(called, 1);
});
test("identity snapshot excludes arbitrary client attributes and refreshes real consumer keys", () => {
  assert.deepEqual(
    scheduleIdentity({ ...identity, reassigned_by: "forged", name: "extra" }),
    identity,
  );
  for (const key of [
    "scheduling-requests-infinite",
    "learner-schedules-admin",
    "instructor-matrix",
    "lessons-dashboard",
    "schedule",
    "learner-full",
  ])
    assert.ok(schedulingQueryKeys.includes(key));
});

// Execute the actual page callback without mounting its unrelated legacy UI.
// AST extraction is deterministic; no production client or page is imported.
const source = ts.createSourceFile(
  "schedules.tsx",
  readFileSync("src/routes/admin/schedules.tsx", "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
let initializer, mutationInitializer;
function visit(n) {
  if (
    ts.isVariableDeclaration(n) &&
    n.name.getText(source) === "handleScheduleCreate"
  )
    initializer = n.initializer.getText(source);
  if (
    ts.isVariableDeclaration(n) &&
    n.name.getText(source) === "createScheduleMutation"
  )
    mutationInitializer = n.initializer.getText(source);
  ts.forEachChild(n, visit);
}
visit(source);
assert.ok(initializer, "actual Ops fulfillment callback missing");
const expression = ts
  .transpileModule(`(${initializer})`, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
    },
  })
  .outputText.trim()
  .replace(/;$/, "");
function callback({ dbFailure = false, messageFailure = false } = {}) {
  const events = [];
  const committed = [{ id: 42, calendar_uid: "kept", calendar_sequence: 7 }];
  const factory = new Function(
    "selectedRequest",
    "setSelectedRequest",
    "createScheduleMutation",
    "refetchActiveLearners",
    "toast",
    "supabase",
    "format",
    "console",
    `return ${expression}`,
  );
  return {
    events,
    committed,
    fn: factory(
      { id: "request", type: "reschedule", learner_id: "learner" },
      (value) => {
        assert.equal(value, null);
        events.push("clear-request");
      },
      {
        mutateAsync: async () => {
          events.push("database");
          if (dbFailure) throw new Error("database rejected");
          return committed;
        },
      },
      () => events.push("refresh"),
      () => events.push("toast"),
      {
        functions: {
          invoke: async () => {
            events.push("message");
            if (messageFailure) throw new Error("provider unavailable");
            return { data: { success: true }, error: null };
          },
        },
      },
      () => "test-date",
      { log() {}, error() {} },
    ),
  };
}
test("actual Ops page never sends a notification after a failed transaction", async () => {
  const c = callback({ dbFailure: true });
  await assert.rejects(
    c.fn([{ date: "2035-06-01" }], "course", {
      reasonCode: "ops_reschedule",
      responsibleParty: "unknown",
    }),
    /database rejected/,
  );
  assert.deepEqual(c.events, ["database", "toast"]);
});
test("actual Ops page notifies only post-commit and returns committed calendar identity", async () => {
  const c = callback();
  assert.deepEqual(
    await c.fn([{ date: "2035-06-01" }], "course", {
      reasonCode: "ops_reschedule",
      responsibleParty: "unknown",
    }),
    c.committed,
  );
  assert.deepEqual(c.events, [
    "database",
    "clear-request",
    "refresh",
    "toast",
    "message",
  ]);
});
test("a throwing provider cannot turn committed scheduling into a failed/retryable write", async () => {
  const c = callback({ messageFailure: true });
  assert.deepEqual(
    await c.fn([{ date: "2035-06-01" }], null, {
      reasonCode: "ops_reschedule",
      responsibleParty: "unknown",
    }),
    c.committed,
  );
  assert.deepEqual(c.events, [
    "database",
    "clear-request",
    "refresh",
    "toast",
    "message",
  ]);
});

// Execute the real request-mutation callback too: the shared create form must
// omit change metadata for new requests without relaxing existing moves.
assert.ok(mutationInitializer, "actual Ops request mutation missing");
const mutationExpression = ts
  .transpileModule(`(${mutationInitializer})`, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
    },
  })
  .outputText.trim()
  .replace(/;$/, "");
function requestMutation() {
  const calls = [];
  const config = new Function(
    "useMutation",
    "supabase",
    "format",
    "queryClient",
    "schedulingQueryKeys",
    `return ${mutationExpression}`,
  )(
    (options) => options,
    {
      rpc: async (name, args) => {
        calls.push({ name, args });
        return { data: [{ id: 42 }], error: null };
      },
    },
    () => "2035-06-01",
    {},
    [],
  );
  return { calls, fn: config.mutationFn };
}
const requestSlots = [
  {
    lessonId: "lesson",
    instructorId: "instructor",
    date: new Date("2035-06-01T00:00:00Z"),
    start_time: "09:00:00",
    end_time: "10:00:00",
  },
];
test("actual new-request save omits every reason field, including stale hidden form state", async () => {
  const m = requestMutation();
  for (const reason of [
    undefined,
    {
      reasonCode: "trainer_unavailable",
      responsibleParty: "instructor",
      note: "Stale",
    },
  ]) {
    assert.deepEqual(
      await m.fn({
        requestId: "request",
        requestType: "new",
        schedules: requestSlots,
        courseId: "course",
        reason,
      }),
      [{ id: 42 }],
    );
  }
  assert.equal(m.calls.length, 2);
  for (const call of m.calls) {
    assert.equal(call.name, "ops_fulfill_schedule_request");
    for (const key of ["p_reason_code", "p_responsible_party", "p_note"])
      assert.equal(Object.hasOwn(call.args, key), false);
  }
});
test("actual reschedule/lesson10 save still rejects a missing reason before its RPC", async () => {
  const m = requestMutation();
  for (const requestType of ["reschedule", "lesson10"])
    await assert.rejects(
      m.fn({
        requestId: "request",
        requestType,
        schedules: requestSlots,
        courseId: "course",
      }),
      /Select a change reason/,
    );
  assert.equal(m.calls.length, 0);
  await m.fn({
    requestId: "request",
    requestType: "reschedule",
    schedules: requestSlots,
    courseId: "course",
    reason: {
      reasonCode: "ops_reschedule",
      responsibleParty: "learner",
      note: "Learner requested a new time",
    },
  });
  assert.equal(m.calls[0].args.p_reason_code, "ops_reschedule");
  assert.equal(m.calls[0].args.p_responsible_party, "learner");
  assert.equal(m.calls[0].args.p_note, "Learner requested a new time");
});
