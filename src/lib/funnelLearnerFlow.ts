// The funnel's own, isolated learner mini-flow (2026-11-13 redesign).
//
// A website-purchase learner gets a completely separate, 3-step path — car
// commerce questions, signature, licence upload — instead of the normal
// (Sales-origin) onboarding chain (/onboard/birthday -> /onboard/aadhar ->
// /onboard/signature -> /createSchedule/*). The normal chain and its pages are
// untouched (byte-identical to origin/main); this module and the three new
// routes it supports are additive and separate on purpose, so a funnel
// request and a Sales request are never mixed on the learner side.
//
// Reused, not duplicated: the car-commerce fields, the signature fields/
// storage bucket, and the licence-upload bucket are the EXACT same ones the
// normal flow and the admin screens (Car Commerce Leads, Learner Issue Fixer,
// Website bookings) already read — only the learner-facing pages are new.
import { useQuery } from "@tanstack/react-query";

import { useUser } from "@/context/auth-context";
import {
  type FunnelLicenceStatus,
  needsLicenceApplication,
  parseFunnelLicenceStatus,
} from "@/lib/funnelLicenceStep";
import {
  FUNNEL_REJECTED_ROUTE,
  parseFunnelRejection,
} from "@/lib/funnelRejection";
import { supabase } from "@/lib/supabaseClient";
import { getAllPhoneFormats } from "@/utils/phoneNormalization";

import { hasSubmittedRtoApplication, isPaidFunnelRtoCourse, matchingRtoApplication } from "@/lib/funnelRtoOnboarding";

export const FUNNEL_LICENCE_ROUTE = "/funnel-onboarding/licence";

export interface FunnelLearnerStatus {
  /** This learner has at least one funnel-origin enrollment — the one existing, project-wide marker. */
  isFunnelLearner: boolean;
  carCommerceDone: boolean;
  signatureDone: boolean;
  licenceUploaded: boolean;
  /** An Ops reject (review-booking) is asking for a fresh licence upload. */
  resubmissionRequested: boolean;
  resubmissionReason: string | null;
  /** Ops REJECTED this funnel request (Schedule management > Funnel requests): the learner sees the rejected page. */
  requestRejected: boolean;
  /** Ops's reason for the rejection, shown to the learner. */
  rejectionReason: string | null;
  /** Booking-time answer to "Do you have a 4-wheeler driving licence?" —
   * false means they have neither a DL nor an LL yet, so step 3 of
   * onboarding is the in-app RTO/LL application form instead of an upload. */
  hasADL: boolean | null;
  /** What the learner said about a 4-wheeler licence on the website (dl | ll | none). null = older purchase: the
   * original has_a_DL rule applies. See lib/funnelLicenceStep.ts. */
  licenceStatus: FunnelLicenceStatus | null;
  loading: boolean;
  unavailable: boolean;
  rtoFirst: boolean;
  rtoApplicationId: string | null;
}

const NOT_FUNNEL: FunnelLearnerStatus = {
  isFunnelLearner: false,
  carCommerceDone: false,
  signatureDone: false,
  licenceUploaded: false,
  resubmissionRequested: false,
  resubmissionReason: null,
  requestRejected: false,
  rejectionReason: null,
  hasADL: null,
  licenceStatus: null,
  loading: false,
  unavailable: false,
  rtoFirst: false,
  rtoApplicationId: null,
};

