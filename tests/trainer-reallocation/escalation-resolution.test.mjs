// Engine-level contract for resolving a "No Replacement Found" escalation:
//  - manual override: SAME class date/time, only the service area is relaxed,
//    nearest instructor first, nobody booked at that time;
//  - reschedule: learner availability first, inside the reschedule window,
//    service area still enforced, and the time must actually move.
import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids, instructor, now, ring } from "./fixtures.mjs";

const {
  findOverrideReplacements,
  findReplacements,
  findRescheduleReplacements,
  isOpenNoReplacementCase,
  rescheduleWindowDays,
} = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);

const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// 2030-01-02 (the fixture class) is a Wednesday (getUTCDay() === 3).
const WEDNESDAY = 3;
const withZone = (c, instructorId) =>
  c.zones.push({
    instructor_id: instructorId,
    coordinates: ring,
    is_rough: false,
  });
// The escalated class: no instructor in the normal service-area search can take
// it. (Override/reschedule searches never read the case; the Edge does.)
const escalated = () => {
  const c = context();
  c.active_case = {
    id: "case-1",
    schedule_id: c.schedule.id,
    status: "no_replacement",
    escalation_reason: "no_replacement:no_available_slot",
  };
  return c;
};
const names = (r) => r.candidates.map((candidate) => candidate.name);
const dayOnly = (start_time, end_time) => ({
  start_time,
  end_time,
});

// ---------------------------------------------------------------------------
// isOpenNoReplacementCase — the single "is there an escalation to resolve" rule
// ---------------------------------------------------------------------------
test("only an open no-replacement escalation can be resolved", () => {
  assert.equal(isOpenNoReplacementCase({ status: "no_replacement" }), true);
  for (const status of ["rejected", "expired"]) {
    assert.equal(
      isOpenNoReplacementCase({
        status,
        escalation_reason: "no_replacement:no_available_slot",
      }),
      true,
      `${status} recovery case that kept its no-replacement reason`,
    );
    assert.equal(
      isOpenNoReplacementCase({ status, escalation_reason: null }),
      false,
      `${status} without the no-replacement reason is not an escalation`,
    );
  }
  for (const status of [
    "pending",
    "awaiting_acceptance",
    "reallocated",
    "resolved",
  ])
    assert.equal(
      isOpenNoReplacementCase({
        status,
        escalation_reason: "no_replacement:x",
      }),
      false,
      status,
    );
  assert.equal(isOpenNoReplacementCase(null), false);
  assert.equal(isOpenNoReplacementCase(undefined), false);
});

// ---------------------------------------------------------------------------
// Manual override
// ---------------------------------------------------------------------------
test("override relaxes ONLY the service area: an instructor with no zone is offered", () => {
  const c = escalated();
  c.zones = []; // nobody covers the pickup
  assert.equal(
    findReplacements(c, now).candidates.length,
    0,
    "the normal search finds nobody (this is why the escalation exists)",
  );
  const r = findOverrideReplacements(c, now);
  assert.equal(r.marketSearchComplete, true);
  assert.equal(r.zoneRelaxed, true);
  assert.deepEqual(names(r), ["Replacement"]);
  assert.equal(r.candidates[0].inServiceArea, false);
  assert.match(r.candidates[0].compatibility, /Outside normal service area/);
});

test("override marks instructors that do cover the pickup", () => {
  const c = escalated();
  withZone(c, ids.candidate);
  const [candidate] = findOverrideReplacements(c, now).candidates;
  assert.equal(candidate.inServiceArea, true);
  assert.match(candidate.compatibility, /^Verified service area/);
});

test("a rough (unverified) polygon does not block an override, and a rough zone is not 'in service area'", () => {
  const c = escalated();
  c.zones = [
    { instructor_id: ids.candidate, coordinates: ring, is_rough: true },
  ];
  assert.equal(findReplacements(c, now).candidates.length, 0);
  const [candidate] = findOverrideReplacements(c, now).candidates;
  assert.equal(candidate.inServiceArea, false);
});

test("override keeps the class date/time exactly, with no alternative slots", () => {
  const c = escalated();
  c.zones = [];
  const [candidate] = findOverrideReplacements(c, now).candidates;
  // `preferred` is only a display hint here (the learner's windows do not gate
  // an override), so compare the interval itself.
  assert.deepEqual(
    candidate.slots.map(({ date, start_time, end_time }) => ({
      date,
      start_time,
      end_time,
    })),
    [
      {
        date: c.schedule.date,
        start_time: c.schedule.start_time,
        end_time: c.schedule.end_time,
      },
    ],
  );
});

