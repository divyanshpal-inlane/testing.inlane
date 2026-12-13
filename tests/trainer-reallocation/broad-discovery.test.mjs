// Offline only: node --test tests/trainer-reallocation/broad-discovery.test.mjs
// Trainer Reallocation instructor discovery lists EVERY active, non-backup
// instructor: no service-area / vehicle / transmission / language exclusion and
// no early stop at the first radius stage. Listing is not assigning: a listed
// instructor who cannot take the class has NO slots and a reason.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids, instructor, now, ring } from "./fixtures.mjs";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const load = async (entry) =>
  import(
    `data:text/javascript;base64,${Buffer.from(
      (
        await build({
          entryPoints: [entry],
          bundle: true,
          write: false,
          format: "esm",
          platform: "node",
        })
      ).outputFiles[0].text,
    ).toString("base64")}`
  );
const rules = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const label = await load("src/lib/trainer-reallocation/instructor-label.ts");
const bulk = await load("src/lib/trainer-reallocation/bulk.ts");
const {
  findAllInstructorReplacements,
  findBroadReplacements,
  findReplacements,
  coverageQueueRows,
  inCoverageView,
  replacementRankGroup,
} = rules;

// The learner's pickup is (12, 77); one degree of latitude is ~111.2 km.
const LAT = {
  km1: 12.009,
  km2: 12.018,
  km4: 12.036,
  km7: 12.063,
  km10: 12.09,
  km22: 12.2,
};
const idOf = (n) =>
  `10000000-0000-4000-8000-${String(n + 20).padStart(12, "0")}`;
function roster() {
  const c = context();
  c.instructors = [c.instructors[0]]; // only the (inactive) source instructor
  c.zones = [];
  return c;
}
function add(c, n, lat, overrides = {}, polygon = true) {
  const id = idOf(n);
  c.instructors.push(
    instructor(id, { name: `Candidate ${n}`, latitude: lat, ...overrides }),
  );
  if (polygon)
    c.zones.push({ instructor_id: id, coordinates: ring, is_rough: false });
  return id;
}
// A calendar restriction on every searched day: the instructor stays LISTED (they are
// eligible at the class time) but has no valid slot. Approved leave over the class would
// instead exclude them entirely.
const blockAllDays = (c, id) => {
  const i = c.instructors.find((x) => x.id_instructor === id);
  i.unavailability = [
    { start_date: "2030-01-01", end_date: "2030-01-10", range_all_day: true },
  ];
};
const listed = (r) => r.candidates.map((c) => c.id);
const byId = (r, id) => r.candidates.find((c) => c.id === id);
const assignable = (r) => r.candidates.filter((c) => c.slots.length > 0);

