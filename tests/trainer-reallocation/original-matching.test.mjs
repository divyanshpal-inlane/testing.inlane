// Offline only: node --test tests/trainer-reallocation/original-matching.test.mjs
// The STRICT matcher (`findReplacements`): verified polygon + vehicle /
// transmission / language + radius stages 3 -> 5 -> 8 km that STOP at the first
// stage with an eligible instructor. The Affected Learners search no longer uses
// it (see broad-discovery.test.mjs); it remains the engine behind instructor
// leave replacements and the Manual Recovery paths, so it must not drift.
import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids, instructor, now, ring } from "./fixtures.mjs";

const rules = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const { findReplacements, coverageQueueRows, inCoverageView } = rules;

// Learner pickup is (12, 77); one degree of latitude is ~111.2 km.
const LAT = { km1: 12.01, km4: 12.036, km7: 12.063, km10: 12.09 };
const idOf = (n) =>
  `10000000-0000-4000-8000-${String(n + 20).padStart(12, "0")}`;
// A context whose default (0 km) candidate is removed, so each scenario places
// exactly the instructors it needs.
function empty() {
  const c = context();
  c.instructors = [c.instructors[0]];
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
const idsOf = (r) => r.candidates.map((x) => x.id);
const reasons = (r) => r.reasons;

test("1. inside the verified polygon and within 3 km: found at the 3 km stage", () => {
  const c = empty();
  const near = add(c, 1, LAT.km1);
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), [near]);
  assert.equal(r.stage, 3);
  assert.deepEqual(r.searchedRadii, [3]);
  assert.equal(r.marketSearchComplete, true);
});
test("2. inside the verified polygon but beyond 3 km: not found at 3 km, found at 5 km", () => {
  const c = empty();
  const mid = add(c, 1, LAT.km4);
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), [mid]);
  assert.equal(r.stage, 5);
  assert.deepEqual(r.searchedRadii, [3, 5]);
});
test("3. nothing within 3 km but one within 5 km: the search STOPS at 5 km and farther covering instructors are not listed", () => {
  const c = empty();
  const within5 = add(c, 1, LAT.km4);
  add(c, 2, LAT.km7); // eligible and polygon-covered, but only reachable at 8 km
  add(c, 3, LAT.km10); // eligible and polygon-covered, only the full service area
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), [within5]);
  assert.equal(r.stage, 5);
  assert.deepEqual(r.searchedRadii, [3, 5]);
});
test("4. nothing within 5 km but one within 8 km: the search STOPS at 8 km", () => {
  const c = empty();
  const within8 = add(c, 1, LAT.km7);
  add(c, 2, LAT.km10);
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), [within8]);
  assert.equal(r.stage, 8);
  assert.deepEqual(r.searchedRadii, [3, 5, 8]);
});
test("a nearer stage is never widened when it already has a match", () => {
  const c = empty();
  const near = add(c, 1, LAT.km1);
  add(c, 2, LAT.km4);
  add(c, 3, LAT.km7);
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), [near]);
  assert.equal(r.stage, 3);
});
test("5. nothing within 8 km: the whole covering service area is returned, ordered by distance", () => {
  const c = empty();
  const far = add(c, 1, LAT.km10);
  const farther = add(c, 2, 12.095);
  const r = findReplacements(c, now);
  assert.equal(r.stage, "service-area");
  assert.deepEqual(r.searchedRadii, [3, 5, 8]);
  assert.deepEqual(idsOf(r), [far, farther]);
});
test("6. an instructor outside the verified polygon is never listed, however close", () => {
  const c = empty();
  add(c, 1, 12, {}, false); // 0 km, no polygon at all
  const rough = add(c, 2, 12.001, {}, false); // only an unverified rough polygon
  c.zones.push({ instructor_id: rough, coordinates: ring, is_rough: true });
  Object.assign(c.instructors[1], { areas: ["Test area"], radius: 100 }); // legacy fields are not coverage
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), []);
  assert.equal(reasons(r)["Outside verified service area"], 2);
});
test("7. a company backup instructor is excluded from matching", () => {
  const c = empty();
  add(c, 1, LAT.km1, { is_company_instructor: true });
  add(c, 2, LAT.km1, { name: "Amanulla Khan" });
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), []);
  assert.equal(reasons(r)["Company backup requires Operations assignment"], 2);
});
for (const [label, overrides, reason] of [
  [
    "transmission mismatch",
    { car_make: "automatic" },
    "Vehicle/transmission mismatch",
  ],
  ["missing vehicle details", { car_mode: null }, "Vehicle details missing"],
])
  test(`8. ${label} is excluded`, () => {
    const c = empty();
    add(c, 1, LAT.km1, overrides);
    const r = findReplacements(c, now);
    assert.deepEqual(idsOf(r), []);
    assert.equal(reasons(r)[reason], 1);
  });