test("override ranks every eligible instructor by nearest distance, unknown distance last", () => {
  const c = escalated();
  c.zones = [];
  // Learner is at (12, 77). Insert out of order on purpose.
  c.instructors.push(
    instructor(id(10), { name: "Far", latitude: 12.2, longitude: 77 }),
    instructor(id(11), { name: "Unknown", latitude: null, longitude: null }),
    instructor(id(12), { name: "Near", latitude: 12.01, longitude: 77 }),
    instructor(id(13), { name: "Mid", latitude: 12.08, longitude: 77 }),
  );
  const r = findOverrideReplacements(c, now);
  // "Replacement" from the fixture sits exactly at the learner (distance 0).
  assert.deepEqual(names(r), ["Replacement", "Near", "Mid", "Far", "Unknown"]);
  const distances = r.candidates.map((x) => x.distanceKm);
  assert.equal(distances.at(-1), null);
  const known = distances.slice(0, -1);
  assert.deepEqual(
    known,
    [...known].sort((a, b) => a - b),
  );
});

test("override does not stop at a search radius: an instructor 20 km away is still listed", () => {
  const c = escalated();
  c.zones = [];
  c.instructors[1] = instructor(ids.candidate, {
    name: "Distant",
    latitude: 12.18,
    longitude: 77,
  });
  const r = findOverrideReplacements(c, now);
  assert.deepEqual(names(r), ["Distant"]);
  assert.ok(r.candidates[0].distanceKm > 15);
  assert.deepEqual(r.searchedRadii, []);
});

test("an instructor already booked at that exact time is never offered", () => {
  const c = escalated();
  c.zones = [];
  c.schedules.push({
    ...c.schedule,
    id: 900,
    learner_id: "20000000-0000-4000-8000-0000000000ff",
    instructor_id: ids.candidate,
  });
  const r = findOverrideReplacements(c, now);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.marketSearchComplete, true);
});

test("a class overlapping the original time, or inside the travel buffer, blocks the instructor", () => {
  for (const [start_time, end_time] of [
    ["10:30:00", "11:30:00"], // overlaps the second half
    ["09:30:00", "10:30:00"], // overlaps the first half
    ["11:00:00", "12:00:00"], // starts inside the 30-minute gap
    ["09:00:00", "10:00:00"], // ends inside the 30-minute gap
  ]) {
    const c = escalated();
    c.zones = [];
    c.schedules.push({
      ...c.schedule,
      id: 901,
      learner_id: "20000000-0000-4000-8000-0000000000ff",
      instructor_id: ids.candidate,
      ...dayOnly(start_time, end_time),
    });
    assert.equal(
      findOverrideReplacements(c, now).candidates.length,
      0,
      `${start_time}-${end_time}`,
    );
  }
});

test("a cancelled class at that time does not block, a booked one on another day does not block", () => {
  const c = escalated();
  c.zones = [];
  c.schedules.push(
    {
      ...c.schedule,
      id: 902,
      instructor_id: ids.candidate,
      status: "cancelled",
    },
    {
      ...c.schedule,
      id: 903,
      instructor_id: ids.candidate,
      date: "2030-01-03",
    },
  );
  assert.deepEqual(names(findOverrideReplacements(c, now)), ["Replacement"]);
});

test("leave, unavailability and daily capacity still exclude an instructor", () => {
  const leave = escalated();
  leave.zones = [];
  leave.leaves = [
    {
      instructor_id: ids.candidate,
      from_date: leave.schedule.date,
      to_date: leave.schedule.date,
      all_day: true,
      status: "approved",
    },
  ];
  assert.equal(findOverrideReplacements(leave, now).candidates.length, 0);

  const away = escalated();
  away.zones = [];
  away.instructors[1].unavailability = [
    { booked_date: away.schedule.date, all_day: true },
  ];
  assert.equal(findOverrideReplacements(away, now).candidates.length, 0);

  const full = escalated();
  full.zones = [];
  full.instructors[1].max_daily_classes = 1;
  full.schedules.push({
    ...full.schedule,
    id: 904,
    learner_id: "20000000-0000-4000-8000-0000000000ff",
    instructor_id: ids.candidate,
    start_time: "15:00:00",
    end_time: "16:00:00",
  });
  assert.equal(findOverrideReplacements(full, now).candidates.length, 0);
});