test("1. several instructors within 3 km: all of them are listed", () => {
  const c = roster();
  const a = add(c, 1, LAT.km1);
  const b = add(c, 2, LAT.km2);
  const d = add(c, 3, 12.004);
  const r = findAllInstructorReplacements(c, now);
  assert.deepEqual(listed(r).sort(), [a, b, d].sort());
  for (const x of r.candidates) assert.equal(x.radiusKm, 3);
  assert.deepEqual(
    r.candidates.map((x) => x.distanceKm),
    [...r.candidates.map((x) => x.distanceKm)].sort((p, q) => p - q),
  );
});
test("2. instructors within 3 km and within 5 km: both groups are listed, 3 km first", () => {
  const c = roster();
  const near = add(c, 1, LAT.km1);
  const mid = add(c, 2, LAT.km4);
  const r = findAllInstructorReplacements(c, now);
  assert.deepEqual(listed(r), [near, mid]);
  assert.deepEqual(
    r.candidates.map((x) => x.radiusKm),
    [3, 5],
  );
});
test("3. 3, 5 and 8 km groups are all listed together, nothing stops at the first stage", () => {
  const c = roster();
  const g1 = add(c, 1, LAT.km1);
  const g2 = add(c, 2, LAT.km4);
  const g3 = add(c, 3, LAT.km7);
  const r = findAllInstructorReplacements(c, now);
  assert.deepEqual(listed(r), [g1, g2, g3]);
  assert.deepEqual(
    r.candidates.map((x) => x.radiusKm),
    [3, 5, 8],
  );
  assert.deepEqual(r.searchedRadii, [3, 5, 8]);
  assert.equal(r.stage, "service-area");
  assert.equal(r.marketSearchComplete, true);
  // The original strict search stops at the first stage that has a match.
  assert.deepEqual(listed(findReplacements(c, now)), [g1]);
});
test("4. inside a verified polygon but beyond 8 km: listed with Matching Area only", () => {
  const c = roster();
  const far = add(c, 1, LAT.km10);
  const r = findAllInstructorReplacements(c, now);
  const x = byId(r, far);
  assert.ok(x, "must be listed");
  assert.equal(x.inServiceArea, true);
  assert.equal(x.radiusKm, null);
  assert.deepEqual(label.matchBadges(x), ["area"]);
  assert.ok(x.slots.length > 0);
});
test("5. outside the polygon but within 8 km: listed with Matching Radius only", () => {
  const c = roster();
  const near = add(c, 1, LAT.km7, {}, false);
  const r = findAllInstructorReplacements(c, now);
  const x = byId(r, near);
  assert.ok(x, "must be listed");
  assert.equal(x.inServiceArea, false);
  assert.equal(x.radiusKm, 8);
  assert.deepEqual(label.matchBadges(x), ["radius"]);
  assert.ok(x.slots.length > 0);
});
test("6. outside the polygon and beyond 8 km: still listed, no badge", () => {
  const c = roster();
  const far = add(c, 1, LAT.km22, {}, false);
  const r = findAllInstructorReplacements(c, now);
  const x = byId(r, far);
  assert.ok(x, "must be listed");
  assert.equal(x.inServiceArea, false);
  assert.equal(x.radiusKm, null);
  assert.deepEqual(label.matchBadges(x), []);
  assert.ok(x.distanceKm > 8);
  assert.ok(x.slots.length > 0);
});
test("an instructor in a polygon AND within 3 km carries both badges, once each", () => {
  const c = roster();
  const both = add(c, 1, LAT.km1);
  const x = byId(findAllInstructorReplacements(c, now), both);
  assert.equal(x.inServiceArea, true);
  assert.equal(x.radiusKm, 3);
  assert.deepEqual(label.matchBadges(x), ["area", "radius"]);
});
test("7. a vehicle mismatch does not exclude the instructor", () => {
  const c = roster();
  const noCar = add(c, 1, LAT.km1, { car_make: null, car_mode: null });
  const r = findAllInstructorReplacements(c, now);
  assert.ok(byId(r, noCar).slots.length > 0);
  // The strict search (still used by instructor leave) excludes them.
  assert.deepEqual(listed(findReplacements(c, now)), []);
});
test("a two-wheeler learner does not block the search", () => {
  const c = roster();
  c.enrollment.vehicle_type = "two_wheeler";
  const x = add(c, 1, LAT.km1);
  const r = findAllInstructorReplacements(c, now);
  assert.equal(r.marketSearchComplete, true);
  assert.ok(byId(r, x).slots.length > 0);
});
test("8. a transmission mismatch does not exclude the instructor", () => {
  const c = roster();
  c.learner.coverage_preferences = { transmission: "manual" };
  const automatic = add(c, 1, LAT.km1, { car_make: "automatic" });
  const r = findAllInstructorReplacements(c, now);
  assert.ok(byId(r, automatic).slots.length > 0);
  assert.deepEqual(listed(findReplacements(c, now)), []);
});
test("9. a language mismatch does not exclude the instructor", () => {
  const c = roster();
  c.learner.coverage_preferences = { languages: ["English"] };
  const kannada = add(c, 1, LAT.km1, { languages: ["Kannada"] });
  const none = add(c, 2, LAT.km2, { languages: null });
  const r = findAllInstructorReplacements(c, now);
  assert.ok(byId(r, kannada).slots.length > 0);
  assert.ok(byId(r, none).slots.length > 0);
  assert.deepEqual(listed(findReplacements(c, now)), []);
});
test("10. an instructor found by several searches (radius, polygon, same time) is listed once", () => {
  const c = roster();
  for (let n = 1; n <= 6; n++)
    add(
      c,
      n,
      [LAT.km1, LAT.km2, LAT.km4, LAT.km7, LAT.km10, LAT.km22][n - 1],
      {},
      n < 5,
    );
  const r = findAllInstructorReplacements(c, now);
  assert.equal(r.candidates.length, 6);
  assert.equal(new Set(listed(r)).size, 6);
  for (const x of r.candidates) {
    const keys = x.slots.map((s) => `${s.date}|${s.start_time}|${s.end_time}`);
    assert.equal(new Set(keys).size, keys.length, "slots must not repeat");
  }
  // The same-time search is merged into the single entry, not appended again.
  const alt = findBroadReplacements(c, now);
  assert.equal(alt.candidates.length, 6);
});
test("11a. an instructor booked at the class time is listed, but that time is never offered", () => {
  const c = roster();
  const busy = add(c, 1, LAT.km1);
  c.schedules.push({
    ...c.schedule,
    id: 900,
    learner_id: "someone-else",
    instructor_id: busy,
  });
  const r = findAllInstructorReplacements(c, now);
  const x = byId(r, busy);
  assert.ok(x, "listed");
  assert.ok(
    !x.slots.some(
      (s) => s.date === c.schedule.date && s.start_time.slice(0, 5) === "10:00",
    ),
    "the conflicting time must not be selectable",
  );
  // The travel buffer around the booking is also respected.
  assert.ok(
    !x.slots.some(
      (s) =>
        s.date === c.schedule.date &&
        ["09:30", "10:30", "10:00"].includes(s.start_time.slice(0, 5)),
    ),
  );
});
test("11d. the travel gap never blocks a FREE time in Trainer Reallocation: the affected class's own time stays selectable; strict searches and real overlaps still block", () => {
  const c = roster();
  const x = add(c, 1, LAT.km1);
  assert.ok(c.schedule.start_time.startsWith("10:00"));
  // Another learner's class ends exactly when the affected class starts: no
  // overlap, but inside the (30 minute) travel gap.
  c.schedules.push({
    ...c.schedule,
    id: 901,
    learner_id: "someone-else",
    instructor_id: x,
    start_time: "09:00:00",
    end_time: "10:00:00",
  });
  const own = (r) =>
    r.candidates
      .find((k) => k.id === x)
      ?.slots.some(
        (sl) =>
          sl.date === c.schedule.date && sl.start_time.slice(0, 5) === "10:00",
      );
  assert.equal(own(findAllInstructorReplacements(c, now)), true);
  assert.ok(
    !own(rules.findSameTimeReplacements(c, now)),
    "strict keeps the gap",
  );
  // A real overlap is still blocked.
  c.schedules[c.schedules.length - 1].end_time = "10:30:00";
  assert.ok(!own(findAllInstructorReplacements(c, now)));
});
test("11b. an instructor with a calendar restriction on every searched day is listed with NO slots and the real reason", () => {
  const c = roster();
  const away = add(c, 1, LAT.km1);
  blockAllDays(c, away);
  const r = findAllInstructorReplacements(c, now);
  const x = byId(r, away);
  assert.ok(x, "listed");
  assert.deepEqual(x.slots, []);
  assert.ok(x.unassignableReasons.length > 0);
  assert.match(x.unassignableReasons.join(" "), /leave|unavailab/i);
  assert.equal(label.canBeAssigned(x), false);
});
test("11c. an instructor at their daily class limit is listed with no slots and says why", () => {
  const c = roster();
  const full = add(c, 1, LAT.km1, { max_daily_classes: 1 });
  for (const date of ["2030-01-01", "2030-01-02", "2030-01-03"])
    c.schedules.push({
      ...c.schedule,
      id: 910 + Number(date.slice(-1)),
      learner_id: "someone-else",
      instructor_id: full,
      date,
      start_time: "07:00:00",
      end_time: "08:00:00",
    });
  const x = byId(findAllInstructorReplacements(c, now), full);
  assert.deepEqual(x.slots, []);
  assert.match(x.unassignableReasons.join(" "), /daily class limit/i);
});
test("inactive instructors, company backups and mandatory-gender mismatches are still not listed", () => {
  const c = roster();
  add(c, 1, LAT.km1, { status: "on_break" });
  add(c, 2, LAT.km1, { enabled: false });
  add(c, 3, LAT.km1, { is_company_instructor: true });
  add(c, 4, LAT.km1, { name: "Amanulla Khan" });
  c.female_preference = true;
  c.config.female_instructor_mode = "mandatory";
  add(c, 5, LAT.km1, { gender: "male" });
  const ok = add(c, 6, LAT.km1, { gender: "female" });
  const r = findAllInstructorReplacements(c, now);
  assert.deepEqual(listed(r), [ok]);
});
test("the five ordering groups are applied and nobody is dropped from a later group", () => {
  const c = roster();
  const g5b = add(c, 1, LAT.km22, {}, false); // outside polygon, > 8 km
  const g4 = add(c, 2, LAT.km10); // polygon, > 8 km
  const g3 = add(c, 3, LAT.km7, {}, false); // within 8 km
  const g2 = add(c, 4, LAT.km4); // within 5 km
  const g1b = add(c, 5, LAT.km2); // within 3 km
  const g1a = add(c, 6, LAT.km1, {}, false); // within 3 km, no polygon
  const g4NoLocation = add(c, 7, null); // polygon, no recorded location
  const g5NoLocation = add(c, 8, null, {}, false); // nothing known
  const r = findAllInstructorReplacements(c, now);
  assert.deepEqual(listed(r), [
    g1a,
    g1b,
    g2,
    g3,
    g4,
    g4NoLocation,
    g5b,
    g5NoLocation,
  ]);
  assert.deepEqual(
    r.candidates.map((x) => replacementRankGroup(x, r.searchedRadii)),
    [1, 1, 2, 3, 4, 4, 5, 5],
  );
  // An unknown location is never a fabricated 0 km.
  assert.equal(byId(r, g4NoLocation).distanceKm, null);
  assert.equal(byId(r, g4NoLocation).radiusKm, null);
});
test("a missing pickup location leaves distance and badges blank instead of hiding everyone", () => {
  const c = roster();
  c.learner.address_lat = null;
  const x = add(c, 1, LAT.km1);
  const r = findAllInstructorReplacements(c, now);
  assert.equal(r.marketSearchComplete, true);
  assert.equal(byId(r, x).distanceKm, null);
  assert.deepEqual(label.matchBadges(byId(r, x)), []);
  assert.ok(byId(r, x).slots.length > 0);
});
test("configured radii are used for the stages", () => {
  const c = roster();
  c.config.reallocation_search_radii_km = [1, 2, 4];
  const a = add(c, 1, 12.008); // ~0.9 km -> within 1
  const b = add(c, 2, 12.035); // ~3.9 km -> within 4
  const r = findAllInstructorReplacements(c, now);
  assert.deepEqual(r.searchedRadii, [1, 2, 4]);
  assert.equal(byId(r, a).radiusKm, 1);
  assert.equal(byId(r, b).radiusKm, 4);
});

