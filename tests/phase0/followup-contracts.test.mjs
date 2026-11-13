// Actual query/payment helpers with in-memory synthetic data; zero network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
const require = createRequire(import.meta.url);
// Fail closed if a future helper adds a fetch/provider path outside our mock.
globalThis.fetch = async () => {
  throw new Error("Network forbidden in synthetic settlement/payment tests");
};
const { build } = createRequire(require.resolve("vite"))("esbuild");
async function moduleFor(entry) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    alias: { "@": `${process.cwd()}/src` },
    plugins: [
      {
        name: "isolated-queries",
        setup(b) {
          b.onResolve({ filter: /supabaseClient$/ }, () => ({
            path: "client",
            namespace: "mock",
          }));
          b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
            contents:
              "export const supabase={from:(...args)=>globalThis.__followupDb.from(...args),rpc:(...args)=>globalThis.__followupDb.rpc(...args)}",
          }));
          b.onResolve({ filter: /^@tanstack\/react-query$/ }, () => ({
            path: "query",
            namespace: "hooks",
          }));
          b.onLoad({ filter: /.*/, namespace: "hooks" }, () => ({
            contents:
              "export const useQuery=x=>x,useInfiniteQuery=x=>x,useMutation=x=>x,useQueryClient=()=>({invalidateQueries:x=>globalThis.__invalidations.push(x)})",
          }));
        },
      },
    ],
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}
function database(tables) {
  const calls = [];
  return {
    calls,
    from(table) {
      const filters = [];
      let action = "select",
        body;
      const q = {
        select() {
          return q;
        },
        eq(k, v) {
          filters.push((r) => r[k] === v);
          return q;
        },
        in(k, v) {
          filters.push((r) => v.includes(r[k]));
          return q;
        },
        gte(k, v) {
          filters.push((r) => r[k] >= v);
          return q;
        },
        lte(k, v) {
          filters.push((r) => r[k] <= v);
          return q;
        },
        upsert(v) {
          action = "upsert";
          body = v;
          return q;
        },
        update(v) {
          action = "update";
          body = v;
          return q;
        },
        insert(v) {
          action = "insert";
          body = v;
          return q;
        },
        order() {
          return q;
        },
        limit() {
          return q;
        },
        then(resolve, reject) {
          return Promise.resolve(execute(false)).then(resolve, reject);
        },
        single: async () => execute(true),
        maybeSingle: async () => execute(true),
      };
      function execute(single) {
        calls.push({ table, action, body });
        if (action !== "select") return { data: body, error: null };
        const rows = (tables[table] ?? []).filter((r) =>
          filters.every((f) => f(r)),
        );
        return { data: single ? (rows[0] ?? null) : rows, error: null };
      }
      return q;
    },
    rpc() {
      throw new Error("Unexpected external RPC");
    },
  };
}
const earnings = await moduleFor("src/queries/instructorEarnings.ts");
const fixtures = {
  earning_config: [
    {
      id: 1,
      default_per_class_rate: 425,
      default_monthly_target: 30,
      payout_day: "Monday",
    },
  ],
  instructor_earning_settings: [],
  Instructor: [
    {
      id_instructor: "original",
      phone: "910000000001",
      name: "Synthetic instructor",
    },
  ],
  Schedule: [
    {
      date: "2035-05-15",
      instructor_id: "original",
      status: "completed",
      isTentative: false,
      started_at: "2035-05-15T03:30Z",
      ended_at: "2035-05-15T04:30Z",
    },
    {
      date: "2035-05-15",
      instructor_id: "original",
      status: "completed",
      isTentative: true,
    },
    {
      date: "2035-05-15",
      instructor_id: "original",
      status: "missed",
      isTentative: false,
    },
    {
      date: "2035-05-15",
      instructor_id: "replacement",
      status: "booked",
      isTentative: false,
    },
    {
      date: "2035-05-15",
      instructor_id: "original",
      status: "ongoing",
      isTentative: false,
    },
    {
      date: "2035-05-15",
      instructor_id: "original",
      status: "cancelled",
      isTentative: false,
    },
  ],
  instructor_earning_adjustment: [
    {
      instructor_id: "original",
      amount: 100,
      type: "bonus",
      effective_date: "2035-05-15",
    },
  ],
  instructor_payout: [],
};
function payout(instructorId = "original") {
  globalThis.__followupDb = database(structuredClone(fixtures));
  globalThis.__invalidations = [];
  return earnings
    .useGeneratePayout()
    .mutationFn({
      instructorId,
      periodStart: "2035-05-12",
      periodEnd: "2035-05-18",
    });
}
test("actual payout generator counts only non-tentative completed classes; missed/ongoing/cancelled and a replacement booking earn nothing", async () => {
  const row = await payout();
  assert.equal(row.classes_count, 1);
  assert.equal(row.gross_amount, 425);
  assert.equal(row.adjustments_total, 100);
  assert.equal(row.net_amount, 525);
  assert.equal(row.status, "pending");
  const replacement = await payout("replacement");
  assert.equal(replacement.classes_count, 0);
  assert.equal(replacement.net_amount, 0);
});
test("ordinary reassignment does not transfer completed-class pay or create fees/adjustments", async () => {
  await payout();
  assert.deepEqual(
    globalThis.__followupDb.calls
      .filter((c) => c.action !== "select")
      .map((c) => c.table),
    ["instructor_payout"],
  );
  assert(
    !globalThis.__followupDb.calls.some((c) =>
      ["no_show_fee", "no_show_appeal", "payment"].includes(c.table),
    ),
  );
});
test("settlement blocker reproduced: manual completed-without-OTP currently qualifies despite the Ops UI's payout promise", async () => {
  const data = structuredClone(fixtures);
  data.Schedule = [
    {
      date: "2035-05-15",
      instructor_id: "original",
      status: "completed",
      isTentative: false,
      started_at: null,
      ended_at: null,
    },
  ];
  globalThis.__followupDb = database(data);
  globalThis.__invalidations = [];
  const row = await earnings
    .useGeneratePayout()
    .mutationFn({
      instructorId: "original",
      periodStart: "2035-05-12",
      periodEnd: "2035-05-18",
    });
  assert.equal(row.classes_count, 1);
  assert.equal(row.gross_amount, 425);
  assert(
    readFileSync("src/routes/admin/schedules.tsx", "utf8").includes(
      "It will NOT count for instructor payout",
    ),
  );
});
test("settlement blocker reproduced: refreshing a payout unconditionally upserts pending, without checking an already-paid payout", async () => {
  const data = structuredClone(fixtures);
  data.instructor_payout = [
    {
      instructor_id: "original",
      status: "paid",
      period_start: "2035-05-12",
      period_end: "2035-05-18",
      net_amount: 525,
    },
  ];
  globalThis.__followupDb = database(data);
  globalThis.__invalidations = [];
  const row = await earnings
    .useGeneratePayout()
    .mutationFn({
      instructorId: "original",
      periodStart: "2035-05-12",
      periodEnd: "2035-05-18",
    });
  assert.equal(row.status, "pending");
  assert(
    !globalThis.__followupDb.calls.some(
      (c) => c.table === "instructor_payout" && c.action === "select",
    ),
  );
});

