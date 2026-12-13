// Offline only: node --test tests/trainer-reallocation/change-reason.test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../../src/lib/trainer-reallocation/change-reason.ts",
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
  formatReassignmentReason,
  describeReassignmentAudit,
  AUDIT_REASON_MAX,
  CHANGE_CONTEXT_MAX,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);
const codes = new Set(["trainer_unavailable", "no_available_slot"]);
const ok = (input) => formatReassignmentReason(input, codes);
test("formats code, responsible party and optional context", () => {
  assert.deepEqual(
    ok({
      reasonCode: "trainer_unavailable",
      responsibleParty: "instructor",
      note: " ctx ",
    }),
    {
      ok: true,
      text: "trainer_unavailable\nResponsible party: instructor\nContext: ctx",
    },
  );
  assert.deepEqual(
    ok({ reasonCode: "no_available_slot", responsibleParty: "unknown" }),
    { ok: true, text: "no_available_slot\nResponsible party: unknown" },
  );
  assert.equal(
    ok({
      reasonCode: "no_available_slot",
      responsibleParty: "system",
      note: "",
    }).text,
    "no_available_slot\nResponsible party: system",
  );
});
for (const party of [
  "unknown",
  "instructor",
  "learner",
  "operations",
  "system",
])
  test(`${party} is an accepted responsible party`, () =>
    assert.equal(
      ok({ reasonCode: "trainer_unavailable", responsibleParty: party }).ok,
      true,
    ));
for (const bad of [
  undefined,
  null,
  "text",
  [],
  {},
  { reasonCode: "made_up", responsibleParty: "unknown" },
  { reasonCode: "trainer_unavailable" },
  { reasonCode: "trainer_unavailable", responsibleParty: "bob" },
  { reasonCode: "trainer_unavailable", responsibleParty: "unknown", note: 5 },
  {
    reasonCode: "trainer_unavailable",
    responsibleParty: "unknown",
    note: "x".repeat(CHANGE_CONTEXT_MAX + 1),
  },
  { reasonCode: 5, responsibleParty: "unknown" },
])
  test(`rejects ${JSON.stringify(bad)?.slice(0, 40)}`, () =>
    assert.equal(ok(bad).ok, false));
test("the longest accepted context still fits the installed 500-character audit limit", () => {
  const result = ok({
    reasonCode: "trainer_unavailable",
    responsibleParty: "operations",
    note: "x".repeat(CHANGE_CONTEXT_MAX),
  });
  assert.equal(result.ok, true);
  assert.ok(result.text.length <= AUDIT_REASON_MAX);
});
test("a code that is not in the active catalog (e.g. inactive) is rejected", () =>
  assert.equal(
    formatReassignmentReason(
      { reasonCode: "trainer_unavailable", responsibleParty: "unknown" },
      new Set(),
    ).ok,
    false,
  ));

const labels = new Map([
  ["trainer_unavailable", "Trainer unavailable"],
  ["no_available_slot", "No available slot"],
]);
test("what the structured form writes is read back exactly", () => {
  const written = formatReassignmentReason(
    {
      reasonCode: "no_available_slot",
      responsibleParty: "learner",
      note: "Asked for evenings",
    },
    codes,
  );
  assert.deepEqual(
    describeReassignmentAudit(
      {
        reason_note: written.text,
        responsible_party: "unknown",
        reason: {
          code: "legacy_reallocation",
          display_name: "Existing reallocation workflow",
        },
      },
      labels,
    ),
    {
      reason_code: "no_available_slot",
      reason_label: "No available slot",
      responsible_party: "learner",
      context: "Asked for evenings",
    },
  );
  const bare = formatReassignmentReason(
    { reasonCode: "trainer_unavailable", responsibleParty: "unknown" },
    codes,
  );
  assert.equal(
    describeReassignmentAudit({ reason_note: bare.text }, labels).context,
    null,
  );
});
test("older reassignments keep their column values and free text", () => {
  assert.deepEqual(
    describeReassignmentAudit(
      {
        reason_note: "trainer_unavailable\nOn leave",
        responsible_party: "operations",
        reason: {
          code: "legacy_reallocation",
          display_name: "Existing reallocation workflow",
        },
      },
      labels,
    ),
    {
      reason_code: "trainer_unavailable",
      reason_label: "Trainer unavailable",
      responsible_party: "operations",
      context: "On leave",
    },
  );
  assert.deepEqual(
    describeReassignmentAudit(
      {
        reason_note: "Just text",
        responsible_party: "instructor",
        reason: {
          code: "no_available_slot",
          display_name: "No available slot",
        },
      },
      labels,
    ),
    {
      reason_code: "no_available_slot",
      reason_label: "No available slot",
      responsible_party: "instructor",
      context: "Just text",
    },
  );
  assert.deepEqual(describeReassignmentAudit({ reason_note: null }, labels), {
    reason_code: null,
    reason_label: null,
    responsible_party: "unknown",
    context: null,
  });
});
