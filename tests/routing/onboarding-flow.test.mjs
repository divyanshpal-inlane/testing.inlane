// Offline regressions for the onboarding-flow correction (Learner Issue Fixer).
// Run: node --test tests/routing/onboarding-flow.test.mjs
// No credentials, network calls or production writes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
function load(path, overrides = {}) {
  const { outputText } = ts.transpileModule(
    readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    },
  );
  const module = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (id) => (id in overrides ? overrides[id] : require(id)),
    module,
    module.exports,
  );
  return module.exports;
}

const service = load("src/lib/learner-service.ts");
const flow = load("src/lib/onboarding-flow.ts", {
  "@/lib/learner-service": service,
});

const enr = (case_type, status, created_at) => ({
  id: `${case_type}-${created_at}`,
  case_type,
  status,
  created_at,
});

test("only Classes Only and RTO + Classes are correctable", () => {
  assert.equal(flow.isCorrectableFlow("classes_only"), true);
  assert.equal(flow.isCorrectableFlow("lessons_with_rto"), true);
  assert.equal(flow.isCorrectableFlow("rto_only"), false);
  assert.equal(flow.isCorrectableFlow(null), false);
  assert.equal(flow.isCorrectableFlow(undefined), false);
  assert.equal(flow.isCorrectableFlow("anything"), false);
});

test("the target is always the other flow, in both directions", () => {
  assert.equal(flow.otherFlow("classes_only"), "lessons_with_rto");
  assert.equal(flow.otherFlow("lessons_with_rto"), "classes_only");
});

test("the corrected enrollment is the one the learner app routes on", () => {
  const rows = [
    enr("classes_only", "active", "2026-11-01T00:00:00Z"),
    enr("lessons_with_rto", "pending", "2026-11-10T00:00:00Z"),
    enr("rto_only", "completed", "2026-11-20T00:00:00Z"),
    enr(null, "active", "2026-11-22T00:00:00Z"),
  ];
  // Same selector the home page uses, so the fix cannot target another row.
  assert.equal(
    flow.pickRoutingEnrollment(rows).id,
    service.selectLatestLearnerServiceEnrollment(rows).id,
  );
  assert.equal(flow.pickRoutingEnrollment(rows).case_type, "lessons_with_rto");
  assert.equal(flow.pickRoutingEnrollment([]), null);
});

test("after the correction the learner lands on the corrected experience", () => {
  // AC-01 / AC-02 / AC-03: the saved case_type decides the route.
  assert.equal(service.learnerHomeExperience("classes_only"), "classes");
  assert.equal(service.learnerHomeExperience("lessons_with_rto"), "rto");
  // Classes Only never renders the LL form; RTO + Classes does (until LL received).
  assert.equal(service.shouldRenderLearnerLLFlow("classes_only", false, false), false);
  assert.equal(service.shouldRenderLearnerLLFlow("lessons_with_rto", false, false), true);
});

test("Classes Only -> RTO + Classes needs valid licence requirements", () => {
  const base = { from: "classes_only", to: "lessons_with_rto" };
  assert.match(
    flow.validateFlowChange({ ...base, twoWheeler: null, fourWheeler: "ll" }),
    /2-wheeler/,
  );
  assert.match(
    flow.validateFlowChange({ ...base, twoWheeler: "ll", fourWheeler: null }),
    /4-wheeler/,
  );
  assert.match(
    flow.validateFlowChange({ ...base, twoWheeler: "bogus", fourWheeler: "ll" }),
    /2-wheeler/,
  );
  assert.match(
    flow.validateFlowChange({
      ...base,
      twoWheeler: "not_required",
      fourWheeler: "not_required",
    }),
    /at least one/,
  );
  assert.equal(
    flow.validateFlowChange({
      ...base,
      twoWheeler: "not_required",
      fourWheeler: "ll_and_dl",
    }),
    null,
  );
});

test("RTO + Classes -> Classes Only needs no licence input", () => {
  assert.equal(
    flow.validateFlowChange({
      from: "lessons_with_rto",
      to: "classes_only",
      twoWheeler: null,
      fourWheeler: null,
    }),
    null,
  );
});

test("a no-op change is rejected", () => {
  assert.match(
    flow.validateFlowChange({
      from: "classes_only",
      to: "classes_only",
      twoWheeler: null,
      fourWheeler: null,
    }),
    /already the current flow/,
  );
});

test("the confirm step always says nothing else is touched", () => {
  const notes = flow.flowChangeWarnings({
    to: "lessons_with_rto",
    hasLLApplication: false,
    hasPayment: false,
  });
  assert.ok(notes.some((n) => /not touched/.test(n)));
});

test("going to Classes Only warns about an existing LL application and keeps RTO choices", () => {
  const withLL = flow.flowChangeWarnings({
    to: "classes_only",
    hasLLApplication: true,
    hasPayment: true,
  });
  assert.ok(withLL.some((n) => /LL application already exists/.test(n)));
  assert.ok(withLL.some((n) => /payment is already recorded/.test(n)));
  assert.ok(withLL.some((n) => /switching back later restores/.test(n)));
  const withoutLL = flow.flowChangeWarnings({
    to: "classes_only",
    hasLLApplication: false,
    hasPayment: false,
  });
  assert.ok(!withoutLL.some((n) => /LL application already exists/.test(n)));
});

test("labels", () => {
  assert.equal(flow.flowLabel("classes_only"), "Classes Only");
  assert.equal(flow.flowLabel("lessons_with_rto"), "RTO + Classes");
  assert.equal(flow.flowLabel("rto_only"), "RTO Only");
  assert.equal(flow.flowLabel(null), "Not set (legacy)");
});
