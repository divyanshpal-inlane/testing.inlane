import {
  QueryClient,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { coursePreferenceSlots } from "@/lib/coursePreferences";
import {
  filterUnfulfilledSchedulingRequests,
  withScheduleProgress,
} from "@/lib/scheduling-requests";
import { supabase } from "@/lib/supabaseClient";
import { Database } from "@/types/database.types";
import { TimeSlot } from "@/types/schedule";

// Admin uses the infinite queue; other screens still use the regular query.
export function invalidateSchedulingRequestQueries(
  queryClient: QueryClient,
  learnerId?: string,
) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ["scheduling-requests"] }),
    queryClient.invalidateQueries({
      queryKey: ["scheduling-requests-infinite"],
    }),
    queryClient.invalidateQueries({
      queryKey: learnerId
        ? ["learnerRescheduleRequests", learnerId]
        : ["learnerRescheduleRequests"],
    }),
    queryClient.invalidateQueries({ queryKey: ["scheduling-request-stats"] }),
  ]);
}

export function useSchedulePreferences(learnerId?: string) {
  return useQuery({
    queryKey: ["schedulePreferences", learnerId],
    queryFn: async () => {
      if (!learnerId) return [];

      const { data, error } = await supabase
        .from("schedule_preferences")
        .select("*")
        .eq("learner_id", learnerId);

      if (error) throw error;

      return data;
    },
    enabled: !!learnerId,
  });
}

export function useUpdatePreference() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      learnerId,
      preferences,
    }: {
      learnerId: string;
      preferences: {
        day: number;
        timeSlot: TimeSlot;
      }[];
    }) => {
      // First delete existing preferences
      const { error: deleteError } = await supabase
        .from("schedule_preferences")
        .delete()
        .eq("learner_id", learnerId);

      if (deleteError) throw deleteError;

      // Transform preferences to match the database schema
      const dbPreferences = preferences.map((pref) => ({
        learner_id: learnerId,
        day_of_week: pref.day,
        time_slot: pref.timeSlot,
      }));

      // Then insert new preferences
      const { data, error } = await supabase
        .from("schedule_preferences")
        .insert(dbPreferences);

      if (error) throw error;
      return data;
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({
        queryKey: ["schedulePreferences", variables.learnerId],
      });
      // Drop old recommendations before rechecking the newly saved choices.
      // Reset refetches active searches only; it never starts a roster scan.
      void queryClient.resetQueries({ queryKey: ["trainer-replacements"] });
    },
  });
}

export function useSchedulingRequests() {
  return useQuery({
    queryKey: ["scheduling-requests"],
    queryFn: async () => {
      // Keep the actual request enrollment and original class identity.
      const { data: learners, error: learnersError } = await supabase
        .from("reschedule_requests")
        .select(
          `id, learner_id, enrollment_id, original_schedule_ids, initiated_by, initiator, type, status, lesson_ids, amount, created_at,
          Learner(id, name, phone, email, area, pick_up_location, address_lat, address_lng,
            preferred_start_date, preferred_completion_days, prefers_two_hour_classes,
            two_hour_days, DL_test_date, pincode, signed_up, created_at)`,
        )
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .order("id", { ascending: false });

      if (learnersError) throw learnersError;
      if (!learners) return [];

      // Filter out learners who already have schedules created
      // This prevents already-scheduled learners from appearing in the "New Schedules" tab
      // BUT: Do NOT filter out reschedule/lesson10 requests - those are for learners who already have schedules!
      if (learners.length === 0) return [];

      const learnerIds = learners
        .map((r) => r.learner_id)
        .filter((id): id is string => !!id);

      if (learnerIds.length === 0) return [];

      // Include lesson/status metadata so unrelated or cancelled classes
      // cannot incorrectly hide a learner who still needs scheduling.
      const { data: existingSchedules, error: scheduleError } = await supabase
        .from("Schedule")
        .select(
          "learner_id, enrollment_id, lesson_id, created_at, status, isTentative",
        )
        .in("learner_id", learnerIds);

      if (scheduleError) {
        console.error("Error checking existing schedules:", scheduleError);
        // If query fails, return all pending requests to be safe
        return learners;
      }

      return withScheduleProgress(
        filterUnfulfilledSchedulingRequests(learners, existingSchedules ?? []),
        existingSchedules ?? [],
      );
    },
    staleTime: 30 * 1000,
    refetchInterval: 30 * 1000,
  });
}

