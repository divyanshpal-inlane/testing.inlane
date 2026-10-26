/* eslint-env es2020 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { context, ids, instructor, ring } from "./fixtures.mjs";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
let handler;
globalThis.Deno = {
  env: {
    get: (key) =>
      ({
        SUPABASE_URL: "http://test.invalid",
        SUPABASE_ANON_KEY: "anon",
        SUPABASE_SERVICE_ROLE_KEY: "service",
        TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS: "false",
      })[key],
  },
  serve: (fn) => {
    handler = fn;
  },
};
const bundle = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../../supabase/functions/trainer-reallocation/index.ts",
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "mock-supabase",
      setup(build) {
        build.onResolve({ filter: /^https:\/\/esm.sh/ }, () => ({
          path: "client",
          namespace: "test",
        }));
        build.onLoad({ filter: /.*/, namespace: "test" }, () => ({
          contents:
            "export const createClient=(...args)=>globalThis.__testClient(...args);",
          loader: "js",
        }));
      },
    },
  ],
});
await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

function setup({
  signedIn = true,
  allowed = true,
  sourceStatus = "on_break",
  approvedLeave = false,
  missing = false,
  cancelled = false,
  paymentLocked = false,
  tentative = false,
  legacySla = false,
  addresses = {},
  addressLookupError = null,
  escalated = false,
  coveragePermissions = [
    "trainer_coverage_view",
    "trainer_coverage_reassign",
    "trainer_coverage_escalations",
    "trainer_coverage_config",
  ],
  superAdmin = false,
} = {}) {
  const calls = [];
  const c = context();
  let recordedCase;
  c.instructors[0].status = sourceStatus;
  c.instructors[0].enabled = sourceStatus !== "inactive";
  c.payment_locked = paymentLocked;
  // The existing open "No Replacement Found" case for the class (one per class).
  if (escalated)
    c.active_case = {
      id: "case-1",
      schedule_id: c.schedule.id,
      status: "no_replacement",
      escalation_reason: "no_replacement:no_available_slot",
    };
  if (cancelled) c.schedule.status = "cancelled";
  if (tentative) c.schedule.isTentative = true;
  if (approvedLeave)
    c.leaves = [
      {
        instructor_id: ids.source,
        from_date: c.schedule.date,
        to_date: c.schedule.date,
        all_day: true,
        status: "approved",
      },
    ];
  globalThis.__testClient = (_url, key) => ({
    auth: {
      getUser: async () => ({
        data: { user: signedIn ? { id: ids.actor } : null },
      }),
    },
    rpc: async (name, params) => {
      calls.push({ name, params, key });
      if (name === "can_reallocate_trainers") return { data: allowed };
      if (missing)
        return {
          error: { code: "PGRST202", message: "Missing coverage setup" },
        };
      if (name === "get_trainer_reallocation_progress")
        return {
          data: {
            reassignments: [],
            learners: [],
            coverage: {
              instructor: {
                ...c.instructors[0],
                id_instructor: params.p_instructor_id,
              },
              learners: [
                {
                  ...c.learner,
                  phone: "PRIVATE",
                  email: "PRIVATE",
                  password: "PRIVATE",
                },
              ],
              schedules: [{ ...c.schedule, otp: "PRIVATE" }],
              cases: legacySla
                ? [
                    {
                      id: "old-case",
                      schedule_id: c.schedule.id,
                      status: "no_replacement",
                      no_replacement: true,
                      sla_due_at: "2020-01-01T00:00:00Z",
                      sla_breached: true,
                    },
                  ]
                : recordedCase
                  ? [recordedCase]
                  : [],
              ...(legacySla
                ? { coverage_config: { reallocation_sla_hours: 1 } }
                : {}),
              detection_signals: c.detection_signals,
              leaves: c.leaves,
              history: [],
            },
          },
        };
      if (name === "get_trainer_reallocation_context")
        return { data: { context: c, fingerprint: "fresh-snapshot" } };
      if (name === "mark_trainer_no_replacement") {
        recordedCase = {
          id: "case-1",
          schedule_id: c.schedule.id,
          learner_id: c.learner.id,
          status: "no_replacement",
          no_replacement: true,
          escalation_reason: "no_replacement:" + params.p_reason,
        };
        return { data: { id: recordedCase.id, status: recordedCase.status } };
      }
      if (name === "ops_override_trainer_coverage")
        // The real RPC also returns the Phase 0 change snapshots; the Edge must
        // not forward them to the browser.
        return c.assignmentError
          ? { error: c.assignmentError }
          : {
              data: {
                id: "case-1",
                schedule_id: c.schedule.id,
                status: "reallocated",
                changes: [{ otp: "PRIVATE" }],
              },
            };
      if (name === "assign_trainer_slot")
        return c.assignmentError
          ? { error: c.assignmentError }
          : { data: { id: "case-1", status: "reallocated" } };
      throw Error(`Forbidden RPC: ${name}`);
    },
    functions: {
      invoke: () => {
        throw Error("Messaging is forbidden");
      },
    },
    // The only table access allowed is the display-only, read-only
    // `Instructor.address` lookup. The builder deliberately has no
    // insert/update/upsert/delete, so any mutation attempt throws.
    from: (table) => {
      if (table === "Admin")
        return {
          select: async () => ({
            data: [{ id: ids.actor, phone: null, is_super_admin: superAdmin }],
          }),
        };
      if (table === "admin_permissions")
        return {
          select: () => ({
            eq: async () => ({
              data: coveragePermissions.map((permission) => ({ permission })),
            }),
          }),
        };
      if (table !== "Instructor")
        throw Error(`Direct table access is forbidden: ${table}`);
      return {
        select: (columns) => ({
          in: async (column, values) => {
            calls.push({
              name: "table:Instructor.select",
              params: { columns, column, values },
              key,
            });
            if (addressLookupError) return { error: addressLookupError };
            return {
              data: values.map((id) => ({
                id_instructor: id,
                address: addresses[id] ?? null,
              })),
              error: null,
            };
          },
        }),
      };
    },
  });
  return { calls, c };
}
async function request(body, method = "POST") {
  const response = await handler(
    new Request("http://local.invalid", {
      method,
      headers: {
        Authorization: "Bearer test",
        "Content-Type": "application/json",
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: response.status, body: await response.json() };
}
const search = () => request({ action: "search", scheduleId: 101 });
const noDecisions = (calls) =>
  assert.ok(
    !calls.some((c) => /decision|notification|leave_dates/.test(c.name)),
  );

for (const action of [
  "affected",
  "affectedBatch",
  "search",
  "reschedule",
  "overrideSearch",
  "overrideAssign",
  "escalationRescheduleSearch",
  "escalationReschedule",
]) {
  test(`coverage permissions deny ${action} before context/assignment access even to a legacy manager`, async () => {
    const { calls } = setup({ coveragePermissions: [] });
    const r = await request({
      action,
      instructorId: ids.source,
      instructorIds: [ids.source],
      scheduleId: 101,
      permissions: [
        "trainer_coverage_view",
        "trainer_coverage_reassign",
        "trainer_coverage_escalations",
      ],
    });
    assert.equal(r.status, 403);
    assert.deepEqual(
      calls.map((call) => call.name),
      ["can_reallocate_trainers"],
    );
  });
}
test("view permission permits existing discovery/search but not ordinary reassignment or escalation actions", async () => {
  setup({ coveragePermissions: ["trainer_coverage_view"] });
  assert.equal(
    (await request({ action: "affected", instructorId: ids.source })).status,
    200,
  );
  assert.equal((await search()).status, 200);
  for (const action of [
    "reschedule",
    "overrideSearch",
    "overrideAssign",
    "escalationRescheduleSearch",
    "escalationReschedule",
  ])
    assert.equal((await request({ action, scheduleId: 101 })).status, 403);
});
test("coverage reassign permits the normal action's existing validation, not escalation resolution", async () => {
  const { calls } = setup({
    coveragePermissions: ["trainer_coverage_view", "trainer_coverage_reassign"],
  });
  assert.notEqual(
    (await request({ action: "reschedule", scheduleId: 101 })).status,
    403,
  );
  assert(
    calls.some((call) => call.name === "get_trainer_reallocation_context"),
  );
  assert.equal(
    (await request({ action: "overrideAssign", scheduleId: 101 })).status,
    403,
  );
});
test("coverage escalation permission permits existing escalation search without granting ordinary reschedule", async () => {
  setup({
    escalated: true,
    coveragePermissions: [
      "trainer_coverage_view",
      "trainer_coverage_escalations",
    ],
  });
  assert.equal(
    (await request({ action: "overrideSearch", scheduleId: 101 })).status,
    200,
  );
  assert.equal(
    (await request({ action: "reschedule", scheduleId: 101 })).status,
    403,
  );
});
test("configuration permission does not grant view/reassign; super admin bypasses the new keys", async () => {
  setup({ coveragePermissions: ["trainer_coverage_config"] });
  assert.equal((await search()).status, 403);
  setup({ coveragePermissions: [], superAdmin: true });
  assert.equal((await search()).status, 200);
});

test("affected responses omit removed SLA metadata even from an older backend", async () => {
  setup({ legacySla: true });
  const r = await request({ action: "affected", instructorId: ids.source });
  assert.equal(r.status, 200);
  assert.equal(r.body.cases[0].status, "no_replacement");
  assert.equal(r.body.cases[0].no_replacement, true);
  assert.doesNotMatch(JSON.stringify(r.body), /sla|breach/i);
});
test("worker uses a fixed bundled native-Deno SDK", async () => {
  const source = await readFile(
    new URL(
      "../../supabase/functions/trainer-reallocation/index.ts",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(
    source,
    /https:\/\/esm\.sh\/@supabase\/supabase-js@2\.47\.10\?target=denonext&bundle/,
  );
});
test("authentication and real manager permissions are still required", async () => {
  setup({ signedIn: false });
  assert.equal((await search()).status, 401);
  const { calls } = setup({ allowed: false });
  assert.equal((await search()).status, 403);
  assert.ok(!calls.some((c) => c.name === "get_trainer_reallocation_context"));
});
for (const sourceStatus of ["on_break", "inactive", "suspended", "offboarded"])
  test(`${sourceStatus} affected discovery is read-only and requires no learner decision`, async () => {
    const { calls } = setup({ sourceStatus });
    const result = await request({
      action: "affected",
      instructorId: ids.source,
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.learners.length, 1);
    assert.ok(!Object.hasOwn(result.body.learners[0], "decision"));
    assert.ok(!Object.hasOwn(result.body.learners[0], "notification"));
    assert.ok(!JSON.stringify(result.body).includes("PRIVATE"));
    assert.ok(
      !calls.some((c) => c.name === "get_trainer_reallocation_context"),
    );
    noDecisions(calls);
  });
for (const legacyState of [
  undefined,
  "PENDING_RESPONSE",
  "SAME_INSTRUCTOR",
  "NEW_INSTRUCTOR",
])
  test(`Operations searches directly regardless of historical ${legacyState ?? "missing"} decision`, async () => {
    const { calls, c } = setup();
    c.decision = legacyState ? { state: legacyState } : null;
    const result = await search();
    assert.equal(result.status, 200);
    assert.ok(result.body.candidates.length);
    assert.equal(
      calls.filter((c) => c.name === "get_trainer_reallocation_context").length,
      1,
    );
    noDecisions(calls);
  });
test("a qualified trainer beyond 8 km prevents No Replacement classification", async () => {
  const { c, calls } = setup();
  c.instructors[1].latitude = 12.2;
  const r = await search();
  assert.equal(r.status, 200);
  assert.equal(r.body.marketSearchComplete, true);
  assert.deepEqual(r.body.searchedRadii, [3, 5, 8]);
  assert.equal(r.body.stage, "service-area");
  assert.ok(r.body.candidates[0].distanceKm > 8);
  assert.ok(!calls.some((c) => c.name === "mark_trainer_no_replacement"));
});
test("a completed empty whole-market search persists the affected learner as No Replacement while still Pending", async () => {
  const { c, calls } = setup();
  c.instructors[1].unavailability = [
    { start_date: c.today, end_date: "2030-01-03", range_all_day: true },
  ];
  const r = await search();
  assert.equal(r.status, 200);
  assert.equal(r.body.marketSearchComplete, true);
  assert.deepEqual(r.body.searchedRadii, [3, 5, 8]);
  assert.equal(r.body.candidates.length, 0);
  assert.equal(r.body.escalation.status, "no_replacement");
  const coverage = await request({
    action: "affected",
    instructorId: ids.source,
  });
  assert.equal(coverage.body.learners[0].reallocationStatus, "No Replacement");
  assert.equal(coverage.body.learners[0].coverageStatus, "pending");
  assert.equal(coverage.body.cases[0].schedule_id, c.schedule.id);
  assert.ok(!calls.some((c) => c.name === "assign_trainer_slot"));
});
for (const [label, change] of [
  [
    "location missing",
    (c) => {
      c.learner.address_lat = null;
    },
  ],
  [
    "booking configuration disabled",
    (c) => {
      c.config.enabled = false;
    },
  ],
  [
    "recorded timing invalid",
    (c) => {
      c.preferences = [{ day_of_week: 3, time_slot: "invalid" }];
    },
  ],
  [
    "outside conflict-check horizon",
    (c) => {
      c.schedule.date = "2030-04-01";
      c.preferences = []; // An old snapshot still cannot prove availability beyond its 60-day evidence window.
    },
  ],
])
  test(`an incomplete ${label} search never creates a No Replacement record`, async () => {
    const { c, calls } = setup();
    change(c);
    const r = await search();
    assert.equal(r.status, 200);
    assert.equal(r.body.marketSearchComplete, false);
    assert.equal(r.body.escalation, undefined);
    assert.ok(!calls.some((c) => c.name === "mark_trainer_no_replacement"));
  });
for (const noMatch of [false, true])
  test(`far-future persisted appointment with complete date evidence is classified by the existing search: noMatch=${noMatch}`, async () => {
    const { c, calls } = setup();
    c.schedule.date = "2030-04-01";
    c.preferences = [];
    c.evidence_dates = [c.schedule.date];
    if (noMatch) c.zones = [];
    const r = await search();
    assert.equal(r.status, 200);
    assert.equal(r.body.marketSearchComplete, true);
    assert.equal(r.body.candidates.length, noMatch ? 0 : 1);
    assert.equal(r.body.availabilitySource, "scheduled_class");
    if (noMatch) assert.equal(r.body.escalation.status, "no_replacement");
    else assert.equal(r.body.candidates[0].slots[0].date, c.schedule.date);
    assert.ok(!calls.some((call) => call.name === "assign_trainer_slot"));
  });
// A mixed roster: one valid active instructor ~5.6 km away, plus instructors
// that are NEARER (0 km) with a valid zone, vehicle and free slot but a
// non-active status. If status were applied after ranking, they would win the
// 3 km radius stage and the active instructor would be hidden or ranked behind.
const NON_ACTIVE_ROSTER = [
  ["on_break", { status: "on_break" }],
  ["inactive", { status: "inactive", enabled: false }],
  ["suspended", { status: "suspended" }],
  ["offboarded", { status: "offboarded" }],
  ["legacy enabled=false", { status: "active", enabled: false }],
  ["unrecognised casing", { status: "SUSPENDED " }],
];
const nonActiveId = (n) => `10000000-0000-4000-8000-0000000001${n}0`;
function mixedRoster(c) {
  c.instructors[1].latitude = 12.05; // the only active instructor, ~5.6 km
  NON_ACTIVE_ROSTER.forEach(([label, patch], n) => {
    const id = nonActiveId(n);
    c.instructors.push(instructor(id, { name: `Nearby ${label}`, ...patch }));
    c.zones.push({ instructor_id: id, coordinates: ring, is_rough: false });
  });
}
test("search lists only active instructors; non-active ones never appear, even when nearer", async () => {
  const { c, calls } = setup();
  mixedRoster(c);
  const r = await search();
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.body.candidates.map((i) => i.id),
    [ids.candidate],
  );
  // Filtered BEFORE ranking: the 0 km non-active instructors cannot satisfy the
  // 3 km radius stage, so the search widens to the active instructor at 8 km.
  assert.equal(r.body.stage, 8);
  assert.equal(r.body.reasons["Trainer unavailable"], NON_ACTIVE_ROSTER.length);
  const body = JSON.stringify(r.body);
  for (const [label] of NON_ACTIVE_ROSTER)
    assert.ok(!body.includes(`Nearby ${label}`), label);
  // Addresses are only ever looked up for instructors that survived ranking.
  const lookups = calls.filter((x) => x.name === "table:Instructor.select");
  assert.equal(lookups.length, 1);
  assert.deepEqual(lookups[0].params.values, [ids.candidate]);
});
test("each eligible instructor carries their registered address next to the existing distance", async () => {
  const { c, calls } = setup({
    addresses: { [ids.candidate]: "  12 MG Road, Indiranagar, Bengaluru " },
  });
  c.instructors[1].latitude = 12.01;
  const r = await search();
  assert.equal(r.status, 200);
  const [candidate] = r.body.candidates;
  assert.equal(candidate.id, ids.candidate);
  assert.equal(candidate.address, "12 MG Road, Indiranagar, Bengaluru");
  assert.equal(typeof candidate.distanceKm, "number");
  assert.ok(candidate.distanceKm > 0 && candidate.distanceKm < 3);
  const lookups = calls.filter((x) => x.name === "table:Instructor.select");
  assert.deepEqual(lookups[0].params, {
    columns: "id_instructor,address",
    column: "id_instructor",
    values: [ids.candidate],
  });
});
test("address enrichment never changes membership or order, and degrades safely", async () => {
  // ids.candidate sits at the learner's coordinates (0 km); `farther` is ~1.1 km.
  const farther = "10000000-0000-4000-8000-000000000099";
  const withFarther = (c) => {
    c.instructors.push(
      instructor(farther, { name: "Farther", latitude: 12.01 }),
    );
    c.zones.push({
      instructor_id: farther,
      coordinates: ring,
      is_rough: false,
    });
  };
  for (const [options, expected] of [
    [{}, [null, null]], // no address recorded for anyone
    [
      { addresses: { [ids.candidate]: "   ", [farther]: "Koramangala" } },
      [null, "Koramangala"], // blank is "not recorded", never an empty string
    ],
    [
      { addressLookupError: { code: "42703", message: "lookup failed" } },
      [null, null], // a failed lookup must not fail a valid search
    ],
  ]) {
    const { c } = setup(options);
    withFarther(c);
    const r = await search();
    assert.equal(r.status, 200);
    // Existing distance-first order is untouched by the address lookup.
    assert.deepEqual(
      r.body.candidates.map((i) => i.id),
      [ids.candidate, farther],
    );
    assert.deepEqual(
      r.body.candidates.map((i) => i.address),
      expected,
    );
  }
});
test("address lookup is skipped when there is nothing to enrich", async () => {
  const { c, calls } = setup();
  c.instructors[1].status = "inactive";
  const r = await search();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.candidates, []);
  assert.ok(!calls.some((x) => x.name === "table:Instructor.select"));
});
test("the Edge response filters by saved learner timing even when a client requests relaxed matching", async () => {
  const { c, calls } = setup();
  c.preferences = [{ day_of_week: 2, time_slot: "6-9" }];
  c.strict_preferences = false;
  let result = await request({
    action: "search",
    scheduleId: 101,
    strict_preferences: false,
    preferences: [{ day_of_week: 3, time_slot: "9-12" }],
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.strictPreferences, true);
  // Discovery shows eligible alternatives in the learner's actual Tuesday
  // windows, rather than forcing the original Wednesday appointment.
  assert.ok(result.body.candidates.length);
  assert.equal(result.body.escalation, undefined);
  assert.ok(
    result.body.candidates
      .flatMap((i) => i.slots)
      .every(
        (s) =>
          s.date === "2030-01-01" &&
          s.start_time >= "06:00" &&
          s.end_time <= "09:00" &&
          s.preferred,
      ),
  );
  c.instructors[1].unavailability = [{ day_of_week: "tuesday", all_day: true }];
  result = await search();
  assert.equal(result.body.candidates.length, 0);
  assert.ok(!calls.some((c) => c.name === "assign_trainer_slot"));
  noDecisions(calls);
});
test("preference-first discovery excludes nearer trainers with wrong timing or language even if browser asks to relax choices", async () => {
  const { c, calls } = setup();
  c.strict_preferences = false;
  c.preferences = [{ day_of_week: 2, time_slot: "6-9" }];
  c.learner.coverage_preferences = {
    transmission: "manual",
    languages: ["Kannada"],
  };
  c.instructors[1].languages = ["English"];
  const wrongTime = "10000000-0000-4000-8000-000000000003",
    matching = "10000000-0000-4000-8000-000000000004";
  c.instructors.push({
    ...c.instructors[1],
    id_instructor: wrongTime,
    languages: ["Kannada"],
    unavailability: [
      {
        day_of_week: "tuesday",
        booked_start_time: "06:00",
        booked_end_time: "09:00",
      },
    ],
  });
  c.instructors.push({
    ...c.instructors[1],
    id_instructor: matching,
    latitude: 12.036,
    languages: ["Kannada"],
    unavailability: [],
  });
  c.zones.push(
    ...[wrongTime, matching].map((instructor_id) => ({
      ...c.zones[0],
      instructor_id,
    })),
  );
  const r = await request({
    action: "search",
    scheduleId: 101,
    strict_preferences: false,
    preferences: [{ day_of_week: 3, time_slot: "9-12" }],
    coverage_preferences: { languages: ["English"] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.stage, 5);
  assert.deepEqual(
    r.body.candidates.map((i) => i.id),
    [matching],
  );
  assert.ok(
    r.body.candidates[0].slots.every(
      (s) =>
        s.date === "2030-01-01" &&
        s.start_time >= "06:00" &&
        s.end_time <= "09:00" &&
        s.preferred,
    ),
  );
  assert.ok(
    !calls.some((c) => /assign_trainer_slot|ops_override/.test(c.name)),
  );
});
test("the Edge response uses the DB-saved class when preferences are absent, never a forged browser time", async () => {
  const { c } = setup();
  c.preferences = [];
  const result = await request({
    action: "search",
    scheduleId: 101,
    date: "2030-01-03",
    start_time: "07:00",
    end_time: "08:00",
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.availabilitySource, "scheduled_class");
  assert.equal(result.body.candidates.length, 1);
  assert.deepEqual(result.body.candidates[0].slots, [
    {
      date: c.schedule.date,
      start_time: c.schedule.start_time,
      end_time: c.schedule.end_time,
      preferred: false,
    },
  ]);
  assert.deepEqual(c.preferences, []);
});

for (const metrics of [
  { reschedule_count: 3, trainer_missed_count: 0 },
  { reschedule_count: 0, trainer_missed_count: 1 },
])
  test(`Active pair incidents use persisted Phase 0 evidence in discovery and search ${JSON.stringify(metrics)}`, async () => {
    const { c, calls } = setup({ sourceStatus: "active" });
    c.detection_signals = [
      {
        instructor_id: ids.source,
        learner_id: ids.learner,
        is_affected: true,
        ...metrics,
      },
    ];
    const result = await request({
      action: "affected",
      instructorId: ids.source,
    });
    assert.equal(result.body.learners.length, 1);
    assert.deepEqual(result.body.learners[0].detection, c.detection_signals[0]);
    assert.ok((await search()).body.candidates.length);
    noDecisions(calls);
  });
test("browser-supplied incident counters cannot manufacture eligibility", async () => {
  setup({ sourceStatus: "active" });
  const r = await request({
    action: "search",
    scheduleId: 101,
    detection_signals: [
      {
        instructor_id: ids.source,
        learner_id: ids.learner,
        reschedule_count: 3,
        trainer_missed_count: 1,
        is_affected: true,
      },
    ],
  });
  assert.equal(r.body.candidates.length, 0);
});

test("instructor selection revalidates current affected classes, including approved leave", async () => {
  let s = setup({ sourceStatus: "active" });
  assert.equal(
    (await request({ action: "affected", instructorId: ids.source })).body
      .learners.length,
    0,
  );
  const unavailable = await search();
  assert.equal(unavailable.body.candidates.length, 0);
  assert.match(
    JSON.stringify(unavailable.body.reasons),
    /Current instructor is available/,
  );
  noDecisions(s.calls);
  s = setup({ sourceStatus: "active", approvedLeave: true });
  assert.equal(
    (await request({ action: "affected", instructorId: ids.source })).body
      .learners.length,
    1,
  );
  assert.ok((await search()).body.candidates.length);
  noDecisions(s.calls);
});
for (const options of [
  { paymentLocked: true },
  { tentative: true },
  { cancelled: true },
])
  test(`direct search still fails closed for ${JSON.stringify(options)}`, async () => {
    const { calls } = setup(options);
    const result = await search();
    assert.equal(result.status, 200);
    assert.equal(result.body.candidates.length, 0);
    noDecisions(calls);
  });
for (const action of ["prepareDecision", "respondDecision", "myDecisions"])
  test(`retired ${action} cannot collect, list or update learner choices`, async () => {
    const { calls } = setup({ allowed: false });
    assert.equal(
      (await request({ action, id: ids.actor, state: "NEW_INSTRUCTOR" }))
        .status,
      410,
    );
    assert.equal(calls.length, 0);
  });
for (const action of ["assign", "retryNotifications"])
  test(`${action} does not create bookings, assignments or messages`, async () => {
    const { calls } = setup();
    assert.equal((await request({ action, scheduleId: 101 })).status, 410);
    noDecisions(calls);
    assert.ok(
      !calls.some((c) => c.name === "get_trainer_reallocation_context"),
    );
  });
test("forged browser fields do not bypass manager permission or availability", async () => {
  const { calls } = setup({ allowed: false });
  assert.equal(
    (
      await request({
        action: "search",
        scheduleId: 101,
        state: "NEW_INSTRUCTOR",
        approved: true,
      })
    ).status,
    403,
  );
  assert.ok(!calls.some((c) => c.name === "get_trainer_reallocation_context"));
});
for (const action of ["confirm", "override", "alternatives"])
  test(`the removed ${action} flow is retired even for a manager with valid-looking booking input`, async () => {
    const { calls, c } = setup();
    const r = await request({
      action,
      scheduleId: 101,
      replacementId: ids.candidate,
      expected: c.schedule,
      slot: c.schedule,
      reason: "Previously valid reason",
      mode: "reschedule",
    });
    assert.equal(r.status, 410);
    assert.match(
      r.body.error,
      /only displays eligible instructors and available slots/,
    );
    assert.ok(!calls.some((c) => c.name !== "can_reallocate_trainers"));
  });
for (const action of ["confirm", "override"])
  test(`unauthorized Support cannot ${action}`, async () => {
    const { calls } = setup({ allowed: false });
    assert.equal(
      (await request({ action, scheduleId: 101, replacementId: ids.candidate }))
        .status,
      403,
    );
    assert.ok(!calls.some((c) => c.name !== "can_reallocate_trainers"));
  });
test("search resolves each selected class's current instructor from its Schedule record, not a learner or browser source", async () => {
  const { c, calls } = setup();
  // A stale learner-level association must not control either class search.
  c.learner.instructor_id = ids.source;
  const first = await request({ action: "search", scheduleId: 101 });
  assert.equal(first.status, 200);
  assert.deepEqual(
    first.body.candidates.map((i) => i.id),
    [ids.candidate],
  );

  c.schedule.id = 102;
  c.schedule.instructor_id = ids.candidate;
  c.instructors[1].status = "on_break";
  c.instructors[0].status = "active";
  c.instructors[0].enabled = true;
  c.zones.push({
    instructor_id: ids.source,
    coordinates: ring,
    is_rough: false,
  });
  const second = await request({
    action: "search",
    scheduleId: 102,
    instructorId: ids.source,
  });
  assert.equal(second.status, 200);
  assert.deepEqual(
    second.body.candidates.map((i) => i.id),
    [ids.source],
  );
  assert.deepEqual(
    calls
      .filter((call) => call.name === "get_trainer_reallocation_context")
      .map((call) => call.params.p_schedule_id),
    [101, 102],
  );
  assert.ok(
    !calls.some((call) => /assign_trainer_slot|ops_override/.test(call.name)),
  );
});

test("discovery restores the complete nearby eligible list rather than a three-trainer cutoff", async () => {
  const { c, calls } = setup();
  for (let i = 3; i < 7; i++) {
    const id = `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    c.instructors.push({
      ...c.instructors[1],
      id_instructor: id,
      name: `Eligible ${i}`,
    });
    c.zones.push({ ...c.zones[0], instructor_id: id });
  }
  const r = await search();
  assert.equal(r.status, 200);
  assert.equal(r.body.candidates.length, 5);
  assert.ok(r.body.candidates.every((i) => i.slots.length > 1));
  assert.ok(
    !calls.some((c) =>
      /assign_trainer_slot|ops_override_trainer_coverage/.test(c.name),
    ),
  );
});

const identity = (c) =>
  Object.fromEntries(
    [
      "id",
      "learner_id",
      "instructor_id",
      "date",
      "start_time",
      "end_time",
      "status",
    ].map((k) => [k, c.schedule[k]]),
  );
async function rescheduleInput(c, index = 0) {
  const r = await search(),
    candidate = r.body.candidates[index];
  return {
    action: "reschedule",
    scheduleId: 101,
    replacementId: candidate.id,
    slot: candidate.slots[0],
    expected: identity(c),
    reason: "Support changed the class to the learner-selected time",
  };
}
test("selected-slot rescheduling reuses the existing atomic RPC with authenticated actor, fresh fingerprint and mandatory note", async () => {
  const { c, calls } = setup(),
    body = await rescheduleInput(c);
  const r = await request({ ...body, actor: "forged", fingerprint: "forged" });
  assert.equal(r.status, 200);
  const write = calls.find((c) => c.name === "assign_trainer_slot");
  assert.deepEqual(write.params, {
    p_schedule_id: 101,
    p_replacement_id: body.replacementId,
    p_date: body.slot.date,
    p_start: body.slot.start_time,
    p_end: body.slot.end_time,
    p_reason: `trainer_unavailable\n${body.reason}`,
    p_actor: ids.actor,
    p_today: write.params.p_today,
    p_fingerprint: "fresh-snapshot",
  });
  assert.equal(write.key, "service");
});
test("remaining eligible instructors after the top three can also be rescheduled", async () => {
  const { c, calls } = setup();
  for (let i = 3; i < 7; i++) {
    const id = `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    c.instructors.push({
      ...c.instructors[1],
      id_instructor: id,
      name: `Eligible ${i}`,
    });
    c.zones.push({ ...c.zones[0], instructor_id: id });
  }
  const body = await rescheduleInput(c, 4);
  assert.equal((await request(body)).status, 200);
  assert.equal(
    calls.find((c) => c.name === "assign_trainer_slot").params.p_replacement_id,
    body.replacementId,
  );
});
for (const [label, change] of [
  [
    "missing reason",
    (b) => {
      b.reason = "   ";
    },
  ],
  [
    "missing slot",
    (b) => {
      b.slot = undefined;
    },
  ],
  [
    "forged interval",
    (b) => {
      b.slot = { ...b.slot, end_time: "23:00" };
    },
  ],
  [
    "stale learner",
    (b) => {
      b.expected = { ...b.expected, learner_id: "another" };
    },
  ],
])
  test(`rescheduling rejects ${label} without any class write`, async () => {
    const { c, calls } = setup(),
      body = await rescheduleInput(c);
    change(body);
    assert.ok([400, 409].includes((await request(body)).status));
    assert.ok(!calls.some((c) => c.name === "assign_trainer_slot"));
  });
for (const [label, change] of [
  [
    "changed preferences",
    (c) => {
      c.preferences = [{ day_of_week: 3, time_slot: "18-21" }];
    },
  ],
  [
    "new booking",
    (c, b) => {
      c.schedules.push({
        ...c.schedule,
        id: 999,
        instructor_id: b.replacementId,
        learner_id: "other",
        date: b.slot.date,
        start_time: b.slot.start_time,
        end_time: b.slot.end_time,
      });
    },
  ],
  [
    "trainer unavailable",
    (c) => {
      c.instructors[1].status = "on_break";
    },
  ],
  [
    "payment lock",
    (c) => {
      c.payment_locked = true;
    },
  ],
])
  test(`rescheduling rechecks ${label} from the database snapshot`, async () => {
    const { c, calls } = setup(),
      body = await rescheduleInput(c);
    change(c, body);
    assert.equal((await request(body)).status, 409);
    assert.ok(!calls.some((c) => c.name === "assign_trainer_slot"));
  });
test("a concurrent SQL rejection is an error, never a successful reschedule", async () => {
  const { c } = setup(),
    body = await rescheduleInput(c);
  c.assignmentError = {
    code: "23P01",
    message: "Selected slot is already booked",
  };
  const r = await request(body);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /already booked/);
});
test("rescheduling still requires real manager permission", async () => {
  const { calls } = setup({ allowed: false });
  assert.equal(
    (await request({ action: "reschedule", scheduleId: 101 })).status,
    403,
  );
  assert.ok(!calls.some((c) => c.name === "get_trainer_reallocation_context"));
});
test("invalid IDs/actions/methods are rejected", async () => {
  setup();
  for (const body of [
    { action: "affected", instructorId: "bad" },
    { action: "search", scheduleId: "101" },
    { action: "search", scheduleId: -1 },
    { action: "unknown" },
  ])
    assert.equal((await request(body)).status, 400);
  assert.equal((await request({}, "GET")).status, 405);
});
test("missing coverage RPCs produce an actionable setup error, not an empty list", async () => {
  setup({ missing: true });
  const result = await search();
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "TRAINER_REALLOCATION_NOT_CONFIGURED");
  assert.doesNotMatch(result.body.error, /learner decision/i);
});
test("repeated discovery never prepares or changes historical requests", async () => {
  const { calls } = setup();
  for (let i = 0; i < 3; i++)
    assert.equal(
      (await request({ action: "affected", instructorId: ids.source })).status,
      200,
    );
  noDecisions(calls);
  assert.equal(
    calls.filter((c) => c.name === "get_trainer_reallocation_progress").length,
    3,
  );
});

// ---------------------------------------------------------------------------
// Resolving an existing "No Replacement Found" escalation
// ---------------------------------------------------------------------------
const ESCALATION_ACTIONS = [
  "overrideSearch",
  "overrideAssign",
  "escalationRescheduleSearch",
  "escalationReschedule",
];
const writes = (calls) =>
  calls.filter((c) =>
    /^(assign_trainer_slot|ops_override_trainer_coverage|mark_trainer_no_replacement)$/.test(
      c.name,
    ),
  );
const overrideBody = (c, extra = {}) => ({
  action: "overrideAssign",
  scheduleId: 101,
  replacementId: ids.candidate,
  expected: identity(c),
  reason: "  Support approved a pickup outside the usual area  ",
  ...extra,
});
const rescheduleSearchBody = {
  action: "escalationRescheduleSearch",
  scheduleId: 101,
};
async function escalationRescheduleBody(
  c,
  pick = (slots) => slots[0],
  extra = {},
) {
  const r = await request(rescheduleSearchBody);
  assert.equal(r.status, 200);
  const candidate = r.body.candidates[0];
  return {
    action: "escalationReschedule",
    scheduleId: 101,
    replacementId: candidate.id,
    slot: pick(candidate.slots),
    expected: identity(c),
    reason: "Learner agreed to a later slot",
    ...extra,
  };
}

test("override search lists relaxed-zone instructors nearest first and never writes", async () => {
  const { calls, c } = setup({
    escalated: true,
    addresses: { [ids.candidate]: "12 MG Road" },
  });
  c.zones = []; // nobody covers the pickup: the normal search is empty
  c.instructors.push(
    instructor("10000000-0000-4000-8000-000000000020", {
      name: "Nearer",
      latitude: 12.001,
      longitude: 77,
    }),
  );
  c.instructors[1].latitude = 12.05;
  const r = await request({ action: "overrideSearch", scheduleId: 101 });
  assert.equal(r.status, 200);
  assert.equal(r.body.zoneRelaxed, true);
  assert.deepEqual(
    r.body.candidates.map((x) => x.name),
    ["Nearer", "Replacement"],
  );
  assert.equal(r.body.candidates[1].address, "12 MG Road");
  assert.ok(r.body.candidates.every((x) => x.inServiceArea === false));
  // The class time is unchanged for every candidate.
  assert.ok(
    r.body.candidates.every(
      (x) => x.slots.length === 1 && x.slots[0].start_time === "10:00:00",
    ),
  );
  assert.equal(writes(calls).length, 0, "a search never writes or escalates");
});

test("an instructor booked at the original time is not offered for override", async () => {
  const { c } = setup({ escalated: true });
  c.zones = [];
  c.schedules.push({
    ...c.schedule,
    id: 900,
    learner_id: "20000000-0000-4000-8000-0000000000ff",
    instructor_id: ids.candidate,
  });
  const r = await request({ action: "overrideSearch", scheduleId: 101 });
  assert.equal(r.status, 200);
  assert.equal(r.body.candidates.length, 0);
});

for (const action of ESCALATION_ACTIONS)
  test(`${action} refuses a class with no open escalation (it can never create one)`, async () => {
    const { calls, c } = setup(); // no active_case
    const r = await request({
      action,
      scheduleId: 101,
      replacementId: ids.candidate,
      expected: identity(c),
      reason: "A valid reason",
      slot: c.schedule,
    });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /no open No Replacement escalation/);
    assert.equal(writes(calls).length, 0);
  });

for (const status of ["pending", "reallocated", "awaiting_acceptance"])
  test(`${status} is not an open no-replacement escalation`, async () => {
    const { calls, c } = setup({ escalated: true });
    c.active_case.status = status;
    const r = await request({ action: "overrideSearch", scheduleId: 101 });
    assert.equal(r.status, 409);
    assert.equal(writes(calls).length, 0);
  });

for (const action of ESCALATION_ACTIONS)
  test(`unauthorized Support cannot ${action}`, async () => {
    const { calls } = setup({ allowed: false, escalated: true });
    assert.equal(
      (
        await request({
          action,
          scheduleId: 101,
          replacementId: ids.candidate,
          reason: "A valid reason",
        })
      ).status,
      403,
    );
    assert.ok(!calls.some((c) => c.name !== "can_reallocate_trainers"));
  });

test("override reuses the existing atomic RPC as the signed-in user, with a fresh fingerprint and the mandatory note", async () => {
  const { calls, c } = setup({ escalated: true });
  c.zones = [];
  const r = await request(
    overrideBody(c, {
      // Forged browser fields must be ignored, never trusted.
      actor: "forged",
      fingerprint: "forged",
      slot: { date: "2031-01-01", start_time: "01:00", end_time: "02:00" },
      date: "2031-01-01",
      start_time: "01:00:00",
    }),
  );
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, {
    id: "case-1",
    schedule_id: 101,
    status: "reallocated",
  });
  assert.doesNotMatch(JSON.stringify(r.body), /PRIVATE|changes/);
  const [write, ...rest] = writes(calls);
  assert.equal(rest.length, 0, "exactly one write");
  assert.equal(write.name, "ops_override_trainer_coverage");
  // Runs under the caller's JWT (anon key + Authorization), not the service key.
  assert.equal(write.key, "anon");
  assert.deepEqual(write.params, {
    p_schedule_id: 101,
    p_replacement_id: ids.candidate,
    // Only the SAME class date/time identity, read from the fresh server context.
    p_expected: {
      id: 101,
      instructor_id: ids.source,
      date: c.schedule.date,
      start_time: c.schedule.start_time,
      end_time: c.schedule.end_time,
      status: "booked",
    },
    p_fingerprint: "fresh-snapshot",
    p_note: "Support approved a pickup outside the usual area",
  });
  assert.ok(!calls.some((x) => x.name === "assign_trainer_slot"));
  assert.ok(!calls.some((x) => x.name === "mark_trainer_no_replacement"));
});

test("override validates the reason and instructor before any write", async () => {
  const { calls, c } = setup({ escalated: true });
  c.zones = [];
  for (const body of [
    overrideBody(c, { reason: "" }),
    overrideBody(c, { reason: "   " }),
    overrideBody(c, { reason: "ab" }),
    overrideBody(c, { reason: "x".repeat(481) }),
    overrideBody(c, { reason: 42 }),
    overrideBody(c, { reason: undefined }),
    overrideBody(c, { replacementId: "not-a-uuid" }),
    overrideBody(c, { replacementId: undefined }),
  ])
    assert.equal((await request(body)).status, 400, JSON.stringify(body));
  assert.equal(writes(calls).length, 0);
  // 3 and 480 characters are the inclusive limits.
  assert.equal((await request(overrideBody(c, { reason: "abc" }))).status, 200);
  assert.equal(
    (await request(overrideBody(c, { reason: "x".repeat(480) }))).status,
    200,
  );
});

test("override rejects a stale class identity and an instructor no longer available at that time", async () => {
  const { calls, c } = setup({ escalated: true });
  c.zones = [];
  const stale = overrideBody(c);
  stale.expected = { ...stale.expected, start_time: "09:00:00" };
  assert.equal((await request(stale)).status, 409);
  assert.equal(
    (await request(overrideBody(c, { expected: undefined }))).status,
    409,
  );
  // Now booked at that exact time: not in the fresh list, so never committed.
  c.schedules.push({
    ...c.schedule,
    id: 900,
    learner_id: "20000000-0000-4000-8000-0000000000ff",
    instructor_id: ids.candidate,
  });
  const r = await request(overrideBody(c));
  assert.equal(r.status, 409);
  assert.match(r.body.error, /no longer available at the original class time/);
  assert.equal(writes(calls).length, 0);
});

test("override is limited to a booked class (a cancelled recovery class uses the other workflow)", async () => {
  const { calls, c } = setup({ escalated: true });
  c.zones = [];
  c.schedule.status = "cancelled";
  c.active_case.status = "rejected";
  const r = await request(overrideBody(c));
  assert.equal(r.status, 409);
  assert.match(r.body.error, /needs a booked class/);
  assert.equal(writes(calls).length, 0);
});

test("a database rejection (stale fingerprint, overlap, missing escalation) is surfaced, not swallowed", async () => {
  for (const [error, status] of [
    [
      { code: "40001", message: "Availability changed. Refresh and retry." },
      409,
    ],
    [
      { code: "23514", message: "Replacement unavailable: no_available_slot" },
      409,
    ],
    [
      {
        code: "P0001",
        message: "An open no-replacement escalation is required",
      },
      409,
    ],
    [{ code: "42501", message: "Scheduling permission required" }, 403],
  ]) {
    const { c } = setup({ escalated: true });
    c.zones = [];
    c.assignmentError = error;
    const r = await request(overrideBody(c));
    assert.equal(r.status, status);
    assert.equal(r.body.error, error.message);
  }
});

test("reschedule search checks learner availability inside the reschedule window and never writes", async () => {
  const { calls, c } = setup({ escalated: true });
  // 2030-01-02 is a Wednesday; the learner only confirmed Wednesday afternoons.
  c.preferences = [{ day_of_week: 3, time_slot: "12-15" }];
  const r = await request(rescheduleSearchBody);
  assert.equal(r.status, 200);
  assert.equal(r.body.availabilitySource, "learner_preferences");
  assert.deepEqual(r.body.rescheduleWindow, {
    from: "2030-01-02",
    to: "2030-01-09",
  });
  const slots = r.body.candidates.flatMap((x) => x.slots);
  assert.ok(slots.length > 0);
  assert.deepEqual([...new Set(slots.map((s) => s.date))].sort(), [
    "2030-01-02",
    "2030-01-09",
  ]);
  assert.ok(
    slots.every((s) => s.start_time >= "12:00" && s.end_time <= "15:00"),
  );
  assert.ok(
    !slots.some((s) => s.date === "2030-01-02" && s.start_time === "10:00"),
  );
  assert.equal(writes(calls).length, 0);
});

test("reschedule without any learner availability fails closed instead of guessing", async () => {
  const { calls, c } = setup({ escalated: true });
  c.preferences = [];
  const r = await request(rescheduleSearchBody);
  assert.equal(r.status, 200);
  assert.equal(r.body.candidates.length, 0);
  assert.equal(r.body.marketSearchComplete, false);
  assert.match(
    Object.keys(r.body.reasons).join(),
    /availability missing or invalid/,
  );
  assert.equal(writes(calls).length, 0);
});

test("reschedule keeps the normal service area (only the override relaxes it)", async () => {
  const { c } = setup({ escalated: true });
  c.zones = [];
  const r = await request(rescheduleSearchBody);
  assert.equal(r.body.candidates.length, 0);
});

test("reschedule reuses the existing atomic assignment RPC with the authenticated actor, fresh fingerprint and mandatory note", async () => {
  const { calls, c } = setup({ escalated: true });
  const body = await escalationRescheduleBody(
    c,
    (slots) => slots.find((s) => s.date === "2030-01-03"),
    { actor: "forged", fingerprint: "forged", p_actor: "forged" },
  );
  const r = await request(body);
  assert.equal(r.status, 200);
  const [write, ...rest] = writes(calls);
  assert.equal(rest.length, 0, "exactly one write");
  assert.equal(write.name, "assign_trainer_slot");
  assert.equal(write.key, "service");
  assert.deepEqual(write.params, {
    p_schedule_id: 101,
    p_replacement_id: body.replacementId,
    p_date: "2030-01-03",
    p_start: body.slot.start_time,
    p_end: body.slot.end_time,
    p_reason: "trainer_unavailable\nLearner agreed to a later slot",
    p_actor: ids.actor,
    p_today: write.params.p_today,
    p_fingerprint: "fresh-snapshot",
  });
  assert.ok(!calls.some((x) => x.name === "ops_override_trainer_coverage"));
  assert.ok(!calls.some((x) => x.name === "mark_trainer_no_replacement"));
});

test("reschedule only commits a slot freshly returned inside the window", async () => {
  const { calls, c } = setup({ escalated: true });
  const base = await escalationRescheduleBody(c);
  for (const slot of [
    // Outside the 7-day window.
    { date: "2030-01-20", start_time: "12:00", end_time: "13:00" },
    // The original time: a reschedule must move the class.
    { date: "2030-01-02", start_time: "10:00:00", end_time: "11:00:00" },
    { date: "2030-01-02", start_time: "10:00", end_time: "11:00" },
    // Fabricated / off-grid.
    { date: base.slot.date, start_time: "12:07", end_time: "13:07" },
    // Wrong duration.
    {
      date: base.slot.date,
      start_time: base.slot.start_time,
      end_time: "23:00",
    },
    undefined,
  ]) {
    const r = await request({ ...base, slot });
    assert.equal(r.status, 409, JSON.stringify(slot));
    assert.match(
      r.body.error,
      /no longer available, outside the reschedule window/,
    );
  }
  assert.equal(writes(calls).length, 0);
});

test("reschedule validates the reason, instructor and class identity before writing", async () => {
  const { calls, c } = setup({ escalated: true });
  const base = await escalationRescheduleBody(c);
  for (const [patch, status] of [
    [{ reason: "" }, 400],
    [{ reason: "no" }, 400],
    [{ reason: "x".repeat(481) }, 400],
    [{ replacementId: "bad" }, 400],
    [{ expected: { ...base.expected, date: "2030-02-02" } }, 409],
    [{ expected: undefined }, 409],
    [{ replacementId: "10000000-0000-4000-8000-0000000000aa" }, 409],
  ])
    assert.equal(
      (await request({ ...base, ...patch })).status,
      status,
      JSON.stringify(patch),
    );
  assert.equal(writes(calls).length, 0);
});

test("a reschedule database rejection leaves the escalation untouched and is surfaced", async () => {
  const { calls, c } = setup({ escalated: true });
  const base = await escalationRescheduleBody(c);
  c.assignmentError = {
    code: "23P01",
    message: "Reallocated instructor or learner slot is already booked",
  };
  const r = await request(base);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /already booked/);
  assert.equal(
    calls.filter((x) => x.name === "mark_trainer_no_replacement").length,
    0,
  );
});

test("the old override/alternatives actions stay retired alongside the new escalation actions", async () => {
  for (const action of ["confirm", "override", "alternatives"]) {
    const { calls, c } = setup({ escalated: true });
    const r = await request({
      action,
      scheduleId: 101,
      replacementId: ids.candidate,
      expected: identity(c),
      reason: "Previously valid reason",
    });
    assert.equal(r.status, 410);
    assert.ok(!calls.some((x) => x.name !== "can_reallocate_trainers"));
  }
});

test("resolving never marks, inserts or duplicates an escalation across repeated attempts", async () => {
  const { calls, c } = setup({ escalated: true });
  c.zones = [];
  for (let i = 0; i < 3; i++) {
    await request({ action: "overrideSearch", scheduleId: 101 });
    await request(rescheduleSearchBody);
    await request(overrideBody(c));
  }
  assert.equal(
    calls.filter((x) => x.name === "mark_trainer_no_replacement").length,
    0,
  );
});

test("batched discovery authenticates once and returns the same sanitized projection as single discovery", async () => {
  const { calls } = setup();
  const one = await request({ action: "affected", instructorId: ids.source });
  calls.length = 0;
  const batch = await request({
    action: "affectedBatch",
    instructorIds: [ids.source, ids.candidate],
  });
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.results[0], {
    instructorId: ids.source,
    data: one.body,
  });
  assert.equal(
    batch.body.results[1].data.instructor.id_instructor,
    ids.candidate,
  );
  assert.equal(
    calls.filter((call) => call.name === "can_reallocate_trainers").length,
    1,
  );
  assert.equal(
    calls.filter((call) => call.name === "get_trainer_reallocation_progress")
      .length,
    2,
  );
  assert.ok(
    calls.every((call) =>
      ["can_reallocate_trainers", "get_trainer_reallocation_progress"].includes(
        call.name,
      ),
    ),
  );
  assert.doesNotMatch(JSON.stringify(batch.body), /PRIVATE|sla_due/);
});

for (const instructorIds of [
  [],
  ["invalid"],
  [ids.source, ids.source],
  Array(13).fill(ids.source),
  null,
])
  test(`batched discovery rejects invalid/oversized identities: ${JSON.stringify(instructorIds)}`, async () => {
    const { calls } = setup();
    assert.equal(
      (await request({ action: "affectedBatch", instructorIds })).status,
      400,
    );
    assert.ok(
      !calls.some((call) => call.name === "get_trainer_reallocation_progress"),
    );
  });

test("batched discovery keeps the existing authentication and manager permission guards", async () => {
  setup({ signedIn: false });
  assert.equal(
    (await request({ action: "affectedBatch", instructorIds: [ids.source] }))
      .status,
    401,
  );
  const { calls } = setup({ allowed: false });
  assert.equal(
    (await request({ action: "affectedBatch", instructorIds: [ids.source] }))
      .status,
    403,
  );
  assert.ok(
    !calls.some((call) => call.name === "get_trainer_reallocation_progress"),
  );
});

test("batched discovery isolates member failures and limits database concurrency to four", async () => {
  setup();
  const create = globalThis.__testClient;
  let active = 0,
    peak = 0;
  globalThis.__testClient = (...args) => {
    const client = create(...args);
    const rpc = client.rpc;
    client.rpc = async (name, params) => {
      if (name !== "get_trainer_reallocation_progress")
        return rpc(name, params);
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return params.p_instructor_id === ids.source
        ? { error: { message: "One instructor failed" } }
        : rpc(name, params);
    };
    return client;
  };
  const instructorIds = Array.from(
    { length: 12 },
    (_, i) => `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  );
  instructorIds[0] = ids.source;
  const r = await request({ action: "affectedBatch", instructorIds });
  assert.equal(r.status, 200);
  assert.equal(peak, 4);
  assert.equal(r.body.results.length, 12);
  assert.equal(r.body.results.filter((result) => result.error).length, 1);
  assert.equal(r.body.results[0].error, "One instructor failed");
  assert.ok(r.body.results.slice(1).every((result) => result.data));
});