test("only the service area is relaxed: status, vehicle, language and company rules still apply", () => {
  const base = () => {
    const c = escalated();
    c.zones = [];
    return c;
  };
  const inactive = base();
  inactive.instructors[1].status = "inactive";
  inactive.instructors[1].enabled = false;
  assert.equal(findOverrideReplacements(inactive, now).candidates.length, 0);

  const onBreak = base();
  onBreak.instructors[1].status = "on_break";
  assert.equal(findOverrideReplacements(onBreak, now).candidates.length, 0);

  const wrongCar = base();
  wrongCar.learner.coverage_preferences = { transmission: "automatic" };
  assert.equal(findOverrideReplacements(wrongCar, now).candidates.length, 0);

  const wrongLanguage = base();
  wrongLanguage.learner.coverage_preferences = { languages: ["Kannada"] };
  wrongLanguage.instructors[1].languages = ["English"];
  assert.equal(
    findOverrideReplacements(wrongLanguage, now).candidates.length,
    0,
  );

  const company = base();
  company.instructors[1].is_company_instructor = true;
  assert.equal(findOverrideReplacements(company, now).candidates.length, 0);

  const noVehicle = base();
  noVehicle.instructors[1].car_make = null;
  assert.equal(findOverrideReplacements(noVehicle, now).candidates.length, 0);
});

test("the unavailable source instructor is never offered as its own replacement", () => {
  const c = escalated();
  c.zones = [];
  c.instructors[0] = instructor(ids.source, {
    name: "Source",
    latitude: 12,
    longitude: 77,
  });
  c.instructors[0].status = "inactive";
  c.instructors[0].enabled = false;
  assert.ok(!names(findOverrideReplacements(c, now)).includes("Source"));
});

test("override does not depend on the learner's availability windows (the class time never moves)", () => {
  const onlyEvenings = escalated();
  onlyEvenings.zones = [];
  onlyEvenings.preferences = [{ day_of_week: WEDNESDAY, time_slot: "18-21" }];
  assert.equal(findReplacements(onlyEvenings, now).candidates.length, 0);
  assert.deepEqual(names(findOverrideReplacements(onlyEvenings, now)), [
    "Replacement",
  ]);

  const none = escalated();
  none.zones = [];
  none.preferences = [];
  assert.deepEqual(names(findOverrideReplacements(none, now)), ["Replacement"]);
});

test("the same shared safety gates apply: payment lock, unaffected class and a started class return nothing", () => {
  for (const mutate of [
    (c) => (c.payment_locked = true),
    (c) => (c.schedule.started_at = "2030-01-02T04:30:00Z"),
    (c) => (c.schedule.isTentative = true),
    (c) => (c.enrollment.status = "paused"),
    (c) => (c.learner.address_lat = null),
    // The current instructor became available again: nothing to override.
    (c) => {
      c.instructors[0].status = "active";
      c.instructors[0].enabled = true;
    },
  ]) {
    const c = escalated();
    c.zones = [];
    mutate(c);
    const r = findOverrideReplacements(c, now);
    assert.equal(r.candidates.length, 0);
    assert.equal(r.marketSearchComplete, false);
  }
});

test("a class beyond the 60-day conflict snapshot is not searched (cannot prove it free)", () => {
  const c = escalated();
  c.zones = [];
  c.schedule.date = "2030-03-15"; // today is 2030-01-01
  c.schedules = [c.schedule];
  const r = findOverrideReplacements(c, now);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.marketSearchComplete, false);
});

test("the normal service-area search is unchanged by the new modes", () => {
  const c = escalated();
  const before = JSON.stringify(findReplacements(c, now));
  findOverrideReplacements(c, now);
  findRescheduleReplacements(c, now);
  assert.equal(JSON.stringify(findReplacements(c, now)), before);
  const r = findReplacements(c, now);
  assert.equal(r.zoneRelaxed, undefined);
  assert.equal(r.candidates[0].inServiceArea, undefined);
});

