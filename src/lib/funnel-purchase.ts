// Where a paid WEBSITE purchase is in the normal Operations flow.
//
// Website purchases are not a separate stream: they appear in New Schedules,
// Active Learners, Payment Tracker and the LL -> DL Pipeline like any Sales-sold
// purchase. This helper only turns the facts returned by the read-only RPC
// `get_funnel_purchases_overview` into plain-language labels and the
// pre-conditions for approving the customer's proposed class plan.

export interface FunnelPurchase {
  booking_id: string;
  created_at: string;
  booking_status: string;
  case_type: string | null;
  course_name: string | null;
  total_amount: number | null;
  learner_id: string | null;
  learner_name: string | null;
  learner_phone: string | null;
  onboarding_completed: boolean;
  signature_present: boolean;
  has_a_dl: boolean;
  /** Files in the learner's LL storage folder (front + back of the licence = 2). */
  licence_files: number;
  request_pending: boolean;
  request_completed: boolean;
  held_lessons: number;
  booked_lessons: number;
  total_lessons: number | null;
  ll_status: string | null;
  ll_services: string[] | null;
  licence_resubmission_requested: boolean;
}

export type FunnelStageTone = "done" | "wait" | "action" | "info";

export interface FunnelStage {
  label: string;
  tone: FunnelStageTone;
}

/** Ops rule: both sides of the driving licence are required. */
export const LICENCE_FILES_REQUIRED = 2;

const hasClasses = (p: FunnelPurchase) => p.case_type !== "rto_only";

export function funnelPurchaseStage(
  p: FunnelPurchase,
  llLabel: (status: string) => string = (s) => s.replace(/_/g, " "),
): FunnelStage {
  if (!hasClasses(p)) {
    return p.ll_status
      ? { label: `RTO: ${llLabel(p.ll_status)}`, tone: "info" }
      : { label: "RTO application not found", tone: "action" };
  }
  const total = p.total_lessons ?? 0;
  if (total > 0 && p.booked_lessons >= total) {
    return { label: "Classes booked", tone: "done" };
  }
  if (!p.onboarding_completed) {
    return { label: "Onboarding pending", tone: "wait" };
  }
  if (p.held_lessons > 0 && total > 0 && p.held_lessons < total) {
    return {
      label: `Partial plan (${p.held_lessons}/${total}) - needs completion`,
      tone: "action",
    };
  }
  if (!p.request_pending && !p.request_completed && p.held_lessons === 0) {
    return { label: "Preferences pending", tone: "wait" };
  }
  if (p.held_lessons > 0) {
    return { label: "Proposed plan awaiting approval", tone: "action" };
  }
  return { label: "Awaiting scheduling", tone: "action" };
}

/** Reasons the proposed plan cannot be approved yet (empty = ready). */
export function planApprovalBlockers(p: FunnelPurchase): string[] {
  const out: string[] = [];
  const total = p.total_lessons ?? 0;
  if (p.held_lessons === 0)
    out.push("No proposed plan is held for this customer");
  else if (total > 0 && p.held_lessons < total)
    out.push(`Plan is partial (${p.held_lessons} of ${total} lessons)`);
  if (!p.onboarding_completed) out.push("Onboarding is not complete");
  if (!p.signature_present) out.push("Signature not uploaded");
  if (p.has_a_dl && p.licence_files < LICENCE_FILES_REQUIRED)
    out.push("Driving licence needs both sides uploaded");
  if (p.licence_resubmission_requested)
    out.push("Licence re-upload requested and not yet received");
  return out;
}

export interface FunnelCounts {
  total: number;
  onboardingDone: number;
  onboardingPending: number;
  awaitingApproval: number;
  partialPlans: number;
  classesBooked: number;
}

export function funnelCounts(rows: FunnelPurchase[]): FunnelCounts {
  const classRows = rows.filter(hasClasses);
  const stage = (p: FunnelPurchase) => funnelPurchaseStage(p).label;
  return {
    total: rows.length,
    onboardingDone: classRows.filter((p) => p.onboarding_completed).length,
    onboardingPending: classRows.filter((p) => !p.onboarding_completed).length,
    awaitingApproval: classRows.filter(
      (p) => stage(p) === "Proposed plan awaiting approval",
    ).length,
    partialPlans: classRows.filter((p) => stage(p).startsWith("Partial plan"))
      .length,
    classesBooked: classRows.filter((p) => stage(p) === "Classes booked")
      .length,
  };
}
