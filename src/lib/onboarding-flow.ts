import { selectLatestLearnerServiceEnrollment } from "@/lib/learner-service";

/**
 * Onboarding-flow correction (Learner Issue Fixer).
 *
 * A learner's onboarding route is decided by the case_type of their latest
 * active/pending enrollment (see learner-service.ts):
 *   classes_only     -> the classes onboarding form
 *   lessons_with_rto -> the LL (licence) flow first
 * Sales sometimes picks the wrong one. Only these two are correctable here;
 * rto_only is a different service (no classes) and is deliberately excluded.
 */
export type CorrectableFlow = "classes_only" | "lessons_with_rto";

export const FLOW_LABEL: Record<CorrectableFlow, string> = {
  classes_only: "Classes Only",
  lessons_with_rto: "RTO + Classes",
};

/**
 * Where the customer lands, as the app behaves today. The exact RTO + Classes
 * entry page is still to be confirmed by product; this states current behaviour.
 */
export const FLOW_ROUTE: Record<CorrectableFlow, string> = {
  classes_only: "The classes onboarding form (no LL form).",
  lessons_with_rto:
    "The LL (licence) flow first, then the classes setup once the LL is received.",
};

export type LicenceRequirement = "ll" | "dl" | "ll_and_dl" | "not_required";

export const LICENCE_REQUIREMENT_OPTIONS: {
  value: LicenceRequirement;
  label: string;
}[] = [
  { value: "not_required", label: "Not required" },
  { value: "ll", label: "Learner's licence (LL)" },
  { value: "dl", label: "Driving licence (DL)" },
  { value: "ll_and_dl", label: "LL and DL" },
];

export function isCorrectableFlow(
  caseType: string | null | undefined,
): caseType is CorrectableFlow {
  return caseType === "classes_only" || caseType === "lessons_with_rto";
}

export function otherFlow(flow: CorrectableFlow): CorrectableFlow {
  return flow === "classes_only" ? "lessons_with_rto" : "classes_only";
}

export function flowLabel(caseType: string | null | undefined): string {
  if (isCorrectableFlow(caseType)) return FLOW_LABEL[caseType];
  if (caseType === "rto_only") return "RTO Only";
  return "Not set (legacy)";
}

/**
 * The enrollment the learner app routes on: the latest active/pending one that
 * has a case_type. The correction must edit exactly this row, otherwise the fix
 * would not change where the customer lands.
 */
export function pickRoutingEnrollment<
  T extends { case_type: string | null; created_at: string; status: string },
>(enrollments: readonly T[]): T | null {
  return selectLatestLearnerServiceEnrollment(enrollments);
}

export interface FlowChangeInput {
  from: CorrectableFlow;
  to: CorrectableFlow;
  twoWheeler: string | null;
  fourWheeler: string | null;
}

/** Client-side mirror of the database checks (the database is the authority). */
export function validateFlowChange(input: FlowChangeInput): string | null {
  if (input.from === input.to) return "That is already the current flow.";
  if (input.to === "lessons_with_rto") {
    const valid = LICENCE_REQUIREMENT_OPTIONS.map((o) => o.value as string);
    if (!input.twoWheeler || !valid.includes(input.twoWheeler)) {
      return "Choose the 2-wheeler licence requirement.";
    }
    if (!input.fourWheeler || !valid.includes(input.fourWheeler)) {
      return "Choose the 4-wheeler licence requirement.";
    }
    if (
      input.twoWheeler === "not_required" &&
      input.fourWheeler === "not_required"
    ) {
      return "Select at least one 2-wheeler or 4-wheeler RTO service.";
    }
  }
  return null;
}

export interface FlowWarningContext {
  to: CorrectableFlow;
  /** The learner already has an LL application on file. */
  hasLLApplication: boolean;
  /** Money has been received on the routing enrollment. */
  hasPayment: boolean;
}

/** Non-blocking notes shown before the admin confirms. */
export function flowChangeWarnings(ctx: FlowWarningContext): string[] {
  const notes: string[] = [
    "Only the onboarding flow changes. Lessons, bookings and payment records are not touched.",
  ];
  if (ctx.hasPayment) {
    notes.push(
      "A payment is already recorded on this enrollment; it stays exactly as it is.",
    );
  }
  if (ctx.to === "classes_only" && ctx.hasLLApplication) {
    notes.push(
      "An LL application already exists for this learner and is kept. If it is approved but has no LL number yet, the app can still show the LL screen until it is resolved.",
    );
  }
  if (ctx.to === "classes_only") {
    notes.push(
      "The RTO licence choices are kept, so switching back later restores them.",
    );
  }
  return notes;
}
