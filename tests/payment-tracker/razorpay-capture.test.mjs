import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  RazorpayCaptureError,
  verifyCapturedRazorpayPayment,
} from "../../supabase/functions/_shared/razorpay-capture.ts";

const orderId = "order_TEST123";
const paymentId = "pay_TEST123";
const keyId = "rzp_test_key";
const keySecret = "secret";

function gateway({ order = {}, payment = {} } = {}) {
  const bodies = {
    [`https://api.razorpay.com/v1/orders/${orderId}`]: {
      id: orderId,
      amount: 100000,
      currency: "INR",
      status: "paid",
      ...order,
    },
    [`https://api.razorpay.com/v1/payments/${paymentId}`]: {
      id: paymentId,
      order_id: orderId,
      amount: 100000,
      currency: "INR",
      status: "captured",
      ...payment,
    },
  };
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    const body = bodies[String(url)];
    return {
      ok: Boolean(body),
      status: body ? 200 : 404,
      json: async () => body,
    };
  };
  return { fetchFn, calls };
}

test("a captured payment for the expected order and amount is accepted", async () => {
  const { fetchFn, calls } = gateway();
  const payment = await verifyCapturedRazorpayPayment({
    orderId,
    paymentId,
    amountRupees: 1000,
    keyId,
    keySecret,
    fetchFn,
  });
  assert.equal(payment.id, paymentId);
  assert.equal(calls.length, 2, "reads the order and the payment from Razorpay");
});

test("a payment for another amount is rejected", async () => {
  const { fetchFn } = gateway({ payment: { amount: 100 } });
  await assert.rejects(
    () =>
      verifyCapturedRazorpayPayment({
        orderId,
        paymentId,
        amountRupees: 1000,
        keyId,
        keySecret,
        fetchFn,
      }),
    (err) =>
      err instanceof RazorpayCaptureError &&
      /not captured for this order and amount/.test(err.message),
  );
});

test("an authorised but not captured payment is rejected", async () => {
  const { fetchFn } = gateway({ payment: { status: "authorized" } });
  await assert.rejects(
    () =>
      verifyCapturedRazorpayPayment({
        orderId,
        paymentId,
        amountRupees: 1000,
        keyId,
        keySecret,
        fetchFn,
      }),
    RazorpayCaptureError,
  );
});

test("a payment that belongs to another order is rejected", async () => {
  const { fetchFn } = gateway({ payment: { order_id: "order_OTHER" } });
  await assert.rejects(
    () =>
      verifyCapturedRazorpayPayment({
        orderId,
        paymentId,
        amountRupees: 1000,
        keyId,
        keySecret,
        fetchFn,
      }),
    RazorpayCaptureError,
  );
});

test("an order that Razorpay has not marked paid is rejected", async () => {
  const { fetchFn } = gateway({ order: { status: "attempted" } });
  await assert.rejects(
    () =>
      verifyCapturedRazorpayPayment({
        orderId,
        paymentId,
        amountRupees: 1000,
        keyId,
        keySecret,
        fetchFn,
      }),
    RazorpayCaptureError,
  );
});

test("a gateway lookup failure tells the customer not to pay again", async () => {
  const fetchFn = async () => {
    throw new Error("network down");
  };
  await assert.rejects(
    () =>
      verifyCapturedRazorpayPayment({
        orderId,
        paymentId,
        amountRupees: 1000,
        keyId,
        keySecret,
        fetchFn,
      }),
    (err) =>
      err instanceof RazorpayCaptureError && /Do not pay again/.test(err.message),
  );
});

test("a missing or malformed reference is rejected before any gateway call", async () => {
  const { fetchFn, calls } = gateway();
  await assert.rejects(
    () =>
      verifyCapturedRazorpayPayment({
        orderId: "",
        paymentId,
        amountRupees: 1000,
        keyId,
        keySecret,
        fetchFn,
      }),
    RazorpayCaptureError,
  );
  assert.equal(calls.length, 0);
});

test("both checkout paths confirm the capture with Razorpay before completing", () => {
  for (const path of [
    "../../supabase/functions/verify-razorpay-payment/index.ts",
    "../../supabase/functions/razorpay-webhook/index.ts",
  ]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(source, /verifyCapturedRazorpayPayment/, `${path} imports the check`);
    assert.match(source, /await verifyCapturedRazorpayPayment\(/, `${path} calls the check`);
  }
});
