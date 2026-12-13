// Cumulative payments on a course with an initial partial payment. Amounts
// come from the enrollment's saved quote and server-maintained paid total.
export interface StagedEnrollment {
  payment_plan?: string | null;
  amount?: number | null;
  amount_paid?: number | null;
}

export function stagedPaymentPlan(enrollment: StagedEnrollment | null | undefined) {
  if (enrollment?.payment_plan !== "staged") return null;
  const total = Math.round(Number(enrollment.amount) * 100);
  const paid = Math.round(Number(enrollment.amount_paid) * 100);
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(paid) || paid < 0) {
    throw new Error("The saved course payment amounts are invalid. Please contact support.");
  }
  const balance = Math.max(0, total - paid);
  const firstDue = Math.max(0, Math.ceil(total / 2) - paid);
  return {
    balance: balance / 100,
    nextAmount: (firstDue || balance) / 100,
    installmentType: firstDue > 0 ? "first_half" as const : "second_half" as const,
    firstDue: firstDue / 100,
    paid: paid / 100,
  };
}

/**
 * What one payment on a list-priced course costs, from the catalogue price.
 * Full pays the price, a half pays the rounded half, and the closing payment
 * pays whatever is left so the two halves always add up to the price.
 */
export function catalogueCharge(priceRupees: number | string, installmentType?: string): number {
  const price = Math.round(Number(priceRupees) * 100) / 100;
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("This course has no price set. Please contact support.");
  }
  const firstHalf = Math.round(price / 2);
  if (installmentType === "second_half") return price - firstHalf;
  if (installmentType === "first_half") return firstHalf;
  return price;
}

export function stagedExpectedAmount(enrollment: StagedEnrollment, installmentType?: string) {
  const plan = stagedPaymentPlan(enrollment);
  if (!plan) return null;
  if (plan.balance <= 0) throw new Error("This course is already fully paid for.");
  if (installmentType === "full") return plan.balance;
  if (installmentType !== plan.installmentType) {
    throw new Error("The payment balance has changed. Please refresh the payment page.");
  }
  return plan.nextAmount;
}