// ---- 12. No Replacement vs Pending: discovering is not assigning -----------
const affected = (c) => ({
  instructor: c.instructors[0],
  learners: [
    {
      learner: c.learner,
      coverageStatus: "pending",
      schedules: [c.schedule],
      risk: "Reallocation Required",
      reallocationStatus: "Reallocation Required",
    },
  ],
  cases: [],
  history: [],
});
const classify = (c, search) => {
  const [row] = coverageQueueRows(
    [affected(c)],
    new Map([[c.schedule.id, search]]),
  );
  return {
    pending: inCoverageView(row, "pending"),
    noReplacement: inCoverageView(row, "no_replacement"),
  };
};
test("12a. a FAR instructor with a valid slot keeps the learner Pending (assignable) and lists them in No Replacement Found (no nearby option)", () => {
  const c = roster();
  add(c, 1, LAT.km22, {}, false); // outside polygon, beyond 8 km, wrong vehicle
  assert.deepEqual(classify(c, findAllInstructorReplacements(c, now)), {
    pending: true,
    noReplacement: true,
  });
});
test("12a2. a NEARBY instructor with a valid slot (matching radius) keeps the learner out of No Replacement Found", () => {
  const c = roster();
  add(c, 1, LAT.km1);
  assert.deepEqual(classify(c, findAllInstructorReplacements(c, now)), {
    pending: true,
    noReplacement: false,
  });
});
test("12a3. a nearby instructor who is only LISTED (no slot) is not a nearby replacement", () => {
  const c = roster();
  const near = add(c, 1, LAT.km1);
  blockAllDays(c, near);
  add(c, 2, LAT.km22, {}, false);
  assert.deepEqual(classify(c, findAllInstructorReplacements(c, now)), {
    pending: true,
    noReplacement: true,
  });
});
test("12b. instructors who are only LISTED (no valid slot) do not keep the learner Pending", () => {
  const c = roster();
  const away = add(c, 1, LAT.km1);
  blockAllDays(c, away);
  const r = findAllInstructorReplacements(c, now);
  assert.equal(r.candidates.length, 1, "the instructor is displayed");
  assert.equal(assignable(r).length, 0, "but nobody can be assigned");
  assert.equal(r.marketSearchComplete, true);
  assert.deepEqual(classify(c, r), { pending: false, noReplacement: true });
});
test("12c. an empty roster is No Replacement; an incomplete check never is", () => {
  const c = roster();
  assert.deepEqual(classify(c, findAllInstructorReplacements(c, now)), {
    pending: false,
    noReplacement: true,
  });
  const incomplete = roster();
  incomplete.coverage_config.reschedule_search_window_days = 7;
  incomplete.payment_locked = true;
  const r = findAllInstructorReplacements(incomplete, now);
  assert.equal(r.marketSearchComplete, false);
  assert.deepEqual(classify(incomplete, r), {
    pending: false,
    noReplacement: false,
  });
});
test("a mixed list classifies by the assignable instructors only", () => {
  const c = roster();
  const away = add(c, 1, LAT.km1);
  const ok = add(c, 2, LAT.km4);
  blockAllDays(c, away);
  const r = findAllInstructorReplacements(c, now);
  assert.deepEqual(listed(r), [away, ok], "the busy one is still listed first");
  assert.equal(assignable(r).length, 1);
  assert.deepEqual(classify(c, r), { pending: true, noReplacement: false });
});

