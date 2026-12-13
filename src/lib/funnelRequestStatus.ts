// Where a website-purchase (funnel) learner's class request stands, for the learner app.
//
// A funnel purchase's lessons carry `Schedule.booking_id` (Sales-origin lessons never do):
//   status 'tentative'  -> paid, waiting for Ops to approve in Schedule management > Web funnel requests
//   status 'booked'     -> Ops approved: the classes are real (same rows every other module reads)
// (A REJECTED request is a different signal: the enrollment's licence_resubmission marker, see lib/funnelRejection.ts.)
//
// Pure derivation + one small query, so the learner home can say "awaiting approval" / "approved and booked" instead of
// the generic "Set up your lessons" that a normal (Sales-origin) learner sees.

import { useQuery } from "@tanstack/react-query";

import {
  deriveFunnelRequestStatus,
  type FunnelLessonRow,
  type FunnelRequestStatus,
} from "@/lib/funnelRequestPhase";
import { supabase } from "@/lib/supabaseClient";

export { deriveFunnelRequestStatus };
export type {
  FunnelLessonRow,
  FunnelRequestPhase,
  FunnelRequestStatus,
} from "@/lib/funnelRequestPhase";

export function useFunnelRequestStatus(
  learnerId: string | null | undefined,
  enabled = true,
) {
  const { data, isLoading } = useQuery({
    queryKey: ["funnel-request-status", learnerId],
    enabled: !!learnerId && enabled,
    queryFn: async () => {
      const { data: rows, error } = await supabase
        .from("Schedule")
        .select("status, date, start_time, started_at, ended_at")
        .eq("learner_id", learnerId as string)
        .not("booking_id", "is", null)
        .not("status", "in", "(cancelled,rejected)");
      if (error) throw error;
      return deriveFunnelRequestStatus(rows as FunnelLessonRow[]);
    },
  });
  const status: FunnelRequestStatus = data ?? {
    phase: "none",
    lessonCount: 0,
    firstLesson: null,
  };
  return { ...status, loading: !!learnerId && enabled && isLoading };
}
