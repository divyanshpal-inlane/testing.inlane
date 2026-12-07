// Run: node --test tests/learner-payment.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import ts from "typescript";

const path = "../src/lib/learner-payment.ts";
const source = readFileSync(new URL(path, import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const mod = { exports: {} };
vm.runInNewContext(outputText, { module: mod, exports: mod.exports });
const { shouldAutoSendCreatePaymentLink, buildLearnerPaymentLink } =
  mod.exports;

test("RTO + Classes gets a payment link automatically", () => {
  assert.equal(
    shouldAutoSendCreatePaymentLink("lessons_with_rto", "enr-1"),
    true,
  );
});

test("Classes Only still gets a payment link automatically", () => {
  assert.equal(shouldAutoSendCreatePaymentLink("classes_only", "enr-1"), true);
});

test("RTO Only never auto-sends a course payment link", () => {
  assert.equal(shouldAutoSendCreatePaymentLink("rto_only", "enr-1"), false);
});

test("No enrollment means no link, whatever the case type", () => {
  for (const caseType of ["classes_only", "rto_only", "lessons_with_rto"]) {
    assert.equal(shouldAutoSendCreatePaymentLink(caseType, null), false);
    assert.equal(shouldAutoSendCreatePaymentLink(caseType, ""), false);
  }
});

test("payment link names the enrollment", () => {
  const link = buildLearnerPaymentLink("9876543210", "abc-123");
  assert.equal(
    link,
    "https://inlane-web-app.vercel.app/payment?phone=9876543210&enrollment=abc-123",
  );
});

test("demo links keep the type parameter and the enrollment", () => {
  const link = buildLearnerPaymentLink("9876543210", "abc-123", "demo");
  assert.match(link, /[?&]phone=9876543210/);
  assert.match(link, /&type=demo/);
  assert.match(link, /&enrollment=abc-123$/);
});
