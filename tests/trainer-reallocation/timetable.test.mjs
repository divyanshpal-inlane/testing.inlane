// Offline only: node --test tests/trainer-reallocation/timetable.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../../src/lib/trainer-reallocation/timetable.ts",
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const { calendarEligibleSlots, replacementSlotKey } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);
const slot = {
  date: "2030-01-02",
  start_time: "12:15",
  end_time: "14:15",
  preferred: true,
};
const appointment = {
  id: 1,
  instructor_id: "replacement",
  date: slot.date,
  start_time: "13:00:00",
  end_time: "13:30:00",
  status: "booked",
  isTentative: false,
  learner: null,
};
const eligible = (slots = [slot], rows = [], now = 0) =>
  calendarEligibleSlots(slots, rows, "2030-01-01", "2030-01-07", now);
test("calendar only preserves exact returned alternatives, including off-grid two-hour classes", () => {
  assert.deepEqual(eligible(), [slot]);
  assert.equal(eligible()[0], slot);
  assert.equal(replacementSlotKey(slot), "2030-01-02:12:15:14:15");
  assert.deepEqual(eligible([]), []);
});
for (const status of [
  "booked",
  "hold",
  "paused",
  "pending_payment",
  "completed",
  null,
])
  test(`full-duration overlap with ${status} is never assignable`, () =>
    assert.deepEqual(eligible([slot], [{ ...appointment, status }]), []));
for (const status of ["cancelled", "rejected", "missed"])
  test(`${status} occupancy follows the canonical non-occupying status policy`, () =>
    assert.deepEqual(eligible([slot], [{ ...appointment, status }]), [slot]));
test("adjacent classes do not overlap; another day does not block this day", () => {
  assert.deepEqual(
    eligible(
      [slot],
      [
        { ...appointment, end_time: "12:15:00", start_time: "11:00:00" },
        { ...appointment, start_time: "14:15:00", end_time: "15:00:00" },
        { ...appointment, date: "2030-01-03" },
      ],
    ),
    [slot],
  );
});
test("dates outside the visible week remain non-assignable", () =>
  assert.deepEqual(eligible([{ ...slot, date: "2030-02-01" }]), []));
test("past starts use IST, not the browser timezone", () => {
  const start = Date.parse("2030-01-02T12:15:00+05:30");
  assert.deepEqual(eligible([slot], [], start - 1), [slot]);
  assert.deepEqual(eligible([slot], [], start), []);
});
test("malformed timetable evidence fails closed, never turns into free time", () =>
  assert.deepEqual(
    eligible([slot], [{ ...appointment, end_time: "invalid" }]),
    [],
  ));
test("zero/negative durations cannot be introduced by a presentation adapter", () =>
  assert.deepEqual(eligible([{ ...slot, end_time: "12:00" }]), []));
test("end-of-day alternatives retain the exact 24:00 end", () => {
  const late = { ...slot, start_time: "23:00", end_time: "24:00" };
  assert.deepEqual(eligible([late]), [late]);
});
test("presentation does not mutate candidates or schedule evidence", () => {
  const slots = [Object.freeze({ ...slot })];
  const rows = [Object.freeze({ ...appointment })];
  const before = JSON.stringify({ slots, rows });
  eligible(slots, rows);
  assert.equal(JSON.stringify({ slots, rows }), before);
});

