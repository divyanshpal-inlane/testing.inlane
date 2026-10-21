import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids, instructor, now, ring } from "./fixtures.mjs";

const {
  findBestReplacements,
  findReplacements,
  affectedLearners,
  coverageQueueRows,
  inCoverageView,
  matchesTrainerQuery,
} = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
function add(c, n, lat = 12 + n / 100) {
  const id = `10000000-0000-4000-8000-${String(n + 10).padStart(12, "0")}`;
  c.instructors.push(instructor(id, { name: `Candidate ${n}`, latitude: lat }));
  c.zones.push({ instructor_id: id, coordinates: ring, is_rough: false });
  return id;
}
function load(c, id, n = 1) {
  for (let i = 0; i < n; i++)
    c.schedules.push({
      ...c.schedule,
      id: 300 + i,
      instructor_id: id,
      learner_id: "other",
      start_time: `${14 + i * 2}:00`,
      end_time: `${15 + i * 2}:00`,
    });
}
test("normal coverage returns at most three and keeps the entire class date/time", () => {
  const c = context();
  for (let i = 1; i < 6; i++) add(c, i);
  const r = findBestReplacements(c, now);
  assert.equal(r.candidates.length, 3);
  assert.ok(
    r.candidates.every(
      (i) =>
        i.slots.length === 1 &&
        i.slots[0].date === c.schedule.date &&
        i.slots[0].start_time === c.schedule.start_time &&
        i.slots[0].end_time === c.schedule.end_time,
    ),
  );
});
test("map alternatives reuse distance-first ranking without forcing the saved class time", () => {
  const c = context();
  const farther = add(c, 1);
  c.today = c.schedule.date;
  load(c, ids.candidate, 2);
  assert.equal(findBestReplacements(c, now).candidates[0].id, ids.candidate);
  const alternatives = findReplacements(c, now);
  assert.equal(alternatives.candidates[0].id, ids.candidate);
  assert.ok(alternatives.candidates.some((i) => i.id === farther));
  assert.ok(alternatives.candidates[0].slots.length > 1);
});
test("workload is the tiebreaker for equally distant eligible trainers", () => {
  const c = context();
  const tied = add(c, 1, 12);
  load(c, ids.candidate);
  assert.equal(findBestReplacements(c, now).candidates[0].id, tied);
});
test("radius expansion can fill the top three without admitting mismatched trainers", () => {
  const c = context();
  add(c, 1, 12.01);
  const atFourKm = add(c, 2, 12.036);
  const r = findBestReplacements(c, now);
  assert.equal(r.stage, 5);
  assert.deepEqual(r.searchedRadii, [3, 5]);
  assert.ok(r.candidates.some((i) => i.id === atFourKm));
});
test("the whole market retains a covering eligible trainer beyond every nearby radius", () => {
  const c = context();
  c.instructors[1].latitude = 12.2;
  const r = findBestReplacements(c, now);
  assert.equal(r.marketSearchComplete, true);
  assert.equal(r.stage, "service-area");
  assert.deepEqual(r.searchedRadii, [3, 5, 8]);
  assert.equal(r.candidates[0].id, ids.candidate);
  assert.ok(r.candidates[0].distanceKm > 8);
});
test("an ineligible nearby trainer cannot hide an eligible whole-market replacement", () => {
  const c = context();
  c.instructors[1].unavailability = [
    { booked_date: c.schedule.date, all_day: true },
  ];
  const far = add(c, 7, 12.2),
    r = findBestReplacements(c, now);
  assert.deepEqual(
    r.candidates.map((i) => i.id),
    [far],
  );
  assert.equal(r.stage, "service-area");
  assert.deepEqual(r.searchedRadii, [3, 5, 8]);
});
test("zero matches is definitive only after the entire eligible market is evaluated", () => {
  const c = context();
  add(c, 7, 12.2);
  for (const i of c.instructors)
    i.unavailability = [{ booked_date: c.schedule.date, all_day: true }];
  const r = findBestReplacements(c, now);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.marketSearchComplete, true);
  assert.equal(r.stage, "service-area");
  assert.deepEqual(r.searchedRadii, [3, 5, 8]);
});
test("an invalid search is incomplete, not proof of no replacement in the market", () => {
  const c = context();
  c.learner.address_lat = null;
  const r = findBestReplacements(c, now);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.marketSearchComplete, false);
  assert.deepEqual(r.searchedRadii, []);
});
test("matching another selected time never makes a normal same-slot candidate", () => {
  const c = context();
  c.strict_preferences = false;
  c.preferences = [{ day_of_week: 2, time_slot: "6-9" }];
  assert.equal(findBestReplacements(c, now).candidates.length, 0);
  assert.ok(findReplacements(c, now).candidates.length);
});
test("same-slot candidates never bypass availability, instructor preferences, status or overlap", () => {
  for (const change of [
    (c) => {
      c.instructors[1].unavailability = [
        { booked_date: c.schedule.date, all_day: true },
      ];
    },
    (c) => {
      c.instructors[1].car_make = "automatic";
    },
    (c) => {
      c.learner.coverage_preferences = { languages: ["Kannada"] };
      c.instructors[1].languages = ["English"];
    },
    (c) => {
      c.instructors[1].status = "suspended";
    },
    (c) => {
      c.zones[0].is_rough = true;
    },
    (c) => {
      c.schedules.push({
        ...c.schedule,
        id: 200,
        instructor_id: ids.candidate,
        learner_id: "other",
      });
    },
  ]) {
    const c = context();
    change(c);
    assert.equal(findBestReplacements(c, now).candidates.length, 0);
  }
});
function row() {
  const c = context(),
    cases = [
      {
        id: "case",
        schedule_id: c.schedule.id,
        status: "expired",
        escalation_reason: "no_replacement:no_available_slot",
        no_replacement: true,
      },
    ];
  return {
    ...affectedLearners(
      {
        instructor: c.instructors[0],
        learners: [c.learner],
        schedules: c.schedules,
        leaves: [],
        cases,
        history: [],
      },
      now,
    ),
    cases,
  };
}
test("queue and reports reuse existing Stuck and no-replacement predicates", () => {
  const c = row(),
    r = coverageQueueRows([c])[0];
  assert.equal(c.learners[0].reallocationStatus, "Stuck");
  assert.ok(r.stuck && r.noReplacement);
  assert.ok(inCoverageView(r, "stuck") && inCoverageView(r, "no_replacement"));
  assert.ok(inCoverageView(r, "affected"));
  assert.equal(inCoverageView(r, "pending"), false);
  assert.equal(inCoverageView(r, "reallocated"), false);
});
test("a mixed no-replacement/stuck learner keeps the original failed-case stuck rule", () => {
  const c = row();
  c.learners[0].reallocationStatus = "No Replacement"; // Existing display precedence when another class has no match.
  assert.ok(coverageQueueRows([c])[0].stuck);
  assert.ok(coverageQueueRows([c])[0].noReplacement);
  assert.equal(
    coverageQueueRows([c]).filter((r) => inCoverageView(r, "stuck")).length,
    1,
  );
});

