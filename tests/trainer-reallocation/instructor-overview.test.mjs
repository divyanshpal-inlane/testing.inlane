// node --test tests/trainer-reallocation/instructor-overview.test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../../src/lib/trainer-reallocation/instructor-overview.ts",
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const {
  affectedInstructorOptions,
  groupInstructorsByStatus,
  pendingAffectedLearnerCounts,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const instructor = (id, status, name = id) => ({ id, name, status });
const row = (source, learner, coverageStatus = "pending") => ({
  context: { instructor: { id_instructor: source } },
  item: { learner: { id: learner }, coverageStatus },
});

test("empty overview retains all five application statuses and empty counts", () => {
  const groups = groupInstructorsByStatus([]);
  assert.deepEqual(
    groups.map((g) => g.value),
    ["active", "on_break", "inactive", "suspended", "offboarded"],
  );
  assert.ok(groups.every((g) => g.instructors.length === 0));
});

test("groups each real status without merging On Break, Suspended or Offboarded into Inactive", () => {
  const statuses = [
    "active",
    "on_break",
    "inactive",
    "suspended",
    "offboarded",
  ];
  const roster = statuses.map((s, i) => instructor(String(i), s));
  const groups = groupInstructorsByStatus(roster);
  for (const group of groups) {
    assert.equal(group.instructors.length, 1);
    assert.equal(group.instructors[0].status, group.value);
    assert.ok(group.label && group.dotClass && group.badgeClass);
  }
  assert.equal(
    groups.reduce((n, g) => n + g.instructors.length, 0),
    roster.length,
  );
});

test("sorts names within each group without changing the fetched roster or its statuses", () => {
  const roster = [
    instructor("z", "inactive", "Zoe"),
    instructor("a", "inactive", "Alice"),
  ];
  const before = structuredClone(roster);
  assert.deepEqual(
    groupInstructorsByStatus(roster)
      .find((g) => g.value === "inactive")
      .instructors.map((i) => i.id),
    ["a", "z"],
  );
  assert.deepEqual(roster, before);
});

test("counts affected people once per original instructor, not affected classes", () => {
  const counts = pendingAffectedLearnerCounts([
    row("source-a", "learner-1"),
    row("source-a", "learner-1"),
    row("source-a", "learner-2"),
    row("source-b", "learner-1"),
  ]);
  assert.deepEqual(
    [...counts],
    [
      ["source-a", 2],
      ["source-b", 1],
    ],
  );
});

test("completed reassignments never inflate the pending instructor indicator", () => {
  const counts = pendingAffectedLearnerCounts([
    row("source-a", "done", "reallocated"),
    row("source-a", "pending"),
    row("source-b", "done", "reallocated"),
  ]);
  assert.equal(counts.get("source-a"), 1);
  assert.equal(counts.has("source-b"), false);
  assert.equal(pendingAffectedLearnerCounts([]).size, 0);
});

test("affected instructor filter contains only owners with displayed learners, alphabetically", () => {
  const roster = [
    instructor("empty", "active", "Empty"),
    instructor("z", "inactive", "Zoe"),
    instructor("a", "on_break", "Alice"),
  ];
  const before = structuredClone(roster);
  assert.deepEqual(
    affectedInstructorOptions([row("z", "one"), row("a", "two")], roster),
    [
      { ...roster[2], learnerCount: 1 },
      { ...roster[1], learnerCount: 1 },
    ],
  );
  assert.deepEqual(roster, before);
});

test("affected filter counts learners once per owner and follows the existing affected view's completed rows", () => {
  const roster = [instructor("a", "active"), instructor("b", "inactive")];
  const options = affectedInstructorOptions(
    [
      row("a", "same"),
      row("a", "same"),
      row("a", "done", "reallocated"),
      row("b", "same"),
    ],
    roster,
  );
  assert.deepEqual(
    options.map(({ id, learnerCount }) => [id, learnerCount]),
    [
      ["a", 2],
      ["b", 1],
    ],
  );
});

test("refreshing away every affected row removes its instructor from the dropdown", () => {
  const roster = [instructor("a", "inactive"), instructor("b", "active")];
  assert.deepEqual(affectedInstructorOptions([], roster), []);
  assert.deepEqual(
    affectedInstructorOptions([row("b", "current")], roster).map((i) => i.id),
    ["b"],
  );
});