// ---- Eligibility at the AFFECTED CLASS time -------------------------------
// The class is 2030-01-02 10:00-11:00 IST. The database reports, per instructor,
// whether they are confirmed active for the whole class with no overlapping
// approved leave (available_at_class_time). Without that evidence only a
// currently active instructor with no overlapping approved leave qualifies.
const approvedLeave = (instructorId, overrides = {}) => ({
  instructor_id: instructorId,
  status: "approved",
  from_date: "2030-01-02",
  to_date: "2030-01-02",
  all_day: false,
  start_time: "10:00:00",
  end_time: "11:00:00",
  ...overrides,
});
test("CT1. a currently ACTIVE instructor the database says is not available at the class time is excluded entirely", () => {
  const c = roster();
  const out = add(c, 1, LAT.km1, {
    available_at_class_time: false,
    status_at_class: "on_break",
  });
  const ok = add(c, 2, LAT.km4);
  const r = findAllInstructorReplacements(c, now);
  assert.deepEqual(listed(r), [ok]);
  assert.equal(byId(r, out), undefined, "the name must not be offered");
  assert.ok(r.reasons["Trainer unavailable"] >= 1);
});
test("CT2. a currently ON BREAK instructor confirmed active at the class time is listed and assignable", () => {
  const c = roster();
  const back = add(c, 1, LAT.km1, {
    status: "on_break",
    available_at_class_time: true,
    status_at_class: "active",
  });
  const x = byId(findAllInstructorReplacements(c, now), back);
  assert.ok(x, "listed");
  assert.ok(x.slots.length > 0);
});
test("CT3. a currently INACTIVE instructor confirmed active at the class time is listed and assignable", () => {
  const c = roster();
  const back = add(c, 1, LAT.km1, {
    status: "inactive",
    enabled: false,
    available_at_class_time: true,
    status_at_class: "active",
  });
  assert.ok(byId(findAllInstructorReplacements(c, now), back)?.slots.length);
});
test("CT4. without recorded evidence a non-active instructor is NOT assumed to return", () => {
  const c = roster();
  add(c, 1, LAT.km1, { status: "on_break" });
  add(c, 2, LAT.km1, { status: "inactive", enabled: false });
  add(c, 3, LAT.km1, { status: "suspended" });
  const ok = add(c, 4, LAT.km2);
  assert.deepEqual(listed(findAllInstructorReplacements(c, now)), [ok]);
});
test("CT5. approved leave overlapping ANY part of the class excludes the instructor entirely", () => {
  for (const [label, leave] of [
    ["the whole class", { start_time: "10:00:00", end_time: "11:00:00" }],
    ["the whole day", { all_day: true, start_time: null, end_time: null }],
    ["only the first half", { start_time: "09:00:00", end_time: "10:30:00" }],
    ["only the last half", { start_time: "10:30:00", end_time: "12:00:00" }],
    [
      "a window inside the class",
      { start_time: "10:15:00", end_time: "10:45:00" },
    ],
    [
      "a multi-day range containing the class",
      { from_date: "2030-01-01", to_date: "2030-01-05", all_day: true },
    ],
    [
      "leave with no usable hours",
      { all_day: false, start_time: null, end_time: null },
    ],
  ]) {
    const c = roster();
    const away = add(c, 1, LAT.km1);
    const ok = add(c, 2, LAT.km4);
    c.leaves = [approvedLeave(away, leave)];
    const r = findAllInstructorReplacements(c, now);
    assert.deepEqual(listed(r), [ok], label);
  }
});
test("CT6. leave that does not overlap the class (other time, other day, or only touching it) does not exclude the instructor", () => {
  for (const [label, leave] of [
    [
      "ends exactly when the class starts",
      { start_time: "09:00:00", end_time: "10:00:00" },
    ],
    [
      "starts exactly when the class ends",
      { start_time: "11:00:00", end_time: "12:00:00" },
    ],
    [
      "a different time of the same day",
      { start_time: "14:00:00", end_time: "16:00:00" },
    ],
    [
      "a different day",
      {
        from_date: "2030-01-03",
        to_date: "2030-01-03",
        all_day: true,
        start_time: null,
        end_time: null,
      },
    ],
  ]) {
    const c = roster();
    const here = add(c, 1, LAT.km1);
    c.leaves = [approvedLeave(here, leave)];
    assert.ok(byId(findAllInstructorReplacements(c, now), here), label);
  }
});
test("CT7. pending, rejected and cancelled leave are not approved leave", () => {
  for (const status of ["pending", "rejected", "cancelled"]) {
    const c = roster();
    const here = add(c, 1, LAT.km1);
    c.leaves = [
      approvedLeave(here, {
        status,
        all_day: true,
        start_time: null,
        end_time: null,
      }),
    ];
    const x = byId(findAllInstructorReplacements(c, now), here);
    assert.ok(x, `${status} leave must not exclude`);
    // It is a scheduling input only when approved, so slots on that day exist.
    assert.ok(x.slots.length > 0, status);
  }
});
test("CT8. the database's answer wins over the fallback in both directions", () => {
  const c = roster();
  const unavailable = add(c, 1, LAT.km1, { available_at_class_time: false });
  const available = add(c, 2, LAT.km2, { available_at_class_time: true });
  c.leaves = [
    approvedLeave(available),
    approvedLeave(unavailable, {
      start_time: "14:00:00",
      end_time: "15:00:00",
    }),
  ];
  const r = findAllInstructorReplacements(c, now);
  assert.equal(byId(r, unavailable), undefined);
  assert.ok(byId(r, available));
});
test("CT9. the strict matcher (instructor leave, Manual Recovery) still judges by CURRENT status only", () => {
  const c = roster();
  const back = add(c, 1, LAT.km1, {
    status: "on_break",
    available_at_class_time: true,
  });
  const away = add(c, 2, LAT.km2, { available_at_class_time: false });
  const strict = findReplacements(c, now);
  assert.deepEqual(
    listed(strict),
    [away],
    "current status decides, the class-time flag is ignored",
  );
  assert.equal(byId(strict, back), undefined);
});
test("CT10. when nobody is available at the class time the learner is No Replacement, not Pending", () => {
  const c = roster();
  add(c, 1, LAT.km1, { available_at_class_time: false });
  add(c, 2, LAT.km2, { status: "on_break" });
  const r = findAllInstructorReplacements(c, now);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.marketSearchComplete, true);
  assert.deepEqual(classify(c, r), { pending: false, noReplacement: true });
});