// Infinite scroll version of useSchedulingRequests
// Fetches requests in batches of 25 for incremental loading
export function useInfiniteSchedulingRequests() {
  return useInfiniteQuery({
    queryKey: ["scheduling-requests-infinite"],
    queryFn: async ({ pageParam = 0 }) => {
      const BATCH_SIZE = 25;
      const from = pageParam;
      const to = from + BATCH_SIZE - 1;

      // Keep the same identity fields in the paginated request adapter.
      const { data: learners, error: learnersError } = await supabase
        .from("reschedule_requests")
        .select(
          `id, learner_id, enrollment_id, original_schedule_ids, initiated_by, initiator, type, status, lesson_ids, amount, created_at,
          Learner(id, name, phone, email, area, pick_up_location, address_lat, address_lng,
            preferred_start_date, preferred_completion_days, prefers_two_hour_classes,
            two_hour_days, DL_test_date, pincode, signed_up, created_at)`,
        )
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to);

      if (learnersError) throw learnersError;

      // Track raw fetched count to determine if there are more pages
      const rawFetchedCount = learners?.length ?? 0;

      if (!learners || learners.length === 0) {
        return { data: [], hasMoreInDb: false };
      }

      // Apply the same schedule-checking logic as the original query
      const learnerIds = learners
        .map((r) => r.learner_id)
        .filter((id): id is string => !!id);

      if (learnerIds.length === 0) {
        return { data: [], hasMoreInDb: rawFetchedCount >= BATCH_SIZE };
      }

      // Same fulfillment rules as the regular queue.
      const { data: existingSchedules, error: scheduleError } = await supabase
        .from("Schedule")
        .select(
          "learner_id, enrollment_id, lesson_id, created_at, status, isTentative",
        )
        .in("learner_id", learnerIds);

      if (scheduleError) {
        console.error("Error checking existing schedules:", scheduleError);
        return { data: learners, hasMoreInDb: rawFetchedCount >= BATCH_SIZE };
      }

      const filteredLearners = withScheduleProgress(
        filterUnfulfilledSchedulingRequests(learners, existingSchedules ?? []),
        existingSchedules ?? [],
      );

      // Return both the filtered data and whether there are more records in the DB
      // We determine hasMoreInDb based on the RAW fetched count, not filtered count
      return {
        data: filteredLearners,
        hasMoreInDb: rawFetchedCount >= BATCH_SIZE,
      };
    },
    getNextPageParam: (lastPage, allPages) => {
      const BATCH_SIZE = 25;
      // Check hasMoreInDb flag based on RAW database count, not filtered results
      // This ensures we keep fetching even when many records are filtered out
      if (!lastPage || !lastPage.hasMoreInDb) return undefined;
      // Next offset is number of pages * batch size
      return allPages.length * BATCH_SIZE;
    },
    initialPageParam: 0,
    staleTime: 30 * 1000,
    refetchInterval: 30 * 1000,
  });
}

// Fetches latest enrollment.progress.type per learner so the admin queue can
// sub-categorize "new" scheduling requests into course / demo / topup.
export function useEnrollmentTypesByLearner(learnerIds: string[]) {
  return useQuery({
    queryKey: ["enrollment-types-by-learner", [...learnerIds].sort()],
    enabled: learnerIds.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("enrollment")
        .select("learner_id, course_id, progress, created_at")
        .in("learner_id", learnerIds)
        .order("created_at", { ascending: false });

      if (error) throw error;

      const latestByLearner = new Map<
        string,
        { type: string | null; hours: number | null }
      >();
      for (const e of data || []) {
        if (latestByLearner.has(e.learner_id)) continue;
        const progress = e.progress as
          | { type?: string; total_hours?: number }
          | null
          | undefined;
        latestByLearner.set(e.learner_id, {
          type: progress?.type ?? (e.course_id ? "course" : null),
          hours: progress?.total_hours ?? null,
        });
      }
      return latestByLearner;
    },
    staleTime: 30 * 1000,
  });
}

