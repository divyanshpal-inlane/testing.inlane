// Confirm with Razorpay that the money was really captured for this order and
// amount, before a payment row is marked completed.
//
// The checkout signature proves the callback came from Razorpay. It does not
// prove that the payment reached `captured` (an authorised-only payment still
// gets a signature), nor that the payment belongs to this order and amount.
// This module reads both records from Razorpay and checks all of them.

export class RazorpayCaptureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RazorpayCaptureError";
  }
}

export function razorpayAuthHeader(keyId: string, keySecret: string): string {
  return `Basic ${btoa(`${keyId}:${keySecret}`)}`;
}

export interface CaptureCheckInput {
  orderId: string;
  paymentId: string;
  /** Amount owed, in rupees, as stored on the payment row. */
  amountRupees: number;
  keyId: string;
  keySecret: string;
  fetchFn?: typeof fetch;
}

/** Returns the Razorpay payment record, or throws when it is not a captured payment for this order and amount. */
export async function verifyCapturedRazorpayPayment({
  orderId,
  paymentId,
  amountRupees,
  keyId,
  keySecret,
  fetchFn = fetch,
}: CaptureCheckInput): Promise<Record<string, unknown>> {
  const paise = Math.round(Number(amountRupees) * 100);
  if (
    !keyId ||
    !keySecret ||
    typeof orderId !== "string" ||
    !orderId.startsWith("order_") ||
    typeof paymentId !== "string" ||
    !paymentId.startsWith("pay_") ||
    !Number.isFinite(paise) ||
    paise <= 0
  ) {
    throw new RazorpayCaptureError("This payment cannot be matched to an order.");
  }

  const headers = { Authorization: razorpayAuthHeader(keyId, keySecret) };
  let order: Record<string, any>;
  let payment: Record<string, any>;
  try {
    const [orderResponse, paymentResponse] = await Promise.all([
      fetchFn(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`, {
        headers,
        signal: AbortSignal.timeout(10000),
      }),
      fetchFn(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
        headers,
        signal: AbortSignal.timeout(10000),
      }),
    ]);
    if (!orderResponse.ok || !paymentResponse.ok) throw new Error("gateway lookup failed");
    order = await orderResponse.json();
    payment = await paymentResponse.json();
  } catch (error) {
    console.error(
      "razorpay-capture: lookup failed",
      error instanceof Error ? error.message : error,
    );
    throw new RazorpayCaptureError(
      "We could not confirm this payment with Razorpay yet. Do not pay again; the payment will be checked automatically.",
    );
  }

  const matches =
    order?.id === orderId &&
    payment?.id === paymentId &&
    payment?.order_id === orderId &&
    order?.amount === paise &&
    payment?.amount === paise &&
    order?.currency === "INR" &&
    payment?.currency === "INR" &&
    order?.status === "paid" &&
    payment?.status === "captured";

  if (!matches) {
    console.error("razorpay-capture: mismatch", {
      orderId,
      paymentId,
      expectedPaise: paise,
      orderStatus: order?.status,
      orderAmount: order?.amount,
      paymentStatus: payment?.status,
      paymentAmount: payment?.amount,
      paymentOrderId: payment?.order_id,
    });
    throw new RazorpayCaptureError(
      "The payment is not captured for this order and amount.",
    );
  }

  return payment;
}