// ---- Bulk and display -------------------------------------------------------
test("bulk suggestion skips listed instructors that have no slot", () => {
  const c = roster();
  const away = add(c, 1, LAT.km1);
  const ok = add(c, 2, LAT.km4);
  blockAllDays(c, away);
  const suggestion = bulk.bestBulkSuggestion(
    findAllInstructorReplacements(c, now),
  );
  assert.equal(suggestion.instructorId, ok);
  assert.equal(
    bulk.bestBulkSuggestion({
      ...findAllInstructorReplacements(c, now),
      candidates: findAllInstructorReplacements(c, now).candidates.filter(
        (x) => x.id === away,
      ),
    }),
    null,
  );
});
test("display rule: Name (areas), falls back to the address, never invents a location", () => {
  assert.equal(
    label.instructorLabel({
      name: "Yogaraj j",
      areas: ["horamavu"],
      address: "x",
    }),
    "Yogaraj j (horamavu)",
  );
  assert.equal(
    label.instructorLabel({
      name: "Brendan",
      areas: ["Indiranagar", " Indiranagar ", "CV Raman Nagar"],
    }),
    "Brendan (Indiranagar, CV Raman Nagar)",
  );
  assert.equal(
    label.instructorLabel({ name: "Anas", areas: [], address: "12 MG Road" }),
    "Anas (12 MG Road)",
  );
  assert.match(
    label.instructorLabel({ name: "A", address: "x".repeat(80) }),
    /^A \(x{39}…\)$/,
  );
  assert.equal(
    label.instructorLabel({ name: "Amarashree MD" }),
    "Amarashree MD",
  );
  assert.equal(label.distanceLabel({ distanceKm: 1.74 }), "1.7 km");
  assert.equal(
    label.distanceLabel({ distanceKm: null }),
    "Distance not recorded",
  );
});
test("the original strict search (instructor leave, Manual Recovery) is unchanged", () => {
  const c = context();
  const strict = findReplacements(c, now);
  assert.deepEqual(listed(strict), [ids.candidate]);
  for (const x of strict.candidates) {
    assert.equal("radiusKm" in x, false);
    assert.equal("unassignableReasons" in x, false);
  }
});
test("a full-roster search stays cheap: schedule rows are indexed once, not once per instructor", () => {
  const c = roster();
  let reads = 0;
  const count = 10000;
  for (let n = 0; n < 130; n++)
    add(c, n + 1, 12 + (n % 40) / 500, {}, n % 3 === 0);
  for (let n = 0; n < count; n++) {
    const id = idOf((n % 130) + 1);
    const row = {
      ...c.schedule,
      id: n + 1000,
      learner_id: "other-learner",
      date: ["2030-01-01", "2030-01-02", "2030-01-03"][n % 3],
      start_time: "15:00:00",
      end_time: "16:00:00",
    };
    Object.defineProperty(row, "instructor_id", {
      enumerable: true,
      get() {
        reads++;
        return id;
      },
    });
    c.schedules.push(row);
  }
  const started = Date.now();
  const r = findAllInstructorReplacements(c, now);
  assert.equal(r.candidates.length, 130);
  assert.ok(reads < count * 20, `row reads grew per instructor: ${reads}`);
  assert.ok(Date.now() - started < 8000, "search took too long");
});