export function useLearnerSchedulePreferences(learnerId: string | undefined) {
  return useQuery({
    queryKey: ["learnerSchedulePreferences", learnerId],
    queryFn: learnerId
      ? async () => {
          const { data, error } = await supabase
            .from("schedule_preferences")
            .select("*")
            .eq("learner_id", learnerId);

          if (error) throw error;
          return data;
        }
      : skipToken,
  });
}

export function useLearnerRescheduleRequests(learnerId: string | undefined) {
  return useQuery({
    queryKey: ["learnerRescheduleRequests", learnerId],
    queryFn: learnerId
      ? async () => {
          const { data, error } = await supabase
            .from("reschedule_requests")
            .select("*")
            .eq("learner_id", learnerId)
            .eq("status", "pending");

          if (error) throw error;
          return data;
        }
      : skipToken,
  });
}

export type SchedulingRequests = Exclude<
  Awaited<ReturnType<typeof useSchedulingRequests>>["data"],
  null | undefined
>;

export type SchedulingRequestStats = {
  new_today: number;
  new_pending: number;
  new_resolved_today: number;
};

// Live counters for the Schedule Management header: new student requests
// that came in today, how many of those are still pending, and how many
// were resolved (scheduled) today. Computed in Postgres (same de-dup rule
// as the "New Schedules" queue) so it can't drift from what admins see
// in the list.
export function useSchedulingRequestStats() {
  return useQuery({
    queryKey: ["scheduling-request-stats"],
    queryFn: async () => {
      // Cast: `supabase.rpc` typings come from generated database.types.ts,
      // which is regenerated after a migration is applied to the DB. This
      // RPC ships in the same PR as its migration, so the generated types
      // won't know about it until the next type-gen pass post-deploy.
      const { data, error } = await (
        supabase.rpc as unknown as (
          fn: "scheduling_request_stats",
        ) => Promise<{ data: unknown; error: { message: string } | null }>
      )("scheduling_request_stats");
      if (error) throw error;
      return data as unknown as SchedulingRequestStats;
    },
    staleTime: 30 * 1000,
    refetchInterval: 30 * 1000,
  });
}

// Asia/Kolkata has no DST, so a fixed +5:30 offset is enough to find "today"
// without pulling in a timezone library — matches the p_tz default used by
// scheduling_request_stats() in Postgres.
function startOfTodayIST(): string {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(Date.now() + IST_OFFSET_MS);
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth();
  const d = istNow.getUTCDate();
  return new Date(Date.UTC(y, m, d) - IST_OFFSET_MS).toISOString();
}

// One row shape for every stat-card drill-down, so the list UI and the Excel
// export can serve all three cards from the same code.
export type SchedulingRequestDrilldownRow = {
  id: string;
  learner_id: string;
  status: string | null;
  created_at: string | null;
  updated_at: string | null;
  Learner: {
    name: string | null;
    phone: string | null;
    email: string | null;
  } | null;
};

const DRILLDOWN_COLUMNS =
  "id, learner_id, status, created_at, updated_at, Learner(name, phone, email)";

// The pending list is filtered with the SAME fulfilment rule as the queue
// (per enrollment and requested lessons), so it also needs those two fields.
type PendingDrilldownRow = SchedulingRequestDrilldownRow & {
  enrollment_id: string | null;
  lesson_ids: string[] | null;
};

// Drill-down list behind the "Resolved today" stat card: the actual new
// requests that were completed (scheduled) today, newest first.
export function useResolvedTodayRequests(enabled: boolean) {
  return useQuery({
    queryKey: ["scheduling-requests-resolved-today"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("reschedule_requests")
        .select(DRILLDOWN_COLUMNS)
        .eq("type", "new")
        .eq("status", "completed")
        .gte("updated_at", startOfTodayIST())
        .order("updated_at", { ascending: false });

      if (error) throw error;
      return (data ?? []) as unknown as SchedulingRequestDrilldownRow[];
    },
    enabled,
    staleTime: 30 * 1000,
  });
}

