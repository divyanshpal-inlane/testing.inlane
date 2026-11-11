import {
  QueryClient,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { filterUnfulfilledSchedulingRequests } from "@/lib/scheduling-requests";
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

      return filterUnfulfilledSchedulingRequests(
        learners,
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

      const filteredLearners = filterUnfulfilledSchedulingRequests(
        learners,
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

export type ResolvedTodayRequest = {
  id: string;
  learner_id: string;
  updated_at: string;
  Learner: { name: string | null; phone: string | null } | null;
};

// Drill-down list behind the "Resolved today" stat card: the actual new
// requests that were completed (scheduled) today, newest first.
export function useResolvedTodayRequests(enabled: boolean) {
  return useQuery({
    queryKey: ["scheduling-requests-resolved-today"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("reschedule_requests")
        .select("id, learner_id, updated_at, Learner(name, phone)")
        .eq("type", "new")
        .eq("status", "completed")
        .gte("updated_at", startOfTodayIST())
        .order("updated_at", { ascending: false });

      if (error) throw error;
      return (data ?? []) as unknown as ResolvedTodayRequest[];
    },
    enabled,
    staleTime: 30 * 1000,
  });
}

type Preference = Database["public"]["Tables"]["schedule_preferences"]["Row"];

export function usePreferences(learnerId: string) {
  return useQuery({
    queryKey: ["preferences", learnerId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("schedule_preferences")
        .select("*")
        .eq("learner_id", learnerId);

      if (error) throw error;
      return data as Preference[];
    },
  });
}