// ---------------------------------------------------------------------------
// Reschedule
// ---------------------------------------------------------------------------
const rescheduleContext = () => {
  const c = escalated();
  withZone(c, ids.candidate);
  return c;
};
const dates = (r) => [
  ...new Set(r.candidates.flatMap((x) => x.slots.map((s) => s.date))),
];

test("the reschedule window has NO hardcoded default: it comes only from the existing trainer_coverage app_settings, and invalid/missing values fail closed rather than guessing 7", () => {
  const c = rescheduleContext();
  // fixtures.mjs sets coverage_config.reschedule_search_window_days = 7,
  // mirroring the real `reschedule_search_window_days` app_settings key.
  assert.equal(rescheduleWindowDays(c), 7);
  for (const bad of [0, -1, 1.5, 31, "7", null, NaN, undefined])
    assert.ok(
      Number.isNaN(
        rescheduleWindowDays({
          ...c,
          coverage_config: { reschedule_search_window_days: bad },
        }),
      ),
      `invalid/missing ${String(bad)} must fail closed (NaN), never silently default to 7`,
    );
  assert.ok(
    Number.isNaN(rescheduleWindowDays({ ...c, coverage_config: {} })),
    "no configured value at all must also fail closed",
  );
  assert.equal(
    rescheduleWindowDays({
      ...c,
      coverage_config: { reschedule_search_window_days: 3 },
    }),
    3,
  );
  // The older settings key name is accepted for compatibility with an
  // existing installation that has not yet renamed it.
  assert.equal(
    rescheduleWindowDays({
      ...c,
      coverage_config: { reschedule_window_days: 4 },
    }),
    4,
  );
  // search_days belongs to the normal search and is NOT the reschedule window.
  assert.ok(
    Number.isNaN(
      rescheduleWindowDays({ ...c, coverage_config: { search_days: 14 } }),
    ),
  );
});
test("a reschedule search fails closed (Operations review required) when the configured window setting is missing or invalid, instead of guessing a window", () => {
  const c = rescheduleContext();
  c.coverage_config = {};
  const r = findRescheduleReplacements(c, now);
  assert.equal(r.marketSearchComplete, false);
  assert.equal(r.candidates.length, 0);
  assert.ok(
    r.reasons[
      "Reschedule window setting missing or invalid \u2014 Operations review required"
    ] > 0,
  );
});

test("reschedule searches the original date through 7 days later, nothing earlier or later", () => {
  const c = rescheduleContext();
  const r = findRescheduleReplacements(c, now);
  assert.equal(r.marketSearchComplete, true);
  assert.deepEqual(r.rescheduleWindow, {
    from: "2030-01-02",
    to: "2030-01-09",
  });
  const found = dates(r).sort();
  assert.equal(found[0], "2030-01-02");
  assert.equal(found.at(-1), "2030-01-09");
  assert.ok(found.every((d) => d >= "2030-01-02" && d <= "2030-01-09"));
  // Reaches the last day of the window (inclusive).
  assert.ok(found.includes("2030-01-09"));
  assert.equal(r.availabilitySource, "learner_preferences");
});

test("a configured window is applied", () => {
  const c = rescheduleContext();
  c.coverage_config = { reschedule_window_days: 2 };
  const r = findRescheduleReplacements(c, now);
  assert.deepEqual(r.rescheduleWindow, {
    from: "2030-01-02",
    to: "2030-01-04",
  });
  assert.deepEqual(dates(r).sort(), ["2030-01-02", "2030-01-03", "2030-01-04"]);
});

test("a reschedule always moves the class: the original date+time is never offered", () => {
  const c = rescheduleContext();
  const r = findRescheduleReplacements(c, now);
  const same = r.candidates
    .flatMap((x) => x.slots)
    .filter((s) => s.date === c.schedule.date && s.start_time === "10:00");
  assert.equal(same.length, 0);
  // ...but other times on the same date are.
  assert.ok(
    r.candidates
      .flatMap((x) => x.slots)
      .some((s) => s.date === c.schedule.date && s.start_time !== "10:00"),
  );
});

test("every slot keeps the original class duration", () => {
  const c = rescheduleContext();
  const r = findRescheduleReplacements(c, now);
  const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  assert.ok(r.candidates.length > 0);
  for (const s of r.candidates.flatMap((x) => x.slots))
    assert.equal(minutes(s.end_time) - minutes(s.start_time), 60);
});