test("completed rows never remain in the no-replacement queue", () => {
  const c = row();
  c.learners[0].coverageStatus = "reallocated";
  const r = coverageQueueRows([c])[0];
  assert.ok(inCoverageView(r, "reallocated"));
  assert.equal(inCoverageView(r, "pending"), false);
  assert.equal(r.noReplacement, false);
  assert.equal("breached" in r, false);
});
test("queue preserves distinct original-trainer cases without mixing class context", () => {
  const a = row(),
    b = structuredClone(a);
  b.instructor.id_instructor = "another";
  assert.equal(coverageQueueRows([a, b]).length, 2);
  assert.equal(
    coverageQueueRows([a, b]).filter((r) => inCoverageView(r, "stuck")).length,
    2,
  );
});
test("recognized active status does not accidentally match inactive", () => {
  assert.equal(
    matchesTrainerQuery(
      { id: ids.candidate, name: "Mohan Kumar", status: "inactive" },
      "active",
    ),
    false,
  );
});
for (const query of ["MOHAN", "on break", "on_break", "000000000002"])
  test(`existing trainer search accepts name, ID and status: ${query}`, () =>
    assert.ok(
      matchesTrainerQuery(
        { id: ids.candidate, name: "Mohan Kumar", status: "on_break" },
        query,
      ),
    ));
