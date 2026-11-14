import { supabase } from "@/lib/supabaseClient";
import { getAllPhoneFormats } from "@/utils/phoneNormalization";

/**
 * Clears an open LL/DL resubmission request.
 *
 * `review-booking`'s `reject` sets `enrollment.licence_resubmission_requested_at`
 * (+ `_reason`) when Ops asks a funnel learner to re-upload. While it is set the
 * booking is hidden from the admin review queue and the learner home shows the
 * upload nudge; the learner-facing side clears it the moment they act, which is
 * also what brings the booking back to the admin queue.
 *
 * Best-effort by design: it runs AFTER the learner's upload/submit has already
 * succeeded, so a failure here must never surface as "upload failed" — it is
 * logged and swallowed.
 */
export async function clearLicenceResubmission({
  phone,
  learnerId,
}: {
  phone?: string | null;
  learnerId?: string | null;
}): Promise<void> {
  try {
    let learnerIds: string[] = [];
    if (learnerId) {
      learnerIds = [learnerId];
    } else if (phone) {
      // The learner app signs in by phone, in any of several stored formats.
      const { data, error } = await supabase
        .from("Learner")
        .select("id")
        .in("phone", getAllPhoneFormats(phone));
      if (error) throw error;
      learnerIds = (data ?? []).map((row) => row.id).filter(Boolean);
    }
    if (learnerIds.length === 0) return;

    const { error } = await supabase
      .from("enrollment")
      .update({
        licence_resubmission_reason: null,
        licence_resubmission_requested_at: null,
      })
      .in("learner_id", learnerIds)
      // Only touch rows that actually carry the marker.
      .not("licence_resubmission_requested_at", "is", null);
    if (error) throw error;
  } catch (error) {
    console.error("[licence-resubmission] clear failed", error);
  }
}