test("the learner's own availability is checked first: only selected days/times are offered", () => {
  const c = rescheduleContext();
  c.preferences = [{ day_of_week: WEDNESDAY, time_slot: "12-15" }];
  const r = findRescheduleReplacements(c, now);
  assert.deepEqual(dates(r).sort(), ["2030-01-02", "2030-01-09"]); // Wednesdays
  for (const s of r.candidates.flatMap((x) => x.slots)) {
    const start = Number(s.start_time.slice(0, 2));
    assert.ok(start >= 12 && start + 1 <= 15, `${s.start_time} outside 12-15`);
    assert.equal(s.preferred, true);
  }
});

test("with no learner availability on file, reschedule fails closed (no saved-class fallback)", () => {
  for (const preferences of [[], null, [{ day_of_week: 9, time_slot: "x" }]]) {
    const c = rescheduleContext();
    c.preferences = preferences;
    const r = findRescheduleReplacements(c, now);
    assert.equal(r.candidates.length, 0, JSON.stringify(preferences));
    assert.equal(r.marketSearchComplete, false);
    assert.match(
      Object.keys(r.reasons).join(" "),
      /Learner selected availability missing or invalid/,
    );
  }
});

test("the learner's own unavailability and other classes are respected", () => {
  const c = rescheduleContext();
  c.preferences = [{ day_of_week: WEDNESDAY, time_slot: "12-15" }];
  c.learner.unavailability = [
    {
      booked_date: "2030-01-02",
      booked_start_time: "12:00",
      booked_end_time: "15:00",
    },
  ];
  assert.deepEqual(dates(findRescheduleReplacements(c, now)), ["2030-01-09"]);
});

test("the normal service area still applies to a reschedule (it is NOT relaxed)", () => {
  const c = rescheduleContext();
  c.zones = [];
  const r = findRescheduleReplacements(c, now);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.marketSearchComplete, true);
  assert.equal(r.reasons["Outside verified service area"], 1);
  assert.equal(r.zoneRelaxed, undefined);
});

test("a reschedule slot already booked for the instructor is never offered", () => {
  const c = rescheduleContext();
  c.preferences = [{ day_of_week: WEDNESDAY, time_slot: "12-15" }];
  const free = findRescheduleReplacements(c, now).candidates[0].slots;
  assert.ok(
    free.some((s) => s.date === "2030-01-02" && s.start_time === "12:00"),
  );
  c.schedules.push({
    ...c.schedule,
    id: 905,
    learner_id: "20000000-0000-4000-8000-0000000000ff",
    instructor_id: ids.candidate,
    start_time: "12:00:00",
    end_time: "13:00:00",
  });
  const after = findRescheduleReplacements(c, now).candidates[0].slots;
  assert.ok(
    !after.some((s) => s.date === "2030-01-02" && s.start_time === "12:00"),
  );
  // Travel buffer: 13:00-13:30 is inside the 30-minute gap too.
  assert.ok(
    !after.some((s) => s.date === "2030-01-02" && s.start_time === "13:00"),
  );
});

test("reschedule ranks nearest first, and leave/status rules still apply", () => {
  const c = rescheduleContext();
  c.instructors.push(
    instructor(id(20), { name: "Nearer", latitude: 12, longitude: 77 }),
    instructor(id(21), { name: "OnBreak", status: "on_break" }),
  );
  withZone(c, id(20));
  withZone(c, id(21));
  c.instructors[1].latitude = 12.05;
  const r = findRescheduleReplacements(c, now);
  assert.equal(r.candidates[0].name, "Nearer");
  assert.ok(!names(r).includes("OnBreak"));
});

test("a class beyond the 60-day snapshot cannot be rescheduled from stale evidence", () => {
  const c = rescheduleContext();
  c.schedule.date = "2030-03-15";
  c.schedules = [c.schedule];
  const r = findRescheduleReplacements(c, now);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.marketSearchComplete, false);
});

test("the window is clamped to the 60-day snapshot", () => {
  const c = rescheduleContext();
  c.schedule.date = "2030-03-01"; // today + 59 days
  c.schedules = [c.schedule];
  const r = findRescheduleReplacements(c, now);
  assert.equal(r.rescheduleWindow.from, "2030-03-01");
  assert.ok(r.rescheduleWindow.to <= "2030-03-02"); // 2030-01-01 + 60 days
});