test("9a. a language mismatch is excluded", () => {
  const c = empty();
  c.learner.coverage_preferences = { languages: ["English"] };
  add(c, 1, LAT.km1, { languages: ["Kannada"] });
  const ok = add(c, 2, LAT.km4, { languages: ["English", "Hindi"] });
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), [ok]);
  assert.equal(reasons(r)["Language mismatch"], 1);
});
test("9b. a mandatory gender requirement excludes non-matching instructors", () => {
  const c = empty();
  c.female_preference = true;
  c.config.female_instructor_mode = "mandatory";
  add(c, 1, LAT.km1, { gender: "male" });
  const ok = add(c, 2, LAT.km4, { gender: "female" });
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), [ok]);
  assert.equal(reasons(r)["Customer preference mismatch"], 1);
});
test("9c. an advisory gender preference only ranks and never excludes", () => {
  const c = empty();
  c.female_preference = true;
  c.config.female_instructor_mode = "preference";
  const male = add(c, 1, LAT.km1, { gender: "male" });
  const r = findReplacements(c, now);
  assert.deepEqual(idsOf(r), [male]);
});

// ---- 10. No Replacement Found / Pending classification -------------------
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
test("10a. a strict match puts the learner under Reallocation Pending only", () => {
  const c = empty();
  add(c, 1, LAT.km1);
  assert.deepEqual(classify(c, findReplacements(c, now)), {
    pending: true,
    noReplacement: false,
  });
});
test("10b. no strict match puts the learner under No Replacement Found, never Pending", () => {
  const c = empty();
  const r = findReplacements(c, now);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.marketSearchComplete, true);
  assert.equal(r.stage, "service-area");
  assert.deepEqual(classify(c, r), { pending: false, noReplacement: true });
});
test("10c. a free instructor outside the polygon / of the wrong vehicle does NOT keep the learner in Pending", () => {
  const c = empty();
  add(c, 1, LAT.km1, {}, false); // free at the class time, no verified polygon
  add(c, 2, LAT.km1, { car_make: "automatic" });
  add(c, 3, LAT.km1, { is_company_instructor: true });
  const r = findReplacements(c, now);
  assert.equal(r.candidates.length, 0);
  assert.equal("discovery" in r, false);
  assert.deepEqual(classify(c, r), { pending: false, noReplacement: true });
});
test("10d. an incomplete check is never declared No Replacement", () => {
  const c = empty();
  c.learner.address_lat = null;
  const r = findReplacements(c, now);
  assert.equal(r.marketSearchComplete, false);
  assert.deepEqual(classify(c, r), { pending: false, noReplacement: false });
});
test("the response carries no discovery pool or review fields", () => {
  const c = empty();
  add(c, 1, LAT.km1);
  const r = findReplacements(c, now);
  assert.equal("discovery" in r, false);
  for (const candidate of r.candidates) {
    assert.equal("discovery" in candidate, false);
    assert.equal("areas" in candidate, false);
  }
  assert.equal(ids.candidate.length > 0, true);
});
