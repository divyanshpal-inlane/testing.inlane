// A funnel (website-purchase) request that Ops REJECTED in "Schedule management > Funnel requests".
//
// `review-booking`'s reject writes enrollment.licence_resubmission_requested_at (+ _reason) on the learner's FUNNEL
// enrollment (acquired_via_funnel = true). That marker is the single signal: while it is set the learner sees the
// rejected page with Ops's reason; an approve clears it (and the learner moves on). Sales-origin learners have no funnel
// enrollment, so they never see any of this. Pure, so it can be tested without the app.

export const FUNNEL_REJECTED_ROUTE = "/funnel-onboarding/rejected";

export interface FunnelRejection {
  rejected: boolean;
  reason: string | null;
}

export function parseFunnelRejection(
  requestedAt: string | null | undefined,
  reason: string | null | undefined,
): FunnelRejection {
  const rejected = !!requestedAt;
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  return { rejected, reason: rejected && trimmed ? trimmed : null };
}
