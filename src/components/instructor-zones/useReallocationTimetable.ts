import { useQuery } from "@tanstack/react-query";

import { addDaysISO } from "@/lib/sales-dashboard/validation";
import { supabase } from "@/lib/supabaseClient";
import {
  type ReallocationAppointment,
  validTimetableInterval,
} from "@/lib/trainer-reallocation/timetable";

// Read-only details for ONE already-returned matcher candidate. No instructor
// discovery, ranking, area/radius lookup or speculative availability engine.
export function useReallocationTimetable(
  accountId: string | undefined,
  instructorId: string | undefined,
  from: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["trainer-reallocation-calendar", accountId, instructorId, from],
    enabled: enabled && !!accountId && !!instructorId,
    queryFn: async ({ signal }) => {
      const rows: ReallocationAppointment[] = [];
      const to = addDaysISO(from, 6);
      const requestSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(20000),
      ]);
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await supabase
          .from("Schedule")
          .select(
            "id,instructor_id,date,start_time,end_time,status,isTentative,learner:learner_id(name,area)",
          )
          .eq("instructor_id", instructorId!)
          .gte("date", from)
          .lte("date", to)
          .order("id", { ascending: true })
          .range(offset, offset + 999)
          .abortSignal(requestSignal);
        if (error) throw error;
        const page = (data ?? []) as unknown as ReallocationAppointment[];
        if (
          page.some(
            (row) =>
              row.instructor_id !== instructorId ||
              row.date < from ||
              row.date > to ||
              !validTimetableInterval(row),
          )
        )
          throw new Error(
            "Instructor timetable could not be verified. Refresh and try again.",
          );
        rows.push(...page);
        if (page.length < 1000) break;
      }
      return rows;
    },
    staleTime: 0,
    // Never show the previous instructor's rows during a key/account change.
    placeholderData: undefined,
    retry: false,
    refetchInterval: 30000,
  });
}
