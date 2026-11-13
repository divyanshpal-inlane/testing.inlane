/* eslint-env es2020 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { config } from "./fixtures.mjs";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
  entryPoints: [
    fileURLToPath(new URL("../../src/hooks/useSalesData.ts", import.meta.url)),
  ],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "isolated-live-sales-data",
      setup(build) {
        build.onResolve(
          {
            filter:
              /^(react|@\/lib\/supabaseClient|@\/lib\/sales-dashboard\/zones-db)$/,
          },
          ({ path }) => ({ path, namespace: "mock" }),
        );
        build.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
          loader: "js",
          contents:
            path === "react"
              ? `export const useCallback=f=>f; export const useRef=v=>({current:v}); export const useEffect=f=>globalThis.__salesEffects.push(f);
         export const useState=v=>{const i=globalThis.__salesState.length;globalThis.__salesState.push(v);return [v,n=>{globalThis.__salesState[i]=n;}];};`
              : path.endsWith("zones-db")
                ? "export const fetchCompanyInstructorIds=async()=>new Set();"
                : "export const supabase={from:(...a)=>globalThis.__salesClient.from(...a),channel:(...a)=>globalThis.__salesClient.channel(...a),removeChannel:async()=>{}};",
        }));
      },
    },
  ],
});
const { useSalesData } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const date = new Date(Date.now() + (24 + 5.5) * 3600000)
  .toISOString()
  .slice(0, 10);
const until = async (predicate) => {
  // Realtime refreshes intentionally debounce for 1.5 s on the shared hook.
  for (let n = 0; n < 1200; n++) {
    if (predicate()) return;
    await wait(5);
  }
  assert.fail("Live sales data did not settle");
};
function setup(status = "active") {
  globalThis.__salesState = [];
  globalThis.__salesEffects = [];
  globalThis.window = new EventTarget();
  window.setTimeout = setTimeout;
  window.clearTimeout = clearTimeout;
  globalThis.document = new EventTarget();
  document.visibilityState = "visible";
  const cache = new Map();
  globalThis.localStorage = {
    getItem: (key) => cache.get(key) ?? null,
    setItem: (key, value) => cache.set(key, value),
  };
  const instructors = [
    {
      id_instructor: "original",
      name: "Original",
      status,
      enabled: status !== "inactive",
      areas: [],
      unavailability: [],
    },
    {
      id_instructor: "replacement",
      name: "Replacement",
      status: "active",
      enabled: true,
      areas: [],
      unavailability: [],
    },
  ];
  const schedules = [
    {
      id: 101,
      instructor_id: "original",
      learner_id: "learner",
      course_id: "course",
      date,
      start_time: "10:00:00",
      end_time: "11:00:00",
      status: "booked",
      isTentative: false,
      lesson: { number: 1 },
    },
  ];
  const handlers = new Map(),
    reads = [];
  const db = { instructors, schedules, holdScheduleRead: null };
  globalThis.__salesClient = {
    from(table) {
      const filters = [];
      const builder = {
        select() {
          return this;
        },
        abortSignal() {
          return this;
        },
        in(column, values) {
          filters.push([column, values]);
          return this;
        },
        gte() {
          return this;
        },
        lte() {
          return this;
        },
        not() {
          return this;
        },
        order() {
          return this;
        },
        range() {
          return this;
        },
        eq() {
          return this;
        },
        maybeSingle() {
          return this;
        },
        then(resolve, reject) {
          reads.push(table);
          let data =
            table === "Instructor"
              ? structuredClone(instructors)
              : table === "Schedule"
                ? structuredClone(schedules)
                : table === "Learner"
                  ? [{ id: "learner", name: "Learner" }]
                  : table === "Courses"
                    ? [{ id: "course", name: "Course" }]
                    : {
                        value: {
                          ...config,
                          view_days_ahead: 7,
                          instructor_gap_minutes: 0,
                        },
                      };
          for (const [column, values] of filters)
            data = data.filter((row) => values.includes(row[column]));
          const delayed = table === "Schedule" ? db.holdScheduleRead?.() : null;
          return Promise.resolve(delayed)
            .then(() => ({ data, error: null }))
            .then(resolve, reject);
        },
      };
      return builder;
    },
    channel() {
      const channel = {
        on(_event, options, handler) {
          handlers.set(options.table, handler);
          return this;
        },
        subscribe() {
          return this;
        },
      };
      return channel;
    },
  };
  const hook = useSalesData();
  const cleanups = globalThis.__salesEffects.map((effect) => effect());
  return {
    hook,
    db,
    reads,
    get data() {
      return globalThis.__salesState[2];
    },
    emit: (table, payload) => handlers.get(table)(payload),
    cleanup: () => {
      for (const fn of cleanups) fn?.();
    },
  };
}
const free = (data, id, minute = 600) =>
  data?.freeGrid.get(id)?.get(date)?.includes(minute);
const loaded = (state) =>
  state.data?.instructors.length === 2 && !state.data.loading.length;

// Main deliberately limits Sales Dashboard loads to active instructors. Keep
// the realtime tests on eligible rows and explicitly cover non-active exclusion.
for (const status of ["on_break", "inactive", "suspended", "offboarded"])
  test(`Sales Dashboard excludes ${status} without deleting its assigned class`, async () => {
    const state = setup(status);
    try {
      await until(() => state.data !== null);
      state.hook.loadInstructors(["original", "replacement"]);
      await until(
        () => state.data.instructors.length === 1 && !state.data.loading.length,
      );
      assert.equal(state.data.instructors[0].id, "replacement");
      assert.equal(
        state.data.allInstructors.some((i) => i.id === "original"),
        false,
      );
      assert.equal(state.db.schedules[0].instructor_id, "original");
    } finally {
      state.cleanup();
    }
  });

test("reassignment refreshes both owners using the cached Schedule identity even when the old payload has only its PK", async () => {
  const state = setup();
  try {
    await until(() => state.data !== null);
    state.hook.loadInstructors(["original", "replacement"]);
    await until(() => loaded(state));
    assert.equal(free(state.data, "original"), false);
    assert.equal(free(state.data, "replacement"), true);
    state.db.schedules[0].instructor_id = "replacement";
    state.emit("Schedule", {
      old: { id: 101 },
      new: { ...state.db.schedules[0] },
    });
    await until(
      () =>
        loaded(state) &&
        free(state.data, "original") &&
        !free(state.data, "replacement"),
    );
    assert.equal(state.data.blocks.length, 1);
    assert.equal(state.data.blocks[0].instructorId, "replacement");
    state.db.instructors[0].status = "active";
    state.emit("Instructor", { new: { id_instructor: "original" } });
    await until(
      () =>
        loaded(state) &&
        state.data.instructors.find((i) => i.id === "original")?.status ===
          "active",
    );
    assert.equal(free(state.data, "original"), true);
    assert.equal(free(state.data, "replacement"), false);
    state.hook.refreshInstructors(["original", "replacement"]);
    await until(() => loaded(state));
    assert.equal(
      state.data.blocks.length,
      1,
      "Refresh replaces rather than accumulates stale blocks",
    );
  } finally {
    state.cleanup();
  }
});

test("reactivation does not free a real class still assigned to the original instructor", async () => {
  const state = setup("inactive");
  try {
    await until(() => state.data !== null);
    state.hook.loadInstructors(["original", "replacement"]);
    await until(
      () => state.data.instructors.length === 1 && !state.data.loading.length,
    );
    assert.equal(state.data.instructors[0].id, "replacement");
    state.db.instructors[0].status = "active";
    state.db.instructors[0].enabled = true;
    await state.hook.loadInstructorIndex(true);
    // Ineligible instructors are not retained in the displayed roster. Once
    // reactivated, an explicit selection loads their real existing schedule.
    state.hook.loadInstructors(["original"]);
    await until(
      () =>
        loaded(state) &&
        state.data.instructors.find((i) => i.id === "original")?.status ===
          "active",
    );
    assert.equal(free(state.data, "original"), false);
    assert.equal(free(state.data, "replacement"), true);
    assert.equal(state.data.blocks[0].instructorId, "original");
  } finally {
    state.cleanup();
  }
});

test("a reassignment arriving while the original read is in flight is rechecked, not dropped", async () => {
  const state = setup();
  try {
    await until(() => state.data !== null);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    state.db.holdScheduleRead = () => gate;
    state.hook.loadInstructors(["original", "replacement"]);
    await until(() => state.reads.includes("Schedule"));
    state.db.schedules[0].instructor_id = "replacement";
    state.emit("Schedule", {
      old: { id: 101 },
      new: { ...state.db.schedules[0] },
    });
    state.db.holdScheduleRead = null;
    release();
    await until(
      () =>
        loaded(state) &&
        free(state.data, "original") &&
        !free(state.data, "replacement"),
    );
    assert.equal(state.data.blocks.length, 1);
    assert.equal(state.data.blocks[0].instructorId, "replacement");
  } finally {
    state.cleanup();
  }
});

test("irrelevant events cost no reads; a burst silently refreshes each affected owner once", async () => {
  const state = setup();
  try {
    await until(() => state.data !== null);
    state.hook.loadInstructors(["original", "replacement"]);
    await until(() => loaded(state));
    const readsBefore = state.reads.length;
    state.emit("Schedule", {
      new: { id: 999, instructor_id: "not-loaded", date },
    });
    state.emit("Schedule", { old: { id: 999 } });
    state.emit("Schedule", {
      new: { id: 999, instructor_id: "replacement", date: "1990-01-01" },
    });
    await wait(1600);
    assert.equal(state.reads.length, readsBefore);

    const scheduleReads = state.reads.filter(
      (table) => table === "Schedule",
    ).length;
    state.db.schedules[0].instructor_id = "replacement";
    const payload = { old: { id: 101 }, new: { ...state.db.schedules[0] } };
    for (let n = 0; n < 10; n++) state.emit("Schedule", payload);
    assert.equal(
      loaded(state),
      true,
      "no skeleton while waiting for the debounce",
    );
    await until(
      () => free(state.data, "original") && !free(state.data, "replacement"),
    );
    assert.equal(
      state.reads.filter((table) => table === "Schedule").length,
      scheduleReads + 1,
    );
    assert.equal(state.data.blocks.length, 1);
  } finally {
    state.cleanup();
  }
});

test("a reassignment during a silent refresh is rechecked without blanking the grid", async () => {
  const state = setup();
  try {
    await until(() => state.data !== null);
    state.hook.loadInstructors(["original", "replacement"]);
    await until(() => loaded(state));
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    state.db.holdScheduleRead = () => gate;
    const before = state.reads.filter((table) => table === "Schedule").length;
    state.hook.refreshInstructors(["original", "replacement"]);
    await until(
      () => state.reads.filter((table) => table === "Schedule").length > before,
    );
    assert.equal(loaded(state), true, "silent fetch preserves rendered rows");
    state.db.schedules[0].instructor_id = "replacement";
    // Explicit refreshes while in-flight are queued, not lost or run in parallel.
    state.hook.refreshInstructors(["original", "replacement"]);
    state.db.holdScheduleRead = null;
    release();
    await until(
      () => free(state.data, "original") && !free(state.data, "replacement"),
    );
    assert.equal(state.data.blocks.length, 1);
    assert.equal(
      state.reads.filter((table) => table === "Schedule").length,
      before + 2,
    );
  } finally {
    state.cleanup();
  }
});

test("status refresh bypasses the new index cache instead of restoring stale status", async () => {
  const state = setup("on_break");
  try {
    await until(() => state.data !== null);
    await state.hook.loadInstructorIndex();
    assert.equal(
      state.data.allInstructors.some((i) => i.id === "original"),
      false,
    );
    state.db.instructors[0].status = "active";
    await state.hook.loadInstructorIndex(true);
    assert.equal(
      state.data.allInstructors.find((i) => i.id === "original")?.status,
      "active",
    );
  } finally {
    state.cleanup();
  }
});

test("focus reconciles current status and assignment even without Realtime delivery", async () => {
  // A legacy null status is eligible under main's active-only policy. Focus
  // must pick up its explicit active status and the reassigned class together.
  const state = setup(null);
  try {
    await until(() => state.data !== null);
    assert.equal(
      state.reads.filter((table) => table === "Schedule").length,
      0,
      "No startup Schedule scan",
    );
    state.hook.loadInstructors(["original", "replacement"]);
    await until(() => loaded(state));
    state.db.instructors[0].status = "active";
    state.db.schedules[0].instructor_id = "replacement";
    window.dispatchEvent(new Event("focus"));
    await until(
      () =>
        loaded(state) &&
        state.data.instructors.find((i) => i.id === "original")?.status ===
          "active" &&
        free(state.data, "original") &&
        !free(state.data, "replacement"),
    );
    assert.equal(
      state.data.allInstructors.find((i) => i.id === "original")?.status,
      "active",
    );
    assert.equal(state.data.blocks.length, 1);
    assert.equal(state.data.blocks[0].instructorId, "replacement");
  } finally {
    state.cleanup();
  }
});