export function useFunnelLearnerStatus(
  learnerId: string | null | undefined,
  phone: string | null | undefined,
): FunnelLearnerStatus {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["funnel-learner-flow", learnerId],
    enabled: !!learnerId,
    queryFn: async () => {
      const { data: learner, error: learnerError } = await supabase
        .from("Learner")
        .select("driving_motivation, signature_storage_path, has_a_DL")
        .eq("id", learnerId as string)
        .maybeSingle();
      if (learnerError) throw learnerError;

      // `funnel_licence_status` is additive DDL not in the generated types yet (same pattern as ll_applications below).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: enrollments, error: enrollError } = await (supabase as any)
        .from("enrollment")
        .select(
          "acquired_via_funnel, licence_resubmission_requested_at, licence_resubmission_reason, funnel_licence_status, case_type, payment_status, four_wheeler_requirement",
        )
        .eq("learner_id", learnerId as string)
        .eq("acquired_via_funnel", true)
        .in("status", ["active", "pending"])
        .order("created_at", { ascending: false })
        .limit(20);
      if (enrollError) throw enrollError;

      const isFunnelLearner = (enrollments ?? []).length > 0;
      // An abandoned checkout may leave a newer pending enrollment; do not
      // let it hide the service the learner actually paid for.
      const latest = enrollments?.find((e: { payment_status?: string }) =>
        e.payment_status === "full_paid" || e.payment_status === "half_paid") ?? enrollments?.[0] ?? null;
      const licenceStatus = parseFunnelLicenceStatus(
        latest?.funnel_licence_status,
      );
      const rejection = parseFunnelRejection(
        latest?.licence_resubmission_requested_at,
        latest?.licence_resubmission_reason,
      );

      const rtoFirst = isPaidFunnelRtoCourse(latest);
      let rtoApplicationId: string | null = null;
      let licenceUploaded = false;
      if (rtoFirst) {
        const { data: apps, error: appError } = await (supabase as any)
          .from("ll_applications")
          .select("id,status,services,form_submitted_at")
          .eq("learner_id", learnerId)
          .order("created_at", { ascending: false });
        if (appError) throw appError;
        const app = matchingRtoApplication(apps ?? []);
        rtoApplicationId = app?.id ?? null;
        licenceUploaded = hasSubmittedRtoApplication(app);
      } else if (isFunnelLearner && needsLicenceApplication(learner?.has_a_DL, licenceStatus)) {
        // No DL and no LL yet at booking time: "done" means they have
        // actually filled the RTO/LL application in-app, not merely that a
        // row exists — a course+RTO-addon purchase already opens one at
        // 'payment_received' / 'docs_link_sent' (Ops's "send them a link"
        // stage) before the learner has touched anything, so those two
        // statuses must NOT count as done or step 3 gets skipped with
        // nothing ever filled in.
        // `ll_applications` is additive DDL not in the generated types yet
        // (same pattern as queries/llCustomer.ts).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data: app, error: appError } = await (supabase as any)
          .from("ll_applications")
          .select("id")
          .eq("learner_id", learnerId as string)
          .not(
            "status",
            "in",
            "(payment_received,docs_link_sent,dl_delivered,closed)",
          )
          .limit(1)
          .maybeSingle();
        if (appError) throw appError;
        licenceUploaded = !!app;
      } else if (isFunnelLearner && phone) {
        for (const format of getAllPhoneFormats(phone)) {
          const { data: files, error: listError } = await supabase.storage
            .from("LL")
            .list(format);
          if (listError) continue;
          if (files && files.length > 0) {
            licenceUploaded = true;
            break;
          }
        }
      }

      return {
        isFunnelLearner,
        carCommerceDone: !!learner?.driving_motivation,
        signatureDone: !!learner?.signature_storage_path,
        licenceUploaded,
        resubmissionRequested: !!latest?.licence_resubmission_requested_at,
        resubmissionReason: latest?.licence_resubmission_reason ?? null,
        requestRejected: rejection.rejected,
        rejectionReason: rejection.reason,
        hasADL: learner?.has_a_DL ?? null,
        licenceStatus,
        rtoFirst,
        rtoApplicationId,
      };
    },
  });

  if (!learnerId) return { ...NOT_FUNNEL, loading: isLoading };
  if (!data) return { ...NOT_FUNNEL, loading: isLoading, unavailable: isError };
  return { ...data, loading: isLoading, unavailable: false };
}

/** Convenience wrapper reading the signed-in learner's id/phone via auth context. */
export function useCurrentFunnelLearnerStatus(
  learnerId: string | null | undefined,
): FunnelLearnerStatus {
  const { phone } = useUser();
  return useFunnelLearnerStatus(learnerId, phone ?? null);
}

/**
 * The funnel mini-flow route this learner should be on right now, or null when
 * they have finished all three steps (and may proceed to the normal /home).
 * A re-upload request (resubmissionRequested) always sends them back to the
 * licence step, even if a file was present before — the earlier one was
 * rejected.
 */
export function nextFunnelOnboardingRoute(
  status: FunnelLearnerStatus,
): string | null {
  if (!status.isFunnelLearner) return null;
  // A rejected funnel request goes to its own page, before anything else (Sales-origin learners never get here).
  if (status.requestRejected) return FUNNEL_REJECTED_ROUTE;
  if (status.rtoFirst) return status.resubmissionRequested || !status.licenceUploaded ? FUNNEL_LICENCE_ROUTE : null;
  if (!status.carCommerceDone) return "/funnel-onboarding/car-commerce";
  if (!status.signatureDone) return "/funnel-onboarding/signature";
  if (status.resubmissionRequested || !status.licenceUploaded) {
    return "/funnel-onboarding/licence";
  }
  return null;
}