const hookBundle = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../../src/components/instructor-zones/useReallocationTimetable.ts",
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  plugins: [
    {
      name: "offline-calendar",
      setup(b) {
        b.onResolve(
          { filter: /^(@tanstack\/react-query|@\/lib\/supabaseClient)$/ },
          ({ path }) => ({ path, namespace: "mock" }),
        );
        b.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
          contents: path.includes("react-query")
            ? "export const useQuery=options=>options;"
            : "export const supabase={from:table=>globalThis.__calendarFrom(table)};",
          loader: "js",
        }));
      },
    },
  ],
});
const { useReallocationTimetable } = await import(
  `data:text/javascript;base64,${Buffer.from(hookBundle.outputFiles[0].text).toString("base64")}`
);
function calendarClient(pages) {
  const calls = [];
  globalThis.__calendarFrom = (table) => {
    assert.equal(table, "Schedule");
    const call = {};
    calls.push(call);
    const builder = {
      select(v) {
        call.select = v;
        return this;
      },
      eq(k, v) {
        call[k] = v;
        return this;
      },
      gte(k, v) {
        call.from = v;
        return this;
      },
      lte(k, v) {
        call.to = v;
        return this;
      },
      order() {
        return this;
      },
      range(from, to) {
        call.range = [from, to];
        return this;
      },
      abortSignal(signal) {
        call.signal = signal;
        return this;
      },
      then(resolve, reject) {
        return Promise.resolve(pages[calls.length - 1]).then(resolve, reject);
      },
    };
    return builder;
  };
  return calls;
}
test("timetable is account/candidate/week scoped and never queries an instructor roster", async () => {
  const calls = calendarClient([{ data: [], error: null }]);
  const options = useReallocationTimetable(
    "admin",
    "replacement",
    "2030-01-01",
    true,
  );
  assert.deepEqual(options.queryKey, [
    "trainer-reallocation-calendar",
    "admin",
    "replacement",
    "2030-01-01",
  ]);
  await options.queryFn({ signal: new AbortController().signal });
  assert.equal(calls[0].instructor_id, "replacement");
  assert.equal(calls[0].from, "2030-01-01");
  assert.equal(calls[0].to, "2030-01-07");
  assert.equal(
    useReallocationTimetable("admin", "replacement", "2030-01-01", false)
      .enabled,
    false,
  );
});
test("calendar pagination does not silently omit the 1001st occupied class", async () => {
  const row = { ...appointment };
  const calls = calendarClient([
    {
      data: Array.from({ length: 1000 }, (_, i) => ({ ...row, id: i })),
      error: null,
    },
    { data: [{ ...row, id: 1001 }], error: null },
  ]);
  const rows = await useReallocationTimetable(
    "admin",
    "replacement",
    "2030-01-01",
    true,
  ).queryFn({ signal: new AbortController().signal });
  assert.equal(rows.length, 1001);
  assert.deepEqual(
    calls.map((c) => c.range),
    [
      [0, 999],
      [1000, 1999],
    ],
  );
});
test("foreign instructor rows and failed reads cannot certify availability", async () => {
  for (const response of [
    { data: [{ ...appointment, instructor_id: "other" }], error: null },
    { data: null, error: new Error("Read denied") },
  ]) {
    calendarClient([response]);
    await assert.rejects(
      useReallocationTimetable(
        "admin",
        "replacement",
        "2030-01-01",
        true,
      ).queryFn({ signal: new AbortController().signal }),
    );
  }
});
test("cancelling the caller aborts the selected timetable request", async () => {
  const calls = calendarClient([{ data: [], error: null }]);
  const controller = new AbortController();
  await useReallocationTimetable(
    "admin",
    "replacement",
    "2030-01-01",
    true,
  ).queryFn({ signal: controller.signal });
  controller.abort();
  assert.equal(calls[0].signal.aborted, true);
});
test("the affected flow uses shared presentation, not legacy discovery or request fulfillment", () => {
  const view = readFileSync(
    new URL(
      "../../src/components/scheduling/AffectedLearnerReplacementDetail.tsx",
      import.meta.url,
    ),
    "utf8",
  );
  for (const symbol of [
    "ScheduleInstructorWorkspace",
    "WeeklyScheduleTable",
    "ScheduleDayColumn",
  ])
    assert.ok(view.includes(symbol));
  for (const forbidden of [
    "calculateDistances",
    "getDrivingDistance",
    "ops_fulfill_schedule_request",
    "usePreferences(",
    "supabase",
    '.from("Instructor")',
  ])
    assert.ok(!view.includes(forbidden));
});