// Drill-down list behind the "New requests today" card: every new-student
// request that came in today, whatever its status, newest first. Matches the
// `new_today` counter in scheduling_request_stats().
export function useNewRequestsToday(enabled: boolean) {
  return useQuery({
    queryKey: ["scheduling-requests-new-today"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("reschedule_requests")
        .select(DRILLDOWN_COLUMNS)
        .eq("type", "new")
        .gte("created_at", startOfTodayIST())
        .order("created_at", { ascending: false })
        .order("id", { ascending: false });

      if (error) throw error;
      return (data ?? []) as unknown as SchedulingRequestDrilldownRow[];
    },
    enabled,
    staleTime: 30 * 1000,
  });
}

// Drill-down list behind the "New requests pending" card. Applies the same
// de-dup rule as the queue (and the Postgres counter): a learner who already
// has an active schedule is not "new" any more, even if a stale row still
// says pending. Oldest first, so the longest-waiting request is on top.
export function usePendingNewRequests(enabled: boolean) {
  return useQuery({
    queryKey: ["scheduling-requests-new-pending"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("reschedule_requests")
        .select(`${DRILLDOWN_COLUMNS}, enrollment_id, lesson_ids`)
        .eq("type", "new")
        .eq("status", "pending")
        .order("created_at", { ascending: true })
        .order("id", { ascending: true });

      if (error) throw error;
      const requests = (data ?? []) as unknown as PendingDrilldownRow[];
      if (requests.length === 0) return requests;

      // Look the schedules up in small batches, exactly like the paginated
      // queue does. One `.in()` with every pending learner id made this
      // drill-down disagree with the header counter (it listed 77 learners
      // while `new_pending` said 32): the lookup came back empty/errored in
      // the browser while the same query in small batches works.
      const learnerIds = [
        ...new Set(requests.map((r) => r.learner_id).filter(Boolean)),
      ];
      const SCHEDULE_BATCH_SIZE = 25;
      const schedules: {
        learner_id: string | null;
        enrollment_id: string | null;
        lesson_id: string | null;
        created_at: string | null;
        status: string | null;
        isTentative: boolean | null;
      }[] = [];
      for (let i = 0; i < learnerIds.length; i += SCHEDULE_BATCH_SIZE) {
        const { data, error: scheduleError } = await supabase
          .from("Schedule")
          .select(
            "learner_id, enrollment_id, lesson_id, created_at, status, isTentative",
          )
          .in("learner_id", learnerIds.slice(i, i + SCHEDULE_BATCH_SIZE));
        // A partial check must not be presented as a filtered list — that is
        // what produced the inflated count. Fail loudly so the dialog can
        // ask the admin to retry instead of exporting rows we never verified.
        if (scheduleError) throw scheduleError;
        schedules.push(...(data ?? []));
      }

      // The shared helper keys off `type`/`enrollment_id`/`lesson_ids`; every
      // row here is a "new" request by construction. Passing the real
      // enrollment and lessons keeps this list on the same rule as the queue
      // (a request without them stays visible for review, as in the queue).
      const unfulfilled = filterUnfulfilledSchedulingRequests(
        requests.map((r) => ({ ...r, type: "new" as const })),
        schedules,
      );
      return unfulfilled;
    },
    enabled,
    staleTime: 30 * 1000,
  });
}

type Preference = Database["public"]["Tables"]["schedule_preferences"]["Row"];

export function usePreferences(
  learnerId: string,
  enrollmentId?: string | null,
) {
  return useQuery({
    queryKey: ["preferences", learnerId, enrollmentId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("schedule_preferences")
        .select("*")
        .eq("learner_id", learnerId);

      if (error) throw error;
      if (!data?.length) {
        let query = supabase
          .from("enrollment")
          .select("progress")
          .eq("learner_id", learnerId)
          .eq("payment_plan", "staged")
          .in("status", ["active", "pending"]);
        if (enrollmentId) query = query.eq("id", enrollmentId);
        const { data: course, error: courseError } = await query
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (courseError) throw courseError;
        const progress = course?.progress as {
          learner_preferences?: unknown;
        } | null;
        return coursePreferenceSlots(
          progress?.learner_preferences,
        ) as Preference[];
      }
      return data as Preference[];
    },
  });
}
