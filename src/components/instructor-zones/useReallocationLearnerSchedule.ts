import { useQuery } from "@tanstack/react-query";

import { addDaysISO } from "@/lib/sales-dashboard/validation";
import { supabase } from "@/lib/supabaseClient";
import type { LearnerClass } from "@/lib/trainer-reallocation/learner-schedule";
import { validTimetableInterval } from "@/lib/trainer-reallocation/timetable";

// Read-only: the selected learner's own classes for the visible week, so the
// learner grid can show them like Reschedule Request does.
export function useReallocationLearnerSchedule(
  accountId: string | undefined,
  learnerId: string | undefined,
  from: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: [
      "trainer-reallocation-learner-schedule",
      accountId,
      learnerId,
      from,
    ],
    enabled: enabled && !!accountId && !!learnerId,
    queryFn: async ({ signal }) => {
      const rows: LearnerClass[] = [];
      const to = addDaysISO(from, 6);
      const requestSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(20000),
      ]);
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await supabase
          .from("Schedule")
          .select(
            "id,learner_id,instructor_id,date,start_time,end_time,status,isTentative",
          )
          .eq("learner_id", learnerId!)
          .gte("date", from)
          .lte("date", to)
          .order("id", { ascending: true })
          .range(offset, offset + 999)
          .abortSignal(requestSignal);
        if (error) throw error;
        const page = (data ?? []) as unknown as LearnerClass[];
        if (
          page.some(
            (row) =>
              row.learner_id !== learnerId ||
              row.date < from ||
              row.date > to ||
              !validTimetableInterval(row),
          )
        )
          throw new Error(
            "Learner schedule could not be verified. Refresh and try again.",
          );
        rows.push(...page);
        if (page.length < 1000) break;
      }
      return rows;
    },
    staleTime: 0,
    placeholderData: undefined,
    retry: false,
    refetchInterval: 30000,
  });
}
