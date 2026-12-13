import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { catalogueCharge } from "../../supabase/functions/_shared/staged-payment.ts";

test("a full payment costs the catalogue price", () => {
  assert.equal(catalogueCharge(10000, "full"), 10000);
  assert.equal(catalogueCharge(10000), 10000);
});

test("a half payment costs the rounded half", () => {
  assert.equal(catalogueCharge(10000, "first_half"), 5000);
  assert.equal(catalogueCharge(9999, "first_half"), 5000);
});

test("the closing payment pays the rest, so the two halves equal the price", () => {
  assert.equal(catalogueCharge(10000, "second_half"), 5000);
  assert.equal(catalogueCharge(9999, "second_half"), 4999);
  assert.equal(
    catalogueCharge(9999, "first_half") + catalogueCharge(9999, "second_half"),
    9999,
  );
});

test("a course with no price cannot be charged", () => {
  assert.throws(() => catalogueCharge(0, "full"), /no price set/);
  assert.throws(() => catalogueCharge(null, "full"), /no price set/);
});

test("create-razorpay-order prices a new course from Courses and charges that amount", () => {
  const source = readFileSync(
    new URL(
      "../../supabase/functions/create-razorpay-order/index.ts",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(source, /\.from\("Courses"\)[\s\S]{0,80}\.select\("price, duration"\)/);
  assert.match(source, /catalogueChargeFor\(catalogueTotal, installmentType\)/);
  // A demo upgrade credits the learner's own demo payments, not a browser total.
  assert.match(source, /payment_type", "demo"[\s\S]{0,80}\"completed\", \"upgraded\"/);
  assert.match(source, /catalogueTotal = Math\.max\(0, cataloguePrice - demoCredit\)/);
  assert.match(source, /amount: catalogueTotal \?\? cataloguePrice \?\? enrollmentTotal/);
  assert.match(source, /amount: catalogueCharge \?\? amount/);
  assert.match(source, /amount: Math\.round\(\(catalogueCharge \?\? amount\) \* 100\)/);
});
