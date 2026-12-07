// Payment-link rules for a newly created learner.
//
// Kept dependency-free so the unit test can transpile and run it directly.

export type PaymentCaseType = "classes_only" | "rto_only" | "lessons_with_rto";
export type PaymentCourseType = "predefined" | "custom" | "demo";

/**
 * Should a payment link be sent automatically when a learner is created?
 *
 * Classes Only and RTO + Classes both carry a course, and the enrollment
 * amount already includes the RTO part, so the payment page can collect for
 * them. Only an RTO-only service has no course to pay for online.
 */
export function shouldAutoSendCreatePaymentLink(
  caseType: PaymentCaseType | null | undefined,
  enrollmentId: string | null | undefined,
): boolean {
  return !!enrollmentId && caseType !== "rto_only";
}

/**
 * The payment page URL for one enrollment.
 *
 * The enrollment is always named: a learner can hold several services
 * (classes, RTO, a second course) and a bare `?phone=` link pays whichever
 * enrollment happens to be latest.
 */
export function buildLearnerPaymentLink(
  phone: string,
  enrollmentId: string,
  courseType?: PaymentCourseType | null,
): string {
  const typeParam = courseType === "demo" ? "&type=demo" : "";
  return `https://inlane-web-app.vercel.app/payment?phone=${phone}${typeParam}&enrollment=${enrollmentId}`;
}