const { completePayment } = await moduleFor(
  "supabase/functions/_shared/complete-payment.ts",
);
for (const [installment, paymentState, expected, lessons] of [
  ["first_half", "pending", "half_paid", [1, 2, 3, 4, 5, 6, 7, 8]],
  ["second_half", "half_paid", "full_paid", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
  ["full", "pending", "full_paid", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
])
  test(`actual shared payment completion preserves ${installment} enrollment state/unlocks without booking classes`, async () => {
    const db = database({
      payment: [
        {
          id: "synthetic-payment",
          learner_id: "synthetic-learner",
          payment_type: "course",
          amount: 5000,
          installment_type: installment,
          status: "pending",
        },
      ],
      enrollment: [
        {
          id: "actual-enrollment",
          learner_id: "synthetic-learner",
          payment_id: "synthetic-payment",
          course_id: "synthetic-course",
          payment_status: paymentState,
          progress: {},
        },
      ],
      Courses: [{ id: "synthetic-course", total_lessons: 10 }],
      Learner: [{ id: "synthetic-learner", has_a_DL: true, LL_received: true }],
    });
    db.functions = {
      invoke: async () => ({ data: { success: true }, error: null }),
    };
    await completePayment(db, "synthetic-payment", "synthetic-reference");
    const change = db.calls.find(
      (c) => c.table === "enrollment" && c.action === "update",
    );
    assert.equal(change.body.payment_status, expected);
    assert.deepEqual(change.body.unlocked_lessons, lessons);
    assert(
      !db.calls.some((c) => c.table === "Schedule" && c.action !== "select"),
    );
  });
