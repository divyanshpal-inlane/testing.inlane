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
import { supabase } from "@/lib/supabaseClient";
import { getAllPhoneFormats } from "@/utils/phoneNormalization";

export interface FunnelLearnerStatus {
  /** This learner has at least one funnel-origin enrollment — the one existing, project-wide marker. */
  isFunnelLearner: boolean;
  carCommerceDone: boolean;
  signatureDone: boolean;
  licenceUploaded: boolean;
  /** An Ops reject (review-booking) is asking for a fresh licence upload. */
  resubmissionRequested: boolean;
  resubmissionReason: string | null;
  loading: boolean;
}

const NOT_FUNNEL: FunnelLearnerStatus = {
  isFunnelLearner: false,
  carCommerceDone: false,
  signatureDone: false,
  licenceUploaded: false,
  resubmissionRequested: false,
  resubmissionReason: null,
  loading: false,
};

export function useFunnelLearnerStatus(
  learnerId: string | null | undefined,
  phone: string | null | undefined,
): FunnelLearnerStatus {
  const { data, isLoading } = useQuery({
    queryKey: ["funnel-learner-flow", learnerId],
    enabled: !!learnerId,
    queryFn: async () => {
      const { data: learner, error: learnerError } = await supabase
        .from("Learner")
        .select("driving_motivation, signature_storage_path")
        .eq("id", learnerId as string)
        .maybeSingle();
      if (learnerError) throw learnerError;

      const { data: enrollments, error: enrollError } = await supabase
        .from("enrollment")
        .select(
          "acquired_via_funnel, licence_resubmission_requested_at, licence_resubmission_reason",
        )
        .eq("learner_id", learnerId as string)
        .eq("acquired_via_funnel", true)
        .order("created_at", { ascending: false })
        .limit(1);
      if (enrollError) throw enrollError;

      const isFunnelLearner = (enrollments ?? []).length > 0;
      const latest = enrollments?.[0] ?? null;

      let licenceUploaded = false;
      if (phone) {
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
      };
    },
  });

  if (!learnerId) return { ...NOT_FUNNEL, loading: isLoading };
  if (!data) return { ...NOT_FUNNEL, loading: isLoading };
  return { ...data, loading: isLoading };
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
  if (!status.carCommerceDone) return "/funnel-onboarding/car-commerce";
  if (!status.signatureDone) return "/funnel-onboarding/signature";
  if (status.resubmissionRequested || !status.licenceUploaded) {
    return "/funnel-onboarding/licence";
  }
  return null;
}
