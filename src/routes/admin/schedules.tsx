import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  Download,
  Inbox,
  Loader2,
  MoreHorizontal,
  RefreshCcw,
  Search,
  Users,
  X,
} from "lucide-react";
import {
  ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";

import InstructorAnalytics from "@/components/admin/InstructorAnalytics";
import {
  LearnerInfo,
  LearnerInfoCard,
  LearnerInfoDialog,
} from "@/components/admin/LearnerInfoCard";
import LessonRouteMap from "@/components/admin/LessonRouteMap";
import CreateSchedule from "@/components/lesson/CreateSchedule";
import CreateScheduleWithInstructor from "@/components/lesson/CreateSchedule";
import { ScheduleChangeReason } from "@/components/scheduling/ScheduleChangeReason";
import { TrainerReallocationSidebar } from "@/components/scheduling/TrainerReallocationTab";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/use-toast";
import { COURSES_DATA, demoLessonOffsetFor } from "@/constants/courses";
import { blocksInstructorSlot } from "@/constants/scheduleStatus";
import { uniqueAdminLearners } from "@/lib/admin-learner-list";
import { fetchAdminSchedules } from "@/lib/admin-schedules";
import { sendMultiEventCalendarInvite } from "@/lib/calendarUtils";
import {
  applyScheduleChanges,
  type ChangeReason,
  type CommittedSchedule,
  recordManualCompletion,
  scheduleIdentity,
  schedulingQueryKeys,
} from "@/lib/scheduling/operations";
import { slotHasPassed } from "@/lib/scheduling/slot-time";
import { uniqueRescheduleQueueRequests } from "@/lib/scheduling-requests";
import { supabase } from "@/lib/supabaseClient";
import { generateRandomOTP } from "@/lib/utils";
import { useMutationCompleteRescheduleRequest } from "@/queries/learner";
import {
  SchedulingRequests,
  useEnrollmentTypesByLearner,
  useInfiniteSchedulingRequests,
  useNewRequestsToday,
  usePendingNewRequests,
  useResolvedTodayRequests,
  useSchedulingRequests,
  useSchedulingRequestStats,
} from "@/queries/preferences";
import type { Json } from "@/types/database.types";
import {
  DAYS_OF_WEEK,
  TIME_SLOT_LABELS,
  TIME_SLOTS,
  TimeSlot,
} from "@/types/schedule";
import {
  checkScheduleConflict,
  formatConflictMessage,
} from "@/utils/scheduleConflict";
import { exportSchedulingRequestsWorkbook } from "@/utils/schedulingRequestsWorkbook";

export type Schedule = {
  date: Date;
  hour: number;
  instructorId: string;
  lessonId: string;
  originalScheduleId?: number;
  lessonNumber: number;
  start_time: string;
  end_time: string;
  otp: string;
  otp_end?: string;
  calendar_uid?: string;
  calendar_sequence?: number;
  duration?: number; // 1 or 2 hours (defaults to 1)
};

type RequestType = "new" | "reschedule" | "lesson10";

// Extend the SchedulingRequests type to include lesson10
declare module "@/queries/preferences" {
  interface SchedulingRequests {
    type: RequestType;
  }
}

const PREDEFINED_COURSES = [
  {
    id: "e129f667-0510-4f07-9847-edb58356dc74",
    name: "Beginner Course",
    duration: 10,
  },
  { id: "f60e5fdb-787a-4b40-844d-4e66416a6c8f", name: "Flyover", duration: 2 },
  { id: "0ce6680f-6e12-49d7-8cf9-4388e81d2e27", name: "Parking", duration: 2 },
  { id: "cc5fb06a-419f-4766-a79b-221c81bf9826", name: "Slopes", duration: 2 },
  { id: "7ff8818e-5b52-4030-bc2d-f54071e8ed7f", name: "Traffic", duration: 4 },
  {
    id: "05a5f57f-c3e2-48ac-b29f-4299e30442eb",
    name: "Parking + Flyover",
    duration: 4,
  },
  {
    id: "abddddb8-3f54-41ea-a64b-5ba55988b12a",
    name: "Slopes + Parking",
    duration: 4,
  },
  {
    id: "ddbbfbbf-2222-4742-947b-ccd4e25e7936",
    name: "Traffic + Parking",
    duration: 6,
  },
  {
    id: "14552c29-e7e5-4e76-a350-1ae7d8ffc7f3",
    name: "Traffic + Flyover",
    duration: 6,
  },
  {
    id: "b991363c-6791-411e-9cb8-6723e40d0a0a",
    name: "Traffic + Parking + Flyover",
    duration: 8,
  },
];

// Reusable hook for infinite scroll using IntersectionObserver
// Uses callback ref pattern to properly detect when sentinel element changes (e.g., on tab switch)
function useInfiniteScrollSentinel(
  hasNextPage: boolean | undefined,
  isFetchingNextPage: boolean,
  fetchNextPage: () => void,
) {
  // Use state to track the sentinel element - this triggers re-render when element changes
  const [sentinelEl, setSentinelEl] = useState<HTMLDivElement | null>(null);

  // Callback ref that updates state when the DOM element is attached/detached
  const sentinelRef = useCallback((node: HTMLDivElement | null) => {
    setSentinelEl(node);
  }, []);

  useEffect(() => {
    if (!sentinelEl || !hasNextPage || isFetchingNextPage) return;

    const observer = new IntersectionObserver(
      (entries) => {
        // When sentinel becomes visible, fetch next page
        if (entries[0].isIntersecting) {
          fetchNextPage();
        }
      },
      {
        threshold: 0.1,
        rootMargin: "100px", // Start loading slightly before scrolling to bottom
      },
    );

    observer.observe(sentinelEl);

    return () => {
      observer.disconnect();
    };
  }, [sentinelEl, hasNextPage, isFetchingNextPage, fetchNextPage]);

  return sentinelRef;
}

// Small header metric card for the live new-student-request counters.
// Optionally clickable to drill into the underlying list (used by "Resolved
// today").
function RequestStatCard({
  icon,
  label,
  value,
  loading,
  tone,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  value: number | undefined;
  loading: boolean;
  tone: string;
  onClick?: () => void;
}) {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={`flex items-center gap-3 rounded-lg border bg-white p-3 text-left ${
        onClick ? "cursor-pointer transition hover:shadow-md" : ""
      }`}
    >
      <div className="rounded-full bg-muted p-2 text-muted-foreground">
        {icon}
      </div>
      <div>
        <div className="text-xs text-muted-foreground">{label}</div>
        {loading ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : (
          <div className={`text-xl font-bold ${tone}`}>{value ?? "—"}</div>
        )}
      </div>
    </Tag>
  );
}

export default function AdminSchedules() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  // Use infinite query for scheduling requests
  const {
    data: requestsData,
    isLoading,
    isRefetching,
    error: requestsError,
    refetch: refetchRequests,
    fetchNextPage: fetchNextRequestsPage,
    hasNextPage: hasNextRequestsPage,
    isFetchingNextPage: isFetchingNextRequestsPage,
  } = useInfiniteSchedulingRequests();

  // Live header counters: new student requests today, still pending, and
  // resolved today. Independent of the paginated queue above so they stay
  // accurate even before later pages have loaded.
  const { data: requestStats, isLoading: requestStatsLoading } =
    useSchedulingRequestStats();

  // Stat-card drill-down dialog: one dialog serves all three cards, and each
  // list is fetched lazily — only once the admin actually clicks that card.
  const [statDialog, setStatDialog] = useState<
    "newToday" | "pending" | "resolvedToday" | null
  >(null);

  const newTodayQuery = useNewRequestsToday(statDialog === "newToday");
  const pendingNewQuery = usePendingNewRequests(statDialog === "pending");
  const resolvedTodayQuery = useResolvedTodayRequests(
    statDialog === "resolvedToday",
  );
  const newTodayRequests = newTodayQuery.data;
  const pendingNewRequests = pendingNewQuery.data;
  const resolvedTodayRequests = resolvedTodayQuery.data;
  const newTodayLoading = newTodayQuery.isLoading;
  const pendingNewLoading = pendingNewQuery.isLoading;
  const resolvedTodayLoading = resolvedTodayQuery.isLoading;

  // Log any query errors
  useEffect(() => {
    if (requestsError) {
      console.error("[Infinite Scroll] Requests error:", requestsError);
    }
  }, [requestsError]);

  // Auto-fetch all scheduling request pages on mount (they're usually small - <100 total)
  // This ensures we show accurate counts in tab headers
  useEffect(() => {
    if (
      hasNextRequestsPage &&
      !isFetchingNextRequestsPage &&
      !isLoading &&
      !isRefetching
    ) {
      fetchNextRequestsPage();
    }
  }, [
    hasNextRequestsPage,
    isFetchingNextRequestsPage,
    fetchNextRequestsPage,
    isLoading,
    isRefetching,
  ]);

  // Flatten all pages into a single array
  // Each page is now { data: [], hasMoreInDb: boolean }, so extract the data arrays
  const requests = useMemo(() => {
    if (!requestsData?.pages) return [];
    return requestsData.pages.flatMap((page) => {
      // Handle both old format (array) and new format ({ data: array, hasMoreInDb: boolean })
      if (Array.isArray(page)) return page;
      if (page && Array.isArray(page.data)) return page.data;
      return [];
    });
  }, [requestsData]);
  const [selectedSchedule, setSelectedSchedule] = useState<any>(null);
  const [isInstructorChangeModalOpen, setIsInstructorChangeModalOpen] =
    useState(false);

  const [selectedRequest, setSelectedRequest] = useState<
    SchedulingRequests[number] | null
  >(null);
  const [affectedDetailTarget, setAffectedDetailTarget] =
    useState<HTMLDivElement | null>(null);
  const [affectedDetailOpen, setAffectedDetailOpen] = useState(false);
  const [affectedDetailResetKey, setAffectedDetailResetKey] = useState(0);
  const { toast } = useToast();

  const [exportingStatDialog, setExportingStatDialog] = useState<
    "newToday" | "pending" | "resolvedToday" | null
  >(null);

  // What each stat card opens: its title, the rows behind it, and which
  // workbook layout to export them with.
  const statDialogs = {
    newToday: {
      title: "New requests today",
      description: "New student requests that came in today.",
      emptyText: "No new requests today yet.",
      rows: newTodayRequests ?? [],
      loading: newTodayLoading,
      error: newTodayQuery.error as Error | null,
      retry: () => void newTodayQuery.refetch(),
      timeColumn: "created_at" as const,
      showStatus: true,
      statCount: requestStats?.new_today,
    },
    pending: {
      title: "New requests pending",
      description:
        "New student requests still waiting to be scheduled, longest waiting first.",
      emptyText: "No new requests are pending.",
      rows: pendingNewRequests ?? [],
      loading: pendingNewLoading,
      error: pendingNewQuery.error as Error | null,
      retry: () => void pendingNewQuery.refetch(),
      timeColumn: "created_at" as const,
      showStatus: false,
      statCount: requestStats?.new_pending,
    },
    resolvedToday: {
      title: "Resolved today",
      description: "New requests that were scheduled (resolved) today.",
      emptyText: "No requests resolved yet today.",
      rows: resolvedTodayRequests ?? [],
      loading: resolvedTodayLoading,
      error: resolvedTodayQuery.error as Error | null,
      retry: () => void resolvedTodayQuery.refetch(),
      timeColumn: "updated_at" as const,
      showStatus: false,
      statCount: requestStats?.new_resolved_today,
    },
  };

  const activeStatDialog = statDialog ? statDialogs[statDialog] : null;
  const exportingActiveDialog =
    statDialog !== null && exportingStatDialog === statDialog;

  const handleExportStatDialog = async () => {
    if (!statDialog) return;
    const { rows } = statDialogs[statDialog];
    if (rows.length === 0 || exportingStatDialog) return;
    const kind = statDialog;
    setExportingStatDialog(kind);
    try {
      await exportSchedulingRequestsWorkbook(rows, kind);
      toast({
        title: "Exported requests",
        description: `${rows.length} row(s) written to Excel.`,
      });
    } catch (error) {
      console.error(`Failed to export ${kind} requests:`, error);
      toast({
        title: "Export failed",
        description: "Could not create the Excel file. Please try again.",
        variant: "destructive",
      });
    } finally {
      setExportingStatDialog(null);
    }
  };

  const [dialogOpen, setDialogOpen] = useState(false);
  const [selectedLearnerForDialog, setSelectedLearnerForDialog] =
    useState<LearnerInfo | null>(null);

  const [selectedSlot, setSelectedSlot] = useState<string | null>(null);

  const [newRequestFilter, setNewRequestFilter] = useState<
    "all" | "course" | "demo" | "topup"
  >("all");

  const completeRescheduleRequestMutation =
    useMutationCompleteRescheduleRequest();
  const [isSelectingReschedules, setIsSelectingReschedules] = useState(false);
  const [selectedRescheduleRequestIds, setSelectedRescheduleRequestIds] =
    useState<Set<string>>(new Set());
  const completingReschedulesRef = useRef(false);

  const createScheduleMutation = useMutation({
    mutationFn: async ({
      requestId,
      schedules,
      courseId,
      requestType,
      reason,
    }: {
      requestId: string;
      schedules: Schedule[];
      courseId: string | null;
      requestType: SchedulingRequests[number]["type"];
      reason?: ChangeReason;
    }) => {
      if (!schedules.length) throw new Error("At least one class is required");
      if (requestType !== "new" && !reason?.reasonCode)
        throw new Error("Select a change reason");
      const { data, error } = await supabase.rpc(
        "ops_fulfill_schedule_request",
        {
          p_request_id: requestId,
          p_course_id: courseId,
          // The RPC checks the locked request's type too; a new booking has
          // no change-reason dependency, even if stale form state has a reason.
          ...(requestType === "new"
            ? {}
            : {
                p_reason_code: reason?.reasonCode,
                p_responsible_party: reason?.responsibleParty,
                p_note: reason?.note,
              }),
          p_slots: schedules.map((s) => ({
            lesson_id: s.lessonId,
            original_schedule_id: s.originalScheduleId ?? null,
            instructor_id: s.instructorId,
            date: format(s.date, "yyyy-MM-dd"),
            start_time: s.start_time,
            end_time: s.end_time,
            otp: s.otp,
            otp_end: s.otp_end,
            calendar_uid: s.calendar_uid ?? "",
            calendar_sequence: s.calendar_sequence ?? 0,
          })) as Json,
        },
      );
      if (error) throw error;
      return data as unknown as CommittedSchedule[];
    },
    onSuccess: () => {
      // Invalidate every place a freshly-created schedule could surface, so
      // the just-scheduled learner appears immediately in Active Learners
      // and the New Schedule list refreshes. The bare refetchActiveLearners
      // call in handleScheduleCreate is kept as a belt-and-suspenders.
      // Keep main's new request counters fresh after the audited RPC commits.
      void Promise.all(
        [...schedulingQueryKeys, "scheduling-request-stats"].map((key) =>
          queryClient.invalidateQueries({ queryKey: [key] }),
        ),
      );
    },
  });

  const handleActiveLearnerSelect = (learner: any) => {
    console.log("Selected active Learner:", learner);
    if (selectedRequest?.id === learner.id) {
      handleOpenLearnerInfo({
        id: learner.id || "",
        name: learner.name || "",
        phone: learner.phone || "",
        email: learner.email || "",
        area: learner.area || "",
        pick_up_location: learner.pick_up_location,
        pincode: learner.pincode,
        signed_up: learner.signed_up,
        created_at: learner.created_at,
        address_lat: learner.address_lat,
        address_lng: learner.address_lng,
        preferred_start_date: learner.preferred_start_date,
        preferred_completion_days: learner.preferred_completion_days,
        prefers_two_hour_classes: learner.prefers_two_hour_classes,
        preferred_two_hour_days: learner.two_hour_days,
        DL_test_date: learner.DL_test_date,
      });
    } else {
      // Otherwise, just select the learner
      setSelectedRequest(learner);
      // reset instructor selection
      setSelectedInstructorId("");
    }
  };

  const handleRequestSelect = (request: SchedulingRequests[number]) => {
    setAffectedDetailOpen(false);
    setAffectedDetailResetKey((key) => key + 1);
    // If this request is already selected, open the dialog
    if (selectedRequest?.id === request.id) {
      handleOpenLearnerInfo({
        id: request.Learner?.id || "",
        name: request.Learner?.name || "",
        phone: request.Learner?.phone || "",
        email: request.Learner?.email || "",
        area: request.Learner?.area || "",
        pick_up_location: request.Learner?.pick_up_location,
        pincode: request.Learner?.pincode,
        signed_up: request.Learner?.signed_up,
        created_at: request.Learner?.created_at,
        address_lat: request.Learner?.address_lat,
        address_lng: request.Learner?.address_lng,
        preferred_start_date: request.Learner?.preferred_start_date,
        preferred_completion_days: request.Learner?.preferred_completion_days,
        prefers_two_hour_classes: request.Learner?.prefers_two_hour_classes,
        preferred_two_hour_days: request.Learner?.two_hour_days,
        DL_test_date: request.Learner?.DL_test_date,
      });
    } else {
      // Otherwise, just select the request
      setSelectedRequest(request);
    }
  };
  const handleOpenLearnerInfo = (learner: LearnerInfo) => {
    setSelectedLearnerForDialog(learner);
    setDialogOpen(true);
  };

  const handleScheduleCreate = async (
    schedules: Schedule[],
    courseId: string | null,
    reason?: ChangeReason,
  ) => {
    if (!selectedRequest) return;

    // For lesson10 requests, only allow one lesson and ensure it's lesson 10
    if ((selectedRequest.type as string) === "lesson10") {
      if (schedules.length > 1) {
        toast({
          title: "Error",
          description:
            "Only one lesson can be scheduled for 10th lesson requests",
          variant: "destructive",
        });
        return;
      }

      if (schedules[0]?.lessonNumber !== 10) {
        toast({
          title: "Error",
          description: "You can only schedule lesson 10 for this request",
          variant: "destructive",
        });
        return;
      }
    }

    // Capture the request before the mutation invalidates the live queues.
    const currentRequest = selectedRequest;

    try {
      const committed = await createScheduleMutation.mutateAsync({
        requestId: currentRequest.id,
        schedules,
        courseId,
        requestType: currentRequest.type,
        reason,
      });

      // The RPC commits both the classes and request completion atomically.
      // Clear only on success, never on a background queue refresh.
      setSelectedRequest(null);

      // Refetch the Active Learners list — its 30s staleTime would otherwise
      // hide the just-scheduled learner until the cache expired.
      refetchActiveLearners();

      toast({
        title: "Schedule created",
        description: "The schedule has been created successfully.",
      });
      console.log(
        "Schedule mutation succeeded, completing reschedule request:",
        currentRequest?.id,
      );

      if (currentRequest) {
        // Notifications are best-effort, after the request/class transaction.
        const notificationBody =
          currentRequest.type === "new"
            ? {
                message_type: "SCHEDULE_PREPARED",
                learner_id: currentRequest.learner_id,
                start_date: format(new Date(schedules[0].date), "dd/MM/yyyy"),
                start_time: schedules[0].start_time,
              }
            : currentRequest.type === "reschedule"
              ? {
                  message_type: "WEBAPP_RESCHEDULE_DONE_CHECK_NEW_SCHEDULE",
                  learner_id: currentRequest.learner_id,
                }
              : currentRequest.type === "lesson10"
                ? {
                    message_type: "WEBAPP_LESSON_10_SCHEDULED",
                    learner_id: currentRequest.learner_id,
                  }
                : null;

        // Request and class changes already committed atomically. Messaging is
        // post-commit/best-effort and cannot convert a failed write into success.
        if (notificationBody) {
          try {
            const sent = await supabase.functions.invoke("send-message", {
              body: notificationBody,
            });
            if (sent.error)
              console.error(
                "Post-commit schedule notification failed",
                sent.error,
              );
          } catch (notificationError) {
            // The class/request transaction already succeeded. Provider failure
            // must not suppress its calendar step or invite a duplicate retry.
            console.error(
              "Post-commit schedule notification failed",
              notificationError,
            );
          }
        }
      }
      return committed;
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
      throw error;
    }
  };

  const handleMarkRescheduleCompleted = async () => {
    if (
      !isSelectingReschedules ||
      selectedRescheduleRequests.length === 0 ||
      completingReschedulesRef.current ||
      completeRescheduleRequestMutation.isPending ||
      createScheduleMutation.isPending
    ) {
      return;
    }

    completingReschedulesRef.current = true;
    const requestIds = selectedRescheduleRequests.map((request) => request.id);

    try {
      const updatedRequests =
        await completeRescheduleRequestMutation.mutateAsync({ requestIds });
      // Only clear rows the backend confirms; RLS may allow a partial update.
      const completedIds = new Set(
        (updatedRequests ?? [])
          .filter(
            (updated) =>
              requestIds.includes(updated.id) && updated.status === "completed",
          )
          .map((updated) => updated.id),
      );
      if (completedIds.size === 0) {
        throw new Error(
          "No requests were completed. Please refresh and try again.",
        );
      }

      // This queue only shows pending requests, including its tab count.
      queryClient.setQueryData<typeof requestsData>(
        ["scheduling-requests-infinite"],
        (previous) =>
          previous && {
            ...previous,
            pages: previous.pages.map((page) => ({
              ...page,
              data: page.data.filter((item) => !completedIds.has(item.id)),
            })),
          },
      );
      setSelectedRescheduleRequestIds(
        (current) =>
          new Set([...current].filter((id) => !completedIds.has(id))),
      );
      setSelectedRequest((current) =>
        current && completedIds.has(current.id) ? null : current,
      );
      const partiallyCompleted = completedIds.size < requestIds.length;
      toast({
        title: partiallyCompleted
          ? "Some requests could not be completed"
          : "Requests completed",
        description: partiallyCompleted
          ? `${completedIds.size} of ${requestIds.length} requests completed. The remaining requests are still selected. Please try again.`
          : `${completedIds.size} reschedule request${completedIds.size === 1 ? "" : "s"} marked as completed.`,
        variant: partiallyCompleted ? "destructive" : "default",
      });
    } catch (error) {
      toast({
        title: "Unable to complete requests",
        description:
          error instanceof Error
            ? error.message
            : "Please try again. The reschedule requests could not be completed.",
        variant: "destructive",
      });
    } finally {
      completingReschedulesRef.current = false;
    }
  };

  // Learners whose slot is already formed (some real class booked, even if
  // not everything the request originally asked for) do not belong in
  // Learners Needing Schedule at all -- that queue is specifically for
  // learners nobody has started scheduling yet. hasAnyRealSchedule is tagged
  // server-side by withScheduleProgress (see src/lib/scheduling-requests.ts)
  // from the same Schedule rows already fetched to compute this queue -- no
  // extra query. (Nothing in the database is touched or removed here; this
  // only changes what this one list displays.)
  const newRequestsRaw = useMemo(
    () => requests?.filter((r) => (r.type as string) === "new"),
    [requests],
  );
  const newRequests = useMemo(
    () => newRequestsRaw?.filter((r) => !r.hasAnyRealSchedule),
    [newRequestsRaw],
  );
  const newRequestLearnerIds = useMemo(
    () =>
      Array.from(
        new Set(
          (newRequests || [])
            .map((r) => r.learner_id)
            .filter((id): id is string => !!id),
        ),
      ),
    [newRequests],
  );
  const { data: enrollmentTypeMap } =
    useEnrollmentTypesByLearner(newRequestLearnerIds);
  const getEnrollmentType = (learnerId: string | null | undefined) =>
    (learnerId && enrollmentTypeMap?.get(learnerId)?.type) || null;
  const getEnrollmentHours = (learnerId: string | null | undefined) =>
    (learnerId && enrollmentTypeMap?.get(learnerId)?.hours) || null;
  const newCourseRequests = useMemo(
    () =>
      newRequests?.filter((r) => {
        const t = getEnrollmentType(r.learner_id);
        return t !== "demo" && t !== "topup";
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [newRequests, enrollmentTypeMap],
  );
  const newDemoRequests = useMemo(
    () =>
      newRequests?.filter((r) => getEnrollmentType(r.learner_id) === "demo"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [newRequests, enrollmentTypeMap],
  );
  const newTopupRequests = useMemo(
    () =>
      newRequests?.filter((r) => getEnrollmentType(r.learner_id) === "topup"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [newRequests, enrollmentTypeMap],
  );
  const filteredNewRequests = useMemo(() => {
    if (!newRequests) return newRequests;
    if (newRequestFilter === "course") return newCourseRequests;
    if (newRequestFilter === "demo") return newDemoRequests;
    if (newRequestFilter === "topup") return newTopupRequests;
    return newRequests;
  }, [
    newRequestFilter,
    newRequests,
    newCourseRequests,
    newDemoRequests,
    newTopupRequests,
  ]);
  const rescheduleRequests = useMemo(
    () =>
      uniqueRescheduleQueueRequests(
        requests.filter((r) => (r.type as string) === "reschedule"),
      ),
    [requests],
  );

  const eligibleRescheduleRequests = useMemo(
    () => rescheduleRequests.filter((request) => request.status === "pending"),
    [rescheduleRequests],
  );
  const selectedRescheduleRequests = eligibleRescheduleRequests.filter(
    (request) => selectedRescheduleRequestIds.has(request.id),
  );
  const allReschedulesSelected =
    eligibleRescheduleRequests.length > 0 &&
    selectedRescheduleRequests.length === eligibleRescheduleRequests.length;
  const rescheduleSelectionDisabled =
    completeRescheduleRequestMutation.isPending ||
    createScheduleMutation.isPending;

  // A request completed elsewhere must no longer be selected for bulk actions.
  useEffect(() => {
    const eligibleIds = new Set(
      eligibleRescheduleRequests.map((request) => request.id),
    );
    setSelectedRescheduleRequestIds((current) => {
      const next = new Set([...current].filter((id) => eligibleIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [eligibleRescheduleRequests]);

  const tenthLessonRequests = useMemo(
    () => requests?.filter((r) => (r.type as string) === "lesson10"),
    [requests],
  );

  const [instructorData, setInstructorData] = useState<any[]>([]);

  // Fetch learners with active enrollment and their schedules
  // Fetch instructors separately (they rarely change)
  const { data: fetchedInstructorData } = useQuery({
    queryKey: ["all-instructors"],
    queryFn: async () => {
      const { data, error } = await supabase.from("Instructor").select("*");
      if (error) throw error;
      return data;
    },
    staleTime: 5 * 60 * 1000, // 5 minutes
  });

  useEffect(() => {
    if (fetchedInstructorData) {
      setInstructorData(fetchedInstructorData);
    }
  }, [fetchedInstructorData]);

  // State declarations - MUST be before activeLearners query
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedInstructorId, setSelectedInstructorId] = useState<
    string | null
  >(null);
  const [selectedLearnerId, setSelectedLearnerId] = useState<string | null>(
    null,
  );
  const [selectedFilterInstructorId, setSelectedFilterInstructorId] =
    useState<string>("");

  // Active tab state
  const [activeTab, setActiveTab] = useState<"active" | "completed">("active");

  // Infinite query for active/completed learners
  const {
    data: learnersData,
    isLoading: isLoadingActiveLearners,
    error: learnersError,
    refetch: refetchActiveLearners,
    fetchNextPage: fetchNextLearnersPage,
    hasNextPage: hasNextLearnersPage,
    isFetchingNextPage: isFetchingNextLearnersPage,
  } = useInfiniteQuery({
    queryKey: [
      "activeLearners-infinite",
      searchTerm,
      selectedFilterInstructorId,
      activeTab,
    ],
    queryFn: async ({ pageParam = 0 }) => {
      const PAGE_SIZE = 20;
      const { data, error } = await supabase.rpc(
        "get_active_learners_paginated",
        {
          page_offset: pageParam * PAGE_SIZE,
          page_size: PAGE_SIZE,
          search_term: searchTerm || null,
          instructor_filter: selectedFilterInstructorId || null,
          tab_filter: activeTab,
        },
      );

      if (error) throw error;

      if (!Array.isArray(data)) {
        throw new Error(
          "Schedule Management returned an invalid learner list. Please retry.",
        );
      }
      const dataArray = data;

      // Map snake_case to camelCase for compatibility with existing UI
      const learners = dataArray.map((learner: any) => ({
        id: learner.id,
        name: learner.name,
        email: learner.email,
        phone: learner.phone,
        created_at: learner.created_at,
        area: learner.area,
        pick_up_location: learner.pick_up_location,
        address_lat: learner.address_lat,
        address_lng: learner.address_lng,
        preferred_start_date: learner.preferred_start_date,
        preferred_completion_days: learner.preferred_completion_days,
        prefers_two_hour_classes: learner.prefers_two_hour_classes,
        two_hour_days: learner.two_hour_days,
        DL_test_date: learner.DL_test_date ?? learner.dl_test_date,

        // Map computed fields
        isDemo: learner.is_demo,
        totalLessons: learner.total_lessons,
        completedLessons: learner.completed_count,
        isAllCompleted: learner.completed_count >= learner.total_lessons,
        hasTopupPending: learner.has_topup_pending,

        // New field for instructor filtering (RPC returns array instead of schedules)
        instructor_ids: learner.instructor_ids,
      }));

      // Get total count from first record (RPC includes this in each row)
      const totalCount =
        (dataArray[0] as { total_count?: number } | undefined)?.total_count ??
        0;
      const hasMore =
        learners.length === PAGE_SIZE &&
        (pageParam + 1) * PAGE_SIZE < totalCount;

      return {
        learners,
        totalCount,
        nextPage: hasMore ? pageParam + 1 : undefined,
      };
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextPage,
    staleTime: 30 * 1000, // 30 seconds - avoid unnecessary refetches
    retry: false, // Show a genuine RPC failure immediately, not a fake empty list.
  });

  //useEffect(() => {
  //console.log('Active Learners updated:', activeLearners);
  //}, [activeLearners]);

  // Log any learners query errors
  useEffect(() => {
    if (learnersError) {
      console.error("[Infinite Scroll] Learners error:", learnersError);
    }
  }, [learnersError]);

  // Deduplicate across pages, not just within each page. Keep raw page sizes
  // above for pagination so an overlapping page cannot prematurely end loading.
  const allLearners = useMemo(
    () => uniqueAdminLearners(learnersData?.pages),
    [learnersData],
  );

  const totalLearnersCount = learnersData?.pages?.[0]?.totalCount || 0;

  // Create sentinel refs for infinite scroll
  const requestsSentinelRef = useInfiniteScrollSentinel(
    hasNextRequestsPage,
    isFetchingNextRequestsPage,
    fetchNextRequestsPage,
  );
  const learnersSentinelRef = useInfiniteScrollSentinel(
    hasNextLearnersPage,
    isFetchingNextLearnersPage,
    fetchNextLearnersPage,
  );

  const handleTabChange = (value: string) => {
    // Reset selectedRequest when changing tabs
    setSelectedRequest(null);
    // Update active tab (infinite query will automatically reset)
    if (value === "active" || value === "completed") {
      setActiveTab(value);
    }
  };

  // This handles the "Clearing" logic
  const handleInstructorChange = (id: string) => {
    setSelectedInstructorId(id);
    setSelectedLearnerId(null); // Clear the right bar (Schedules)
    // The left bar (Learner List) will automatically filter based on this ID
  };

  // Use the flattened learners for both tabs
  const activeOnlyLearners = allLearners;
  const completedLearners = allLearners;

  // Export dialog state
  const [showExportDialog, setShowExportDialog] = useState(false);
  const [exportLearnerCount, setExportLearnerCount] = useState<string>("all");
  const [exportSchedulePeriod, setExportSchedulePeriod] =
    useState<string>("all");
  const [exportStatuses, setExportStatuses] = useState<string[]>([
    "booked",
    "ongoing",
    "completed",
    "cancelled",
    "missed",
  ]);

  const toggleExportStatus = (status: string) => {
    setExportStatuses((prev) =>
      prev.includes(status)
        ? prev.filter((s) => s !== status)
        : [...prev, status],
    );
  };

  const handleExportActiveLearnersCsv = async () => {
    // Fetch ALL learners with full schedule data for export
    // (The paginated view doesn't include schedules array)

    try {
      // Fetch all active enrollments
      const enrollmentData: Array<{
        learner_id: string;
        progress: any;
        Courses: {
          total_lessons: number | null;
          duration: number | null;
        } | null;
      }> = [];
      const ENROLLMENT_PAGE = 1000;
      for (let page = 0; ; page++) {
        const from = page * ENROLLMENT_PAGE;
        const to = from + ENROLLMENT_PAGE - 1;
        const { data, error } = await supabase
          .from("enrollment")
          .select("learner_id, progress, Courses(total_lessons, duration)")
          .eq("status", "active")
          .order("created_at", { ascending: false })
          .range(from, to);
        if (error) throw error;
        if (!data || data.length === 0) break;
        enrollmentData.push(...(data as any));
        if (data.length < ENROLLMENT_PAGE) break;
      }

      const learnerIds = [...new Set(enrollmentData.map((e) => e.learner_id))];

      // Batch fetch learners WITH schedules
      const BATCH_SIZE = 50;
      const batches: string[][] = [];
      for (let i = 0; i < learnerIds.length; i += BATCH_SIZE) {
        batches.push(learnerIds.slice(i, i + BATCH_SIZE));
      }

      const batchResults = await Promise.allSettled(
        batches.map(async (batch) => {
          const { data, error } = await supabase
            .from("Learner")
            .select(
              `
              id, name, area, phone, email,
              preferred_start_date, preferred_completion_days,
              prefers_two_hour_classes, two_hour_days,
              DL_test_date, pick_up_location, created_at,
              schedules:Schedule(
                id, date, start_time, end_time, instructor_id,
                lesson_id, course_id, status,
                Lesson(id, number),
                Instructor(name)
              )
            `,
            )
            .in("id", batch);

          if (error) throw error;
          return data ?? [];
        }),
      );

      const allLearnersWithSchedules = batchResults.flatMap((r) => {
        if (r.status === "fulfilled") return r.value;
        return [];
      });

      if (!allLearnersWithSchedules || allLearnersWithSchedules.length === 0) {
        toast({
          title: "No data to export",
          variant: "destructive",
        });
        return;
      }

      // 1. Apply instructor filter from the main UI
      let learnersToExport = allLearnersWithSchedules.filter((learner: any) => {
        if (!selectedFilterInstructorId) return true;
        return learner.schedules?.some(
          (s: any) => s.instructor_id === selectedFilterInstructorId,
        );
      });

      // 2. Apply learner count limit
      if (exportLearnerCount !== "all") {
        const count = parseInt(exportLearnerCount, 10);
        learnersToExport = learnersToExport.slice(0, count);
      }

      // 3. Determine schedule date cutoff
      let dateCutoff: Date | null = null;
      if (exportSchedulePeriod !== "all") {
        dateCutoff = new Date();
        dateCutoff.setDate(
          dateCutoff.getDate() - parseInt(exportSchedulePeriod, 10),
        );
      }

      // Build one row per schedule entry so each lesson is its own row
      const rows: string[][] = [];
      const headers = [
        "Learner Name",
        "Email",
        "Phone",
        "Area",
        "Pick-up Location",
        "Preferred Start Date",
        "Preferred Completion Days",
        "Prefers 2-Hour Classes",
        "2-Hour Days",
        "DL Test Date",
        "Created At",
        "Lesson Number",
        "Schedule Date",
        "Start Time",
        "End Time",
        "Schedule Status",
        "Instructor Name",
      ];
      rows.push(headers);

      const buildLearnerCells = (learner: (typeof learnersToExport)[0]) => [
        learner.name || "",
        learner.email || "",
        learner.phone || "",
        learner.area || "",
        learner.pick_up_location || "",
        learner.preferred_start_date || "",
        learner.preferred_completion_days?.toString() || "",
        learner.prefers_two_hour_classes ? "Yes" : "No",
        learner.two_hour_days || "",
        learner.DL_test_date || "",
        learner.created_at || "",
      ];

      for (const learner of learnersToExport) {
        // Filter schedules by status and date period
        const filteredSchedules = [...(learner.schedules || [])]
          .filter((s) => {
            if (
              exportStatuses.length > 0 &&
              !exportStatuses.includes(s.status || "")
            )
              return false;
            if (dateCutoff && s.date) {
              const scheduleDate = new Date(s.date);
              if (scheduleDate < dateCutoff) return false;
            }
            return true;
          })
          .sort((a, b) => (a.Lesson?.number ?? 0) - (b.Lesson?.number ?? 0));

        if (filteredSchedules.length === 0) {
          // Still include learner row with empty schedule columns
          rows.push([...buildLearnerCells(learner), "", "", "", "", "", ""]);
        } else {
          for (const schedule of filteredSchedules) {
            rows.push([
              ...buildLearnerCells(learner),
              schedule.Lesson?.number?.toString() || "",
              schedule.date || "",
              schedule.start_time || "",
              schedule.end_time || "",
              schedule.status || "",
              schedule.Instructor?.name || "",
            ]);
          }
        }
      }

      // Convert to CSV string with proper escaping
      const csvContent = rows
        .map((row) =>
          row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(","),
        )
        .join("\n");

      const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `active_learners_${format(new Date(), "yyyy-MM-dd")}.csv`;
      link.click();
      URL.revokeObjectURL(url);
      setShowExportDialog(false);
    } catch (error) {
      console.error("Export error:", error);
      toast({
        title: "Export failed",
        description: "An error occurred while exporting data.",
        variant: "destructive",
      });
    }
  };

  return (
    <div
      className="h-flex flex min-h-screen flex-col bg-white p-4"
      style={{
        backgroundImage: 'url("/assets/bg_pattern.svg")',
        backgroundRepeat: "repeat",
        backgroundSize: "cover",
      }}
    >
      <div className="border-b bg-white px-4 py-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => navigate("/admin")}
              className="h-10 w-10"
            >
              <ArrowLeft className="h-5 w-5" />
            </Button>
            <h1 className="text-2xl font-bold">Schedule Management</h1>
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={isRefetching}
            onClick={() => refetchRequests()}
          >
            <RefreshCcw
              className={`mr-2 h-4 w-4 ${isRefetching ? "animate-spin" : ""}`}
            />
            Refresh requests
          </Button>
        </div>
        {requestsError && (
          <p role="alert" className="mt-2 text-sm text-red-600">
            Scheduling requests could not be loaded. Please refresh to retry.
          </p>
        )}

        {/* Live new-student-request counters: today's intake, what's still
            pending, and what got resolved (scheduled) today. Refreshes every
            30s and whenever a request is created/completed anywhere. */}
        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
          <RequestStatCard
            icon={<Inbox className="h-4 w-4" />}
            label="New requests today"
            value={requestStats?.new_today}
            loading={requestStatsLoading}
            tone="text-foreground"
            onClick={() => setStatDialog("newToday")}
          />
          <RequestStatCard
            icon={<Clock className="h-4 w-4" />}
            label="New requests pending"
            value={requestStats?.new_pending}
            loading={requestStatsLoading}
            tone={
              requestStats?.new_pending ? "text-amber-700" : "text-foreground"
            }
            onClick={() => setStatDialog("pending")}
          />
          <RequestStatCard
            icon={<CheckCircle2 className="h-4 w-4" />}
            label="Resolved today"
            value={requestStats?.new_resolved_today}
            loading={requestStatsLoading}
            tone="text-emerald-700"
            onClick={() => setStatDialog("resolvedToday")}
          />
        </div>
      </div>

      <Dialog
        open={statDialog !== null}
        onOpenChange={(open) => setStatDialog(open ? statDialog : null)}
      >
        <DialogContent className="max-h-[90vh] w-[calc(100vw_-_32px)] max-w-[850px] gap-3 overflow-hidden">
          <DialogHeader className="pr-12 text-left">
            <DialogTitle>
              {activeStatDialog ? activeStatDialog.title : "Requests"} (
              {/* Once loaded, count what is actually listed (and exported)
                  so the title can never disagree with the sheet. */}
              {activeStatDialog?.loading
                ? (activeStatDialog.statCount ?? 0)
                : activeStatDialog
                  ? activeStatDialog.rows.length
                  : 0}
              )
            </DialogTitle>
            <DialogDescription>
              {activeStatDialog?.description}
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-start">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleExportStatDialog}
              disabled={
                !activeStatDialog ||
                activeStatDialog.loading ||
                exportingActiveDialog ||
                activeStatDialog.rows.length === 0
              }
            >
              {exportingActiveDialog ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Download className="mr-2 h-4 w-4" />
              )}
              Export Excel
            </Button>
          </div>
          <div className="lead-list-scroll max-h-[calc(100dvh_-_250px)] space-y-2 overflow-y-auto overscroll-contain pb-1 pr-2">
            {!activeStatDialog || activeStatDialog.loading ? (
              <div className="flex justify-center py-6">
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              </div>
            ) : activeStatDialog.error ? (
              <div className="flex flex-col items-center gap-2 py-6 text-center text-sm text-muted-foreground">
                <p>Could not load these requests. Please try again.</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={activeStatDialog.retry}
                >
                  Retry
                </Button>
              </div>
            ) : activeStatDialog.rows.length > 0 ? (
              activeStatDialog.rows.map((r) => {
                const when = r[activeStatDialog.timeColumn];
                return (
                  <div
                    key={r.id}
                    className="flex flex-col gap-1.5 rounded-lg border px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                  >
                    <div className="flex min-w-0 flex-col gap-0.5 sm:flex-1 sm:flex-row sm:items-center sm:gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="truncate font-medium">
                          {r.Learner?.name || "Unknown learner"}
                        </span>
                      </div>
                      <span className="whitespace-nowrap text-sm text-muted-foreground">
                        {r.Learner?.phone || "—"}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground sm:shrink-0 sm:justify-end">
                      {activeStatDialog.showStatus && (
                        <span className="whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                          {r.status || "—"}
                        </span>
                      )}
                      <span className="whitespace-nowrap sm:text-right">
                        {when ? format(new Date(when), "dd MMM, hh:mm a") : "—"}
                      </span>
                    </div>
                  </div>
                );
              })
            ) : (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {activeStatDialog.emptyText}
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <Tabs
        defaultValue="active"
        className="flex h-[calc(100%-73px)] flex-col"
        onValueChange={handleTabChange}
      >
        <div className="border-b px-4">
          <TabsList>
            <TabsTrigger value="new">
              New Schedules {newRequests?.length || 0}
            </TabsTrigger>
            <TabsTrigger value="reschedule">
              Reschedule Requests {rescheduleRequests?.length || 0}
            </TabsTrigger>
            <TabsTrigger value="lesson10">
              10th Lesson Requests {tenthLessonRequests?.length || 0}
            </TabsTrigger>
            <TabsTrigger value="active">
              Active Learners{" "}
              {activeTab === "active" && !learnersError
                ? totalLearnersCount
                : ""}
            </TabsTrigger>
            <TabsTrigger value="completed">
              Completed Learners{" "}
              {activeTab === "completed" && !learnersError
                ? totalLearnersCount
                : ""}
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="flex-1 overflow-hidden">
          <TabsContent value="new" className="h-full">
            <div className="grid h-full grid-cols-12 gap-2 p-4">
              {/* Learners List */}
              <Card className="col-span-2">
                <CardHeader className="p-3">
                  <CardTitle className="text-sm">
                    Learners Needing Schedule
                  </CardTitle>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {(
                      [
                        ["all", "all", newRequests?.length ?? 0],
                        ["course", "course", newCourseRequests?.length ?? 0],
                        ["demo", "demo", newDemoRequests?.length ?? 0],
                        ["topup", "topup", newTopupRequests?.length ?? 0],
                      ] as const
                    ).map(([key, label, count]) => (
                      <button
                        key={key}
                        onClick={() => setNewRequestFilter(key)}
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide transition ${
                          newRequestFilter === key
                            ? "bg-primary text-primary-foreground"
                            : "bg-muted text-muted-foreground hover:bg-muted/70"
                        }`}
                      >
                        {label} {count}
                      </button>
                    ))}
                  </div>
                </CardHeader>
                <CardContent className="p-3 pt-0">
                  <ScrollArea className="h-[calc(100vh-280px)]">
                    {filteredNewRequests?.map((request) => {
                      const enrollmentType = getEnrollmentType(
                        request.learner_id,
                      );
                      const enrollmentHours = getEnrollmentHours(
                        request.learner_id,
                      );
                      return (
                        <div key={request.id} className="relative mb-2">
                          {(enrollmentType === "demo" ||
                            enrollmentType === "topup") && (
                            <span
                              className={`absolute right-2 top-2 z-10 rounded-full px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${
                                enrollmentType === "demo"
                                  ? "bg-blue-100 text-blue-700"
                                  : "bg-purple-100 text-purple-700"
                              }`}
                            >
                              {enrollmentType === "topup"
                                ? `Topup${enrollmentHours ? ` ${enrollmentHours}h` : ""}`
                                : "Demo"}
                            </span>
                          )}
                          <LearnerInfoCard
                            learner={{
                              id: request.Learner?.id || "",
                              name: request.Learner?.name || "",
                              phone: request.Learner?.phone || "",
                              email: request.Learner?.email || "",
                              area: request.Learner?.area || "",
                              pick_up_location:
                                request.Learner?.pick_up_location,
                              pincode: request.Learner?.pincode,
                              signed_up: request.Learner?.signed_up,
                              created_at: request.Learner?.created_at,
                              address_lat: request.Learner?.address_lat,
                              address_lng: request.Learner?.address_lng,
                              preferred_start_date:
                                request.Learner?.preferred_start_date,
                              preferred_completion_days:
                                request.Learner?.preferred_completion_days,
                              prefers_two_hour_classes:
                                request.Learner?.prefers_two_hour_classes,
                              preferred_two_hour_days:
                                request.Learner?.two_hour_days,
                              DL_test_date: request.Learner?.DL_test_date,
                            }}
                            compact={true}
                            onClick={(learner) => {
                              handleRequestSelect(request);
                            }}
                          />
                        </div>
                      );
                    })}
                    {/* Infinite scroll sentinel */}
                    {hasNextRequestsPage && (
                      <div
                        ref={requestsSentinelRef}
                        className="py-4 text-center"
                      >
                        <Loader2 className="mx-auto h-4 w-4 animate-spin text-gray-400" />
                      </div>
                    )}
                  </ScrollArea>
                </CardContent>
              </Card>

              {/* Schedule Creation */}
              <Card className="col-span-10">
                <CardHeader className="p-3">
                  <CardTitle className="text-sm">
                    {selectedRequest
                      ? `${selectedRequest.Learner?.name}'s Schedule`
                      : "Select a Learner"}
                  </CardTitle>
                </CardHeader>
                <CardContent className="p-3 pt-0">
                  {selectedRequest ? (
                    <p className="mb-2 text-sm text-gray-500">
                      Distance measured from Instructor's base location to the
                      selected learner location
                      <br />
                      Click on a slot to measure distances from previous booking
                      of Instructor to learner
                    </p>
                  ) : (
                    ""
                  )}

                  {selectedRequest ? (
                    <CreateScheduleWithInstructor
                      learnerId={selectedRequest.Learner?.id || ""}
                      learnerArea={
                        selectedRequest.Learner?.area || "Indiranagar"
                      }
                      request={selectedRequest}
                      onScheduleCreate={handleScheduleCreate}
                    />
                  ) : (
                    <div className="flex h-[calc(100vh-280px)] items-center justify-center text-gray-500">
                      Select a learner to create their schedule
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          <TabsContent
            value="reschedule"
            className="h-full overflow-y-auto lg:overflow-hidden"
          >
            <div className="grid min-h-full grid-cols-12 gap-3 p-4 lg:h-full lg:min-h-0">
              {/* Requests retain main's completion controls above the embedded coverage workflow. */}
              <div
                className="col-span-12 min-h-0 min-w-0 lg:col-span-3"
                data-testid="reschedule-sidebar"
              >
                <ScrollArea className="h-[calc(100dvh-240px)]">
                  <div className="min-w-0 space-y-3 pr-3">
                    <Card data-testid="reschedule-requests-box">
                      <CardHeader className="p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <CardTitle className="text-sm">
                            Reschedule Requests{" "}
                            <span className="text-muted-foreground">
                              ({rescheduleRequests.length})
                            </span>
                          </CardTitle>
                          {isSelectingReschedules && (
                            <Button
                              type="button"
                              size="sm"
                              disabled={
                                selectedRescheduleRequests.length === 0 ||
                                rescheduleSelectionDisabled
                              }
                              onClick={handleMarkRescheduleCompleted}
                            >
                              {completeRescheduleRequestMutation.isPending ? (
                                <>
                                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                  Completing...
                                </>
                              ) : (
                                "Mark as Completed"
                              )}
                            </Button>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Select the requests you want to complete.
                        </p>
                      </CardHeader>
                      <CardContent className="p-3 pt-0">
                        <div className="min-w-0 space-y-4">
                          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                            {isSelectingReschedules ? (
                              <>
                                <div className="flex items-center gap-2">
                                  <Checkbox
                                    id="select-all-reschedule-requests"
                                    className="rounded-full"
                                    checked={
                                      allReschedulesSelected
                                        ? true
                                        : selectedRescheduleRequests.length > 0
                                          ? "indeterminate"
                                          : false
                                    }
                                    disabled={
                                      eligibleRescheduleRequests.length === 0 ||
                                      rescheduleSelectionDisabled
                                    }
                                    onCheckedChange={(checked) =>
                                      setSelectedRescheduleRequestIds(
                                        new Set(
                                          checked === true
                                            ? eligibleRescheduleRequests.map(
                                                (request) => request.id,
                                              )
                                            : [],
                                        ),
                                      )
                                    }
                                  />
                                  <label
                                    htmlFor="select-all-reschedule-requests"
                                    className="cursor-pointer text-xs font-medium"
                                  >
                                    Select all
                                  </label>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span
                                    aria-live="polite"
                                    className="text-xs text-muted-foreground"
                                  >
                                    {selectedRescheduleRequests.length} selected
                                  </span>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    disabled={rescheduleSelectionDisabled}
                                    onClick={() => {
                                      if (completingReschedulesRef.current)
                                        return;
                                      setIsSelectingReschedules(false);
                                      setSelectedRescheduleRequestIds(
                                        new Set(),
                                      );
                                    }}
                                  >
                                    Cancel
                                  </Button>
                                </div>
                              </>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={
                                  eligibleRescheduleRequests.length === 0 ||
                                  rescheduleSelectionDisabled
                                }
                                onClick={() => setIsSelectingReschedules(true)}
                              >
                                Select
                              </Button>
                            )}
                          </div>
                          <div
                            className="max-h-72 overflow-y-auto pr-1"
                            data-testid="reschedule-request-list"
                          >
                            {rescheduleRequests?.map((request) => (
                              <div
                                key={request.id}
                                className={`mb-2 flex items-center gap-2 rounded-lg p-1 transition-colors ${selectedRescheduleRequestIds.has(request.id) ? "bg-primary/10" : ""}`}
                              >
                                {isSelectingReschedules && (
                                  <Checkbox
                                    aria-label={`Select reschedule request for ${request.Learner?.name || "learner"}`}
                                    className="rounded-full"
                                    checked={selectedRescheduleRequestIds.has(
                                      request.id,
                                    )}
                                    disabled={
                                      request.status !== "pending" ||
                                      rescheduleSelectionDisabled
                                    }
                                    onCheckedChange={(checked) =>
                                      setSelectedRescheduleRequestIds(
                                        (current) => {
                                          const next = new Set(current);
                                          if (checked === true)
                                            next.add(request.id);
                                          else next.delete(request.id);
                                          return next;
                                        },
                                      )
                                    }
                                  />
                                )}
                                <div className="min-w-0 flex-1">
                                  <LearnerInfoCard
                                    learner={{
                                      id: request.Learner?.id || "",
                                      name: request.Learner?.name || "",
                                      phone: request.Learner?.phone || "",
                                      email: request.Learner?.email || "",
                                      area: request.Learner?.area || "",
                                      pick_up_location:
                                        request.Learner?.pick_up_location,
                                      pincode: request.Learner?.pincode,
                                      signed_up: request.Learner?.signed_up,
                                      created_at: request.Learner?.created_at,
                                      address_lat: request.Learner?.address_lat,
                                      address_lng: request.Learner?.address_lng,
                                      preferred_start_date:
                                        request.Learner?.preferred_start_date,
                                      preferred_completion_days:
                                        request.Learner
                                          ?.preferred_completion_days,
                                      prefers_two_hour_classes:
                                        request.Learner
                                          ?.prefers_two_hour_classes,
                                      preferred_two_hour_days:
                                        request?.Learner?.two_hour_days,
                                      DL_test_date:
                                        request.Learner?.DL_test_date,
                                    }}
                                    compact={true}
                                    onClick={(learner) => {
                                      handleRequestSelect(request);
                                    }}
                                  />
                                </div>
                              </div>
                            ))}
                            {/* Infinite scroll sentinel */}
                            {hasNextRequestsPage && (
                              <div
                                ref={requestsSentinelRef}
                                className="py-4 text-center"
                              >
                                <Loader2 className="mx-auto h-4 w-4 animate-spin text-gray-400" />
                              </div>
                            )}
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                    {/* Its own box: Reschedule Requests and Trainer Reallocation are separate workflows. */}
                    <TrainerReallocationSidebar
                      detailTarget={affectedDetailTarget}
                      onDetailOpenChange={setAffectedDetailOpen}
                      detailResetKey={affectedDetailResetKey}
                    />
                  </div>
                </ScrollArea>
              </div>

              <div
                ref={setAffectedDetailTarget}
                data-testid="affected-learner-detail-pane"
                role="region"
                aria-label="Trainer reallocation learner details"
                className={
                  affectedDetailOpen
                    ? "col-span-12 min-h-0 min-w-0 overflow-y-auto lg:col-span-9"
                    : "hidden"
                }
              />
              {/* Keep request state intact while coverage uses the detail column. */}
              <Card
                className={
                  affectedDetailOpen
                    ? "hidden"
                    : "col-span-12 min-w-0 lg:col-span-9"
                }
                data-testid="reschedule-request-detail"
              >
                <CardHeader className="p-3">
                  <CardTitle className="text-sm">
                    {selectedRequest
                      ? `${selectedRequest.Learner?.name}'s Schedule`
                      : "Select a Learner"}
                  </CardTitle>
                </CardHeader>
                <CardContent className="p-3 pt-0">
                  {selectedRequest ? (
                    <CreateSchedule
                      request={selectedRequest}
                      learnerId={selectedRequest.Learner?.id || ""}
                      learnerArea={
                        selectedRequest.Learner?.area || "Indiranagar"
                      }
                      onScheduleCreate={handleScheduleCreate}
                    />
                  ) : (
                    <div className="flex h-[calc(100vh-240px)] items-center justify-center text-gray-500">
                      Select a learner to create their schedule
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          <TabsContent value="lesson10" className="h-full">
            <div className="grid h-full grid-cols-12 gap-2 p-4">
              {/* Learners List */}
              <Card className="md:col-span-2">
                <CardHeader className="p-3">
                  <CardTitle className="text-sm">
                    10th Lesson Requests
                  </CardTitle>
                </CardHeader>
                <CardContent className="p-3 pt-0">
                  <ScrollArea className="h-[calc(100vh-240px)]">
                    {tenthLessonRequests?.map((request) => (
                      <div key={request.id} className="mb-2">
                        <LearnerInfoCard
                          learner={{
                            id: request.Learner?.id || "",
                            name: request.Learner?.name || "",
                            phone: request.Learner?.phone || "",
                            email: request.Learner?.email || "",
                            area: request.Learner?.area || "",
                            pick_up_location: request.Learner?.pick_up_location,
                            pincode: request.Learner?.pincode,
                            signed_up: request.Learner?.signed_up,
                            created_at: request.Learner?.created_at,
                            address_lat: request.Learner?.address_lat,
                            address_lng: request.Learner?.address_lng,
                            preferred_start_date:
                              request.Learner?.preferred_start_date,
                            preferred_completion_days:
                              request.Learner?.preferred_completion_days,
                            prefers_two_hour_classes:
                              request.Learner?.prefers_two_hour_classes,
                            preferred_two_hour_days:
                              request.Learner?.two_hour_days,
                            DL_test_date: request.Learner?.DL_test_date,
                          }}
                          compact={true}
                          onClick={(learner) => {
                            handleRequestSelect(request);
                          }}
                        />
                      </div>
                    ))}
                    {/* Infinite scroll sentinel */}
                    {hasNextRequestsPage && (
                      <div
                        ref={requestsSentinelRef}
                        className="py-4 text-center"
                      >
                        <Loader2 className="mx-auto h-4 w-4 animate-spin text-gray-400" />
                      </div>
                    )}
                  </ScrollArea>
                </CardContent>
              </Card>

              {/* Schedule Creation */}
              <Card className="md:col-span-10">
                <CardHeader className="p-3">
                  <CardTitle className="text-sm">
                    {selectedRequest
                      ? `${selectedRequest.Learner?.name}'s Schedule`
                      : "Select a Learner"}
                  </CardTitle>
                </CardHeader>
                <CardContent className="p-3 pt-0">
                  {selectedRequest ? (
                    <CreateSchedule
                      request={selectedRequest}
                      learnerId={selectedRequest.Learner?.id || ""}
                      learnerArea={
                        selectedRequest.Learner?.area || "Indiranagar"
                      }
                      onScheduleCreate={handleScheduleCreate}
                    />
                  ) : (
                    <div className="flex h-[calc(100vh-240px)] items-center justify-center text-gray-500">
                      Select a learner to create their schedule
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          <TabsContent value="active" className="h-full space-y-2">
            {/* TOP BAR: Instructor Filter */}
            <div className="px-4 pt-2">
              <div className="flex items-center gap-3 rounded-lg border bg-white p-3 shadow-sm">
                <div className="flex items-center gap-2 text-sm font-medium text-gray-700">
                  <Users size={18} className="text-indigo-600" />
                  <span>Filter by Instructor:</span>
                </div>
                <Select
                  value={selectedFilterInstructorId || "all"}
                  onValueChange={(val) => {
                    setSelectedFilterInstructorId(val === "all" ? "" : val);
                    setSelectedRequest(null); // Clear right bar when instructor changes
                  }}
                >
                  <SelectTrigger className="w-[280px]">
                    <SelectValue placeholder="All Instructors" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Instructors</SelectItem>
                    {instructorData?.map((ins) => (
                      <SelectItem
                        key={ins.id_instructor}
                        value={ins.id_instructor}
                      >
                        {ins.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="ml-auto">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setShowExportDialog(true)}
                    disabled={totalLearnersCount === 0}
                  >
                    <Download size={16} className="mr-2" />
                    Export CSV
                  </Button>
                </div>

                {/* Export Filters Dialog */}
                <Dialog
                  open={showExportDialog}
                  onOpenChange={setShowExportDialog}
                >
                  <DialogContent className="max-w-md">
                    <DialogHeader>
                      <DialogTitle>Export Active Learners</DialogTitle>
                      <DialogDescription>
                        Choose filters to customize your CSV export.
                      </DialogDescription>
                    </DialogHeader>

                    <div className="space-y-5 py-2">
                      {/* Learner Count */}
                      <div className="space-y-2">
                        <label className="text-sm font-medium text-gray-700">
                          Number of Learners
                        </label>
                        <Select
                          value={exportLearnerCount}
                          onValueChange={setExportLearnerCount}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="10">
                              Latest 10 Learners
                            </SelectItem>
                            <SelectItem value="25">
                              Latest 25 Learners
                            </SelectItem>
                            <SelectItem value="50">
                              Latest 50 Learners
                            </SelectItem>
                            <SelectItem value="100">
                              Latest 100 Learners
                            </SelectItem>
                            <SelectItem value="all">All Learners</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      {/* Schedule Date Period */}
                      <div className="space-y-2">
                        <label className="text-sm font-medium text-gray-700">
                          Schedule Period
                        </label>
                        <Select
                          value={exportSchedulePeriod}
                          onValueChange={setExportSchedulePeriod}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="7">Last 7 Days</SelectItem>
                            <SelectItem value="10">Last 10 Days</SelectItem>
                            <SelectItem value="30">Last 30 Days</SelectItem>
                            <SelectItem value="60">Last 60 Days</SelectItem>
                            <SelectItem value="90">Last 90 Days</SelectItem>
                            <SelectItem value="all">All Time</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      {/* Lesson Status Filter */}
                      <div className="space-y-2">
                        <label className="text-sm font-medium text-gray-700">
                          Lesson Status
                        </label>
                        <div className="grid grid-cols-2 gap-2">
                          {[
                            { value: "booked", label: "Booked" },
                            { value: "ongoing", label: "Ongoing" },
                            { value: "completed", label: "Completed" },
                            { value: "cancelled", label: "Cancelled" },
                          ].map((status) => (
                            <label
                              key={status.value}
                              className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-gray-50"
                            >
                              <input
                                type="checkbox"
                                checked={exportStatuses.includes(status.value)}
                                onChange={() =>
                                  toggleExportStatus(status.value)
                                }
                                className="h-4 w-4 rounded border-gray-300 text-indigo-600"
                              />
                              {status.label}
                            </label>
                          ))}
                        </div>
                      </div>

                      {/* Summary */}
                      <div className="rounded-md bg-gray-50 p-3 text-xs text-gray-600">
                        Export{" "}
                        <span className="font-medium">
                          {exportLearnerCount === "all"
                            ? `all ${totalLearnersCount}`
                            : `latest ${exportLearnerCount}`}
                        </span>{" "}
                        learners with{" "}
                        <span className="font-medium">
                          {exportStatuses.length === 4
                            ? "all"
                            : exportStatuses.length === 0
                              ? "no"
                              : exportStatuses.join(", ")}
                        </span>{" "}
                        lesson statuses from{" "}
                        <span className="font-medium">
                          {exportSchedulePeriod === "all"
                            ? "all time"
                            : `last ${exportSchedulePeriod} days`}
                        </span>
                        {selectedFilterInstructorId && (
                          <>
                            , filtered by{" "}
                            <span className="font-medium">
                              {instructorData?.find(
                                (i) =>
                                  i.id_instructor ===
                                  selectedFilterInstructorId,
                              )?.name || "selected instructor"}
                            </span>
                          </>
                        )}
                        .
                      </div>
                    </div>

                    <div className="flex justify-end gap-2 pt-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setShowExportDialog(false)}
                      >
                        Cancel
                      </Button>
                      <Button
                        size="sm"
                        onClick={handleExportActiveLearnersCsv}
                        disabled={exportStatuses.length === 0}
                      >
                        <Download size={16} className="mr-2" />
                        Download CSV
                      </Button>
                    </div>
                  </DialogContent>
                </Dialog>
              </div>
            </div>

            {/* MAIN CONTENT: Left and Right Bars */}
            <div className="grid h-full grid-cols-1 gap-2 p-4 pt-0 md:grid-cols-3">
              {/* LEFT BAR: Learners List */}
              <Card className="md:col-span-1">
                <CardHeader className="p-3 pb-2">
                  <CardTitle className="text-sm">Active Learners</CardTitle>
                  <div className="mt-1">
                    <div className="relative">
                      <Search className="absolute left-2 top-2 h-4 w-4 text-gray-500" />
                      <Input
                        placeholder="Search..."
                        className="h-8 pl-8 text-sm"
                        value={searchTerm}
                        onChange={(e) => {
                          setSearchTerm(e.target.value);
                        }}
                      />
                    </div>
                  </div>
                  {/* Total count display */}
                  <div className="mt-2 text-xs text-gray-600">
                    {isLoadingActiveLearners
                      ? "Loading..."
                      : learnersError
                        ? "Unable to load learners"
                        : `Showing ${allLearners.length} of ${totalLearnersCount} learners`}
                  </div>
                </CardHeader>
                <CardContent className="p-3 pt-0">
                  <ScrollArea className="h-[calc(100vh-320px)]">
                    {isLoadingActiveLearners ? (
                      <div className="flex items-center justify-center py-10 text-gray-500">
                        <RefreshCcw className="mr-2 h-4 w-4 animate-spin" />
                        Loading...
                      </div>
                    ) : learnersError ? (
                      <div role="alert" className="space-y-2 py-4 text-sm">
                        <p className="font-medium">
                          Unable to load active learners.
                        </p>
                        <p className="break-words text-destructive">
                          {learnersError.message}
                        </p>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void refetchActiveLearners()}
                        >
                          Retry loading learners
                        </Button>
                      </div>
                    ) : activeOnlyLearners?.length === 0 ? (
                      <div className="flex items-center justify-center py-10 text-sm text-gray-500">
                        No learners found
                      </div>
                    ) : (
                      activeOnlyLearners
                        // Instructor filtering is now handled by RPC
                        .map((learner) => (
                          <div key={learner.id} className="mb-2">
                            <div className="relative">
                              {(learner as any).isDemo && (
                                <span className="absolute -top-1 right-1 z-10 rounded bg-purple-500 px-1.5 py-0.5 text-[9px] font-bold text-white">
                                  DEMO
                                </span>
                              )}
                              {(learner as any).hasTopupPending && (
                                <span className="absolute -top-1 left-1 z-10 rounded bg-amber-500 px-1.5 py-0.5 text-[9px] font-bold text-white">
                                  ₹ PENDING
                                </span>
                              )}
                              <LearnerInfoCard
                                learner={{
                                  id: learner.id || "",
                                  name: learner.name || "",
                                }}
                                // Highlight the selected learner
                                className={
                                  selectedRequest?.id === learner.id
                                    ? "border-indigo-500 bg-indigo-50"
                                    : (learner as any).isDemo
                                      ? "border-purple-300"
                                      : ""
                                }
                                compact={true}
                                onClick={() =>
                                  handleActiveLearnerSelect(learner)
                                }
                              />
                            </div>
                          </div>
                        ))
                    )}
                    {/* Infinite scroll sentinel */}
                    {hasNextLearnersPage && (
                      <div
                        ref={learnersSentinelRef}
                        className="py-4 text-center"
                      >
                        <Loader2 className="mx-auto h-4 w-4 animate-spin text-gray-400" />
                      </div>
                    )}
                  </ScrollArea>
                </CardContent>
              </Card>

              {/* RIGHT BAR: Schedule Management Integrated Component */}
              <div className="md:col-span-2">
                {selectedRequest ? (
                  <LearnerSchedulesManager
                    key={selectedRequest.id} // Key ensures component re-mounts/refreshes for new learner
                    learnerId={selectedRequest.id}
                    instructorData={instructorData}
                    isDemo={(selectedRequest as any).isDemo || false}
                  />
                ) : (
                  <Card className="h-full border-dashed">
                    <CardHeader className="p-3">
                      <CardTitle className="text-sm text-gray-400">
                        Schedule Details
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="p-3 pt-0">
                      <div className="flex h-[calc(100vh-280px)] flex-col items-center justify-center text-center text-gray-400">
                        <div className="mb-3 rounded-full bg-gray-50 p-4">
                          <Users size={36} className="text-gray-200" />
                        </div>
                        <p className="max-w-[250px] text-sm">
                          Select a learner from the list to manage their
                          schedule and instructor assignments.
                        </p>
                      </div>
                    </CardContent>
                  </Card>
                )}
              </div>
            </div>
          </TabsContent>

          {/* Completed Learners Tab */}
          <TabsContent value="completed" className="h-full space-y-2">
            <div className="grid h-full grid-cols-1 gap-2 p-4 md:grid-cols-3">
              {/* LEFT BAR: Completed Learners List */}
              <Card className="md:col-span-1">
                <CardHeader className="p-3 pb-2">
                  <CardTitle className="text-sm">Completed Learners</CardTitle>
                  <div className="mt-1">
                    <div className="relative">
                      <Search className="absolute left-2 top-2 h-4 w-4 text-gray-500" />
                      <Input
                        placeholder="Search..."
                        className="h-8 pl-8 text-sm"
                        value={searchTerm}
                        onChange={(e) => {
                          setSearchTerm(e.target.value);
                        }}
                      />
                    </div>
                  </div>
                  {/* Total count display */}
                  <div className="mt-2 text-xs text-gray-600">
                    {isLoadingActiveLearners
                      ? "Loading..."
                      : learnersError
                        ? "Unable to load learners"
                        : `Showing ${allLearners.length} of ${totalLearnersCount} learners`}
                  </div>
                </CardHeader>
                <CardContent className="p-3 pt-0">
                  <ScrollArea className="h-[calc(100vh-320px)]">
                    {isLoadingActiveLearners ? (
                      <div className="flex items-center justify-center py-10 text-gray-500">
                        <RefreshCcw className="mr-2 h-4 w-4 animate-spin" />
                        Loading...
                      </div>
                    ) : learnersError ? (
                      <div role="alert" className="space-y-2 py-4 text-sm">
                        <p className="font-medium">
                          Unable to load completed learners.
                        </p>
                        <p className="break-words text-destructive">
                          {learnersError.message}
                        </p>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void refetchActiveLearners()}
                        >
                          Retry loading learners
                        </Button>
                      </div>
                    ) : completedLearners?.length === 0 ? (
                      <div className="flex items-center justify-center py-10 text-sm text-gray-500">
                        No completed learners found
                      </div>
                    ) : (
                      completedLearners?.map((learner) => (
                        <div key={learner.id} className="mb-2">
                          <div className="relative">
                            <span className="absolute -top-1 right-1 z-10 rounded bg-green-500 px-1.5 py-0.5 text-[9px] font-bold text-white">
                              {(learner as any).completedLessons}/
                              {(learner as any).totalLessons}
                            </span>
                            <LearnerInfoCard
                              learner={{
                                id: learner.id || "",
                                name: learner.name || "",
                              }}
                              className={
                                selectedRequest?.id === learner.id
                                  ? "border-green-500 bg-green-50"
                                  : "border-green-200"
                              }
                              compact={true}
                              onClick={() => handleActiveLearnerSelect(learner)}
                            />
                          </div>
                        </div>
                      ))
                    )}
                    {/* Infinite scroll sentinel */}
                    {hasNextLearnersPage && (
                      <div
                        ref={learnersSentinelRef}
                        className="py-4 text-center"
                      >
                        <Loader2 className="mx-auto h-4 w-4 animate-spin text-gray-400" />
                      </div>
                    )}
                  </ScrollArea>
                </CardContent>
              </Card>

              {/* RIGHT BAR: Schedule Details */}
              <div className="md:col-span-2">
                {selectedRequest ? (
                  <LearnerSchedulesManager
                    key={selectedRequest.id}
                    learnerId={selectedRequest.id}
                    instructorData={instructorData}
                    isDemo={(selectedRequest as any).isDemo || false}
                  />
                ) : (
                  <Card className="h-full border-dashed">
                    <CardHeader className="p-3">
                      <CardTitle className="text-sm text-gray-400">
                        Schedule Details
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="p-3 pt-0">
                      <div className="flex h-[calc(100vh-280px)] flex-col items-center justify-center text-center text-gray-400">
                        <div className="mb-3 rounded-full bg-gray-50 p-4">
                          <Users size={36} className="text-gray-200" />
                        </div>
                        <p className="max-w-[250px] text-sm">
                          Select a completed learner to view their schedule
                          history.
                        </p>
                      </div>
                    </CardContent>
                  </Card>
                )}
              </div>
            </div>
          </TabsContent>
        </div>
      </Tabs>
      {selectedLearnerForDialog && (
        <LearnerInfoDialog
          learner={selectedLearnerForDialog}
          open={dialogOpen}
          onClose={() => setDialogOpen(false)}
        />
      )}
    </div>
  );
}

interface InstructorFilterProps {
  instructors: any[];
  selectedInstructorId: string | null;
  onInstructorChange: (id: string) => void;
}

export const InstructorFilter = ({
  instructors,
  selectedInstructorId,
  onInstructorChange,
}: InstructorFilterProps) => {
  return (
    <div className="mb-6 flex items-center gap-4 rounded-lg border bg-white p-4 shadow-sm">
      <div className="flex items-center gap-2 text-sm font-medium text-gray-700">
        <Users size={18} className="text-indigo-600" />
        <span>Filter by Instructor:</span>
      </div>
      <Select
        value={selectedInstructorId || "all"}
        onValueChange={(val) => onInstructorChange(val === "all" ? "" : val)}
      >
        <SelectTrigger className="w-[280px]">
          <SelectValue placeholder="All Instructors" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All Instructors</SelectItem>
          {instructors.map((ins) => (
            <SelectItem key={ins.id_instructor} value={ins.id_instructor}>
              {ins.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {selectedInstructorId && (
        <span className="text-xs text-gray-400 animate-in fade-in">
          Showing learners assigned to this instructor
        </span>
      )}
    </div>
  );
};

interface LearnerSchedulesManagerProps {
  learnerId: string;
  instructorData: any[];
  isDemo?: boolean;
}

export const LearnerSchedulesManager = ({
  learnerId,
  instructorData,
  isDemo = false,
}: LearnerSchedulesManagerProps) => {
  const [learner, setLearner] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const dataControllerRef = useRef<AbortController | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [changeReason, setChangeReason] = useState<ChangeReason>({
    reasonCode: "",
    responsibleParty: "unknown",
  });
  useEffect(
    () => setChangeReason({ reasonCode: "", responsibleParty: "unknown" }),
    [learnerId],
  );
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Modal States
  const [selectedSchedule, setSelectedSchedule] = useState<any>(null);
  const [isInstructorChangeModalOpen, setIsInstructorChangeModalOpen] =
    useState(false);
  const [isRescheduleModalOpen, setIsRescheduleModalOpen] = useState(false);
  // The new date/time has already passed. The only valid reading is "this class already took place", which
  // Operations must confirm explicitly (recorded by ops_record_manual_completion, never by a plain reschedule).
  const [recordAsHeld, setRecordAsHeld] = useState(false);
  useEffect(() => {
    if (isRescheduleModalOpen) setRecordAsHeld(false);
  }, [isRescheduleModalOpen]);
  // NEW - Pause Lesson Dialog State
  const [isPauseDialogOpen, setIsPauseDialogOpen] = useState(false);
  const [lessonStatusAction, setLessonStatusAction] = useState<
    "pause" | "unassign"
  >("pause");

  const [pauseReason, setPauseReason] = useState<"payment" | "other">(
    "payment",
  );

  const [pauseNotes, setPauseNotes] = useState("");
  const [pauseType, setPauseType] = useState<"single" | "all">("single");

  const [selectedInstructorId, setSelectedInstructorId] = useState("");
  const [instructorChangeFromLesson, setInstructorChangeFromLesson] = useState<
    number | null
  >(null);
  const [instructorChangeToLesson, setInstructorChangeToLesson] = useState<
    number | null
  >(null);
  const [pendingNotification, setPendingNotification] = useState(false);
  const [isSendingNotification, setIsSendingNotification] = useState(false);
  const [isTopupDialogOpen, setIsTopupDialogOpen] = useState(false);
  const [routeMapScheduleId, setRouteMapScheduleId] = useState<number | null>(
    null,
  );
  const [routeMapLabel, setRouteMapLabel] = useState("");
  const [showAnalytics, setShowAnalytics] = useState(false);
  const [showUpgradeDialog, setShowUpgradeDialog] = useState(false);
  const [upgradeSelectedCourse, setUpgradeSelectedCourse] = useState("");
  // Ops-editable course price (defaults to the Courses list price) so a
  // discounted deal (e.g. ₹7000 instead of ₹10000) can be offered directly.
  const [upgradeCustomPrice, setUpgradeCustomPrice] = useState("");
  const [upgradeCoursePrices, setUpgradeCoursePrices] = useState<
    Record<string, number>
  >({});
  // Sum of what the learner actually paid across completed demos — demo price
  // is variable, so credit the real paid amount, not a fixed constant.
  const [upgradeDemoCredit, setUpgradeDemoCredit] = useState(0);
  // Count of completed demos (each = 1 hr) — deducted from the course lesson
  // count, so a 10-lesson course after 1 demo is scheduled as 9 lessons.
  const [upgradeDemoCount, setUpgradeDemoCount] = useState(0);
  // Payment plan for the upgrade link, mirroring the new-learner course form:
  // "full" charges the whole balance, "installment" splits it in two and sends
  // the link for the first half only.
  const [upgradePaymentType, setUpgradePaymentType] = useState<
    "full" | "installment"
  >("full");
  // Ops-editable 1st installment. Empty string = "use the default half", so a
  // price change re-derives it instead of stranding a stale figure.
  const [upgradeInstallment1, setUpgradeInstallment1] = useState("");
  const [isUpgrading, setIsUpgrading] = useState(false);
  const [topupTotalClasses, setTopupTotalClasses] = useState(1);
  // Per-lesson cost for topup — editable by admin, defaults to 599 (DEMO_COURSE.price equivalent)
  const [topupPerLessonCost, setTopupPerLessonCost] = useState(599);
  const [topupSlots, setTopupSlots] = useState<
    Array<{
      date: string;
      start_time: string;
      end_time: string;
      duration: number; // 1 or 2 hours (2hr = 2 classes)
      instructor_id: string;
    }>
  >([
    { date: "", start_time: "", end_time: "", duration: 1, instructor_id: "" },
  ]);
  const [topupLessonId, setTopupLessonId] = useState<string>("");
  // Course the topup lessons belong to — used to resolve the learner-facing
  // lesson-plan names (COURSES_DATA) instead of the DB's placeholder descriptions.
  const [topupCourseId, setTopupCourseId] = useState<string | null>(null);
  const [topupLessons, setTopupLessons] = useState<
    Array<{
      id: string;
      number: number | null;
      description: string | null;
      duration: number | null;
    }>
  >([]);

  // Populate the topup lesson dropdown when the dialog opens. Resolve a
  // course even when the learner's topup enrollment has course_id = null,
  // and fall back to all lessons so the list is never empty.
  useEffect(() => {
    if (!isTopupDialogOpen || isDemo) return;
    let cancelled = false;
    (async () => {
      let resolvedCourseId =
        learner?.schedules?.find((s: any) => s.course_id)?.course_id ?? null;
      if (!resolvedCourseId && learnerId) {
        const { data: courseEnroll } = await supabase
          .from("enrollment")
          .select("course_id")
          .eq("learner_id", learnerId)
          .not("course_id", "is", null)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        resolvedCourseId = courseEnroll?.course_id ?? null;
      }
      let lessonQuery = supabase
        .from("Lesson")
        .select("id, number, description, duration")
        .order("number", { ascending: true });
      if (resolvedCourseId) {
        lessonQuery = lessonQuery.eq("course_id", resolvedCourseId);
      }
      const { data: lessonRows } = await lessonQuery;
      if (!cancelled) {
        setTopupCourseId(resolvedCourseId);
        setTopupLessons(lessonRows ?? []);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isTopupDialogOpen, isDemo, learnerId, learner]);

  // 1. Data Fetching
  const syncData = useCallback(async () => {
    if (!learnerId) return;
    dataControllerRef.current?.abort();
    const controller = new AbortController();
    dataControllerRef.current = controller;
    const { signal } = controller;
    try {
      setIsLoading(true);
      setLoadError("");
      const [profile, schedules] = await Promise.all([
        supabase
          .from("Learner")
          .select(
            "id, name, area, phone, email, pick_up_location, address_lat, address_lng",
          )
          .eq("id", learnerId)
          .abortSignal(signal)
          .single(),
        fetchAdminSchedules("learner_id", learnerId, signal),
      ]);
      if (profile.error) throw profile.error;
      if (signal.aborted) return;
      const data = { ...profile.data, schedules };

      // Sort schedules by date and time, then assign lesson numbers based on chronological order
      if (data && data.schedules) {
        const sortedSchedules = [...data.schedules].sort((a, b) => {
          const dateTimeA = new Date(
            `${a.date}T${a.start_time || "00:00:00"}`,
          ).getTime();
          const dateTimeB = new Date(
            `${b.date}T${b.start_time || "00:00:00"}`,
          ).getTime();
          return dateTimeA - dateTimeB;
        });

        // Assign lesson numbers based on chronological position
        // A 2hr class covers 2 lesson numbers (e.g., "Lesson 1 & 2")
        let lessonCounter = 1;
        const schedulesWithCorrectNumbers = sortedSchedules.map((schedule) => {
          const startMinutes =
            parseInt(schedule.start_time?.split(":")[0] || "0") * 60 +
            parseInt(schedule.start_time?.split(":")[1] || "0");
          const endMinutes =
            parseInt(schedule.end_time?.split(":")[0] || "0") * 60 +
            parseInt(schedule.end_time?.split(":")[1] || "0");
          const durationHours = Math.max(
            1,
            Math.round((endMinutes - startMinutes) / 60),
          );
          const startLesson = lessonCounter;
          lessonCounter += durationHours;
          return {
            ...schedule,
            Lesson: {
              id: schedule.Lesson?.id ?? null,
              number: startLesson,
              endNumber:
                durationHours > 1 ? startLesson + durationHours - 1 : null,
            },
          };
        });

        setLearner({ ...data, schedules: schedulesWithCorrectNumbers });
      } else {
        setLearner(data);
      }
      // Mutations on this page (instructor reassignment, status changes,
      // reschedule, topup, etc.) write to Schedule but only refresh local
      // state via syncData. The instructor management view reads the same
      // rows under ["instructor-full", id] and the instructor app reads them
      // under ["instructor", phone] — invalidate both so they refetch.
      queryClient.invalidateQueries({ queryKey: ["instructor-full"] });
      queryClient.invalidateQueries({ queryKey: ["instructor"] });
      // The Instructor Zone Map's Affected Learners / Reallocation Pending
      // panel also reads these same Schedule rows (trainer-coverage,
      // trainer-replacements). Without this, pausing/resuming/rescheduling/
      // reassigning a class here left that panel showing a stale class list
      // or a stale date/time until its own 20s poll happened to catch up.
      void Promise.all(
        [...schedulingQueryKeys, "scheduling-request-stats"].map((key) =>
          queryClient.invalidateQueries({ queryKey: [key] }),
        ),
      );
    } catch (error: any) {
      if (!signal.aborted) {
        console.error("Data fetch error:", error.message);
        setLearner(null);
        setLoadError("Schedules could not be loaded. Please retry.");
      }
    } finally {
      if (!signal.aborted) setIsLoading(false);
    }
  }, [learnerId, queryClient]);

  useEffect(() => {
    setLearner(null);
    syncData();
    // Also refresh when returning from Instructor Management, even if
    // Realtime replication is not enabled on this database.
    const refresh = () => {
      if (!document.hidden) void syncData();
    };
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      dataControllerRef.current?.abort();
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [syncData]);

  // 2. Action Handlers
  const onSaveInstructor = async () => {
    if (!selectedInstructorId || !selectedSchedule) return;

    const fromN = instructorChangeFromLesson;
    const toN = instructorChangeToLesson;
    if (fromN == null || toN == null || fromN < 1 || toN < fromN) {
      toast({
        title: "Invalid lesson range",
        description: "From and To must be valid lesson numbers (From ≤ To).",
        variant: "destructive",
      });
      return;
    }

    try {
      setIsProcessing(true);

      // Pick every schedule whose lesson number falls in [fromN, toN].
      // For 2hr classes, endNumber covers the second hour, so a range that
      // straddles the second hour still includes that schedule.
      const targetSchedules = (learner?.schedules ?? []).filter((s: any) => {
        const start = s.Lesson?.number;
        if (start == null) return false;
        const end = s.Lesson?.endNumber ?? start;
        return end >= fromN && start <= toN;
      });

      if (targetSchedules.length === 0) {
        toast({
          title: "No lessons in range",
          description: `No scheduled lessons found between #${fromN} and #${toN}.`,
          variant: "destructive",
        });
        return;
      }

      // Conflict-check the new instructor against every schedule in the range
      // before touching the database, so a partial update can't leave rows
      // half-changed.
      if (selectedInstructorId !== selectedSchedule.instructor_id) {
        const allConflicts: any[] = [];
        for (const s of targetSchedules) {
          const conflicts = await checkScheduleConflict({
            instructorId: selectedInstructorId,
            date: s.date,
            startTime: s.start_time,
            endTime: s.end_time,
            excludeScheduleId: s.id,
          });
          allConflicts.push(...conflicts);
        }
        if (allConflicts.length > 0) {
          toast({
            title: "Cannot change instructor",
            description: formatConflictMessage(allConflicts),
            variant: "destructive",
          });
          return;
        }
      }

      const targetIds = targetSchedules.map((s: any) => s.id);
      await applyScheduleChanges(
        targetSchedules.map((s: Parameters<typeof scheduleIdentity>[0]) => ({
          id: s.id,
          instructor_id: selectedInstructorId,
          expected: scheduleIdentity(s),
        })),
        changeReason,
      );

      // Lesson numbers are intentionally NOT renumbered. The whole point of
      // a range-based reassignment is that the new instructor inherits the
      // original numbering (e.g. #6, #7 ... #10), not 1, 2 ... 5.

      setIsInstructorChangeModalOpen(false);
      await syncData();
      const count = targetIds.length;
      toast({
        title: "Updated",
        description:
          count === 1
            ? "Instructor changed for 1 lesson."
            : `Instructor changed for ${count} lessons (#${fromN}–#${toN}).`,
      });
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setIsProcessing(false);
    }
  };

  const onUpdateStatus = async (
    scheduleId: string | number,
    newStatus: string,
    pauseReason?: "payment" | "other",
    pauseNotes?: string,
  ) => {
    try {
      setIsProcessing(true);
      // Convert to number if it's a string, as the database expects an integer ID
      const numericId =
        typeof scheduleId === "string" ? Number(scheduleId) : scheduleId;

      const updates: any = {
        status: newStatus,
      };

      if (newStatus === "paused" || newStatus === "unassigned") {
        updates.pause_reason = pauseReason;
        updates.pause_notes = pauseReason === "other" ? pauseNotes : null;
      }

      if (newStatus === "booked") {
        updates.pause_reason = null;
        updates.pause_notes = null;
      }

      const { error } = await supabase
        .from("Schedule")
        .update(updates)
        .eq("id", numericId);

      if (error) throw error;
      await syncData();
      toast({
        title:
          newStatus === "unassigned" ? "Lesson Unassigned" : "Status Updated",
        description:
          newStatus === "unassigned"
            ? "The lesson remains on the learner’s schedule and the instructor’s slot is available for another booking."
            : `Lesson marked as ${newStatus}.`,
      });
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setIsProcessing(false);
    }
  };

  // Pause or resume ALL upcoming (booked) lessons for this learner
  const onPauseResumeAll = async (
    action: "pause" | "resume",
    pauseReason?: "payment" | "other",
    pauseNotes?: string,
  ) => {
    if (!learner?.schedules) return;
    try {
      setIsProcessing(true);
      const today = format(new Date(), "yyyy-MM-dd");

      // Get IDs of upcoming lessons that need to be toggled
      const targetStatus = action === "pause" ? "booked" : "paused";
      const newStatus = action === "pause" ? "paused" : "booked";

      const scheduleIds = learner.schedules
        .filter((s: any) => s.status === targetStatus && s.date >= today)
        .map((s: any) => s.id);

      if (scheduleIds.length === 0) {
        toast({
          title: "No lessons to update",
          description: `No ${targetStatus} upcoming lessons found.`,
        });
        return;
      }

      const updates: any = {
        status: newStatus,
      };

      if (newStatus === "paused") {
        updates.pause_reason = pauseReason;
        updates.pause_notes = pauseReason === "other" ? pauseNotes : null;
      }

      if (newStatus === "booked") {
        updates.pause_reason = null;
        updates.pause_notes = null;
      }

      const { error } = await supabase
        .from("Schedule")
        .update(updates)
        .in("id", scheduleIds);

      if (error) throw error;
      await syncData();
      toast({
        title: action === "pause" ? "Class Paused" : "Class Resumed",
        description: `${scheduleIds.length} upcoming lesson(s) marked as ${newStatus}.`,
      });
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setIsProcessing(false);
    }
  };

  // IST (the operating time zone), compared with now.
  const rescheduleSlotHasPassed = slotHasPassed(
    selectedSchedule?.date,
    selectedSchedule?.start_time,
  );
  const canRecordAsHeld = ["booked", "reschedule_requested"].includes(
    selectedSchedule?.status ?? "",
  );

  const handleRescheduleSubmit = async () => {
    if (!selectedSchedule || !learner) return;

    try {
      setIsProcessing(true);

      // 0. First fetch the OLD schedule data before updating (for calendar cancellation)
      const { data: oldScheduleData, error: oldScheduleError } = await supabase
        .from("Schedule")
        .select(
          "*, Lesson(id, number), Instructor(id_instructor, name, email, phone)",
        )
        .eq("id", selectedSchedule.id)
        .single();

      if (oldScheduleError) throw oldScheduleError;

      const recordingHeldClass =
        rescheduleSlotHasPassed && recordAsHeld && canRecordAsHeld;
      if (rescheduleSlotHasPassed && !recordingHeldClass) {
        toast({
          title: "That time has already passed",
          description: canRecordAsHeld
            ? 'Tick "This class already took place" to record it as completed, or pick a future time.'
            : "Pick a future date and time.",
          variant: "destructive",
        });
        return;
      }

      if (oldScheduleData.instructor_id) {
        const found = await checkScheduleConflict({
          instructorId: oldScheduleData.instructor_id,
          date: selectedSchedule.date,
          startTime: selectedSchedule.start_time,
          endTime: selectedSchedule.end_time,
          excludeScheduleId: selectedSchedule.id,
        });
        // A class that already happened was not "booked into" the instructor's unavailability: only a real
        // overlap with another class matters.
        const conflicts = recordingHeldClass
          ? found.filter((c) => c.type === "overlap")
          : found;
        if (conflicts.length > 0) {
          toast({
            title: "Cannot reschedule",
            description: formatConflictMessage(conflicts),
            variant: "destructive",
          });
          return;
        }
      }

      if (recordingHeldClass) {
        await recordManualCompletion(
          {
            id: selectedSchedule.id,
            expected: scheduleIdentity(oldScheduleData),
            date: selectedSchedule.date,
            start_time: selectedSchedule.start_time,
            end_time: selectedSchedule.end_time,
          },
          changeReason,
        );
        setIsRescheduleModalOpen(false);
        await syncData();
        toast({
          title: "Recorded as completed",
          description: `Class recorded as completed on ${selectedSchedule.date} (manual, no OTP, no instructor payout).`,
        });
        return;
      }

      await applyScheduleChanges(
        [
          {
            id: selectedSchedule.id,
            expected: scheduleIdentity(oldScheduleData),
            date: selectedSchedule.date,
            start_time: selectedSchedule.start_time,
            end_time: selectedSchedule.end_time,
          },
        ],
        changeReason,
      );
      // Original Schedule/lesson/enrollment/UID survive. Never renumber the
      // course-shared Lesson table as a side effect of moving one learner.

      // Mark that notification needs to be sent (admin sends manually after all reschedules)
      setPendingNotification(true);

      setIsRescheduleModalOpen(false);
      await syncData();
      toast({
        title: "Rescheduled",
        description:
          "Lesson rescheduled. Click 'Send Notification' when done with all reschedules.",
      });
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setIsProcessing(false);
    }
  };

  // Load list prices and the learner's completed-demo credit when the
  // upgrade dialog opens, so ops sees real numbers before confirming.
  useEffect(() => {
    if (!showUpgradeDialog || !learner?.id) return;
    let cancelled = false;
    (async () => {
      const [{ data: courseRows }, { data: demoPayments }] = await Promise.all([
        supabase
          .from("Courses")
          .select("id, price")
          .in(
            "id",
            PREDEFINED_COURSES.map((c) => c.id),
          ),
        // "upgraded" counts too — a demo flips completed -> upgraded as soon
        // as an upgrade order is created, so an ops user reopening this
        // dialog after an abandoned attempt must still see the credit.
        supabase
          .from("payment")
          .select("amount")
          .eq("learner_id", learner.id)
          .eq("payment_type", "demo")
          .in("status", ["completed", "upgraded"]),
      ]);
      if (cancelled) return;
      const prices: Record<string, number> = {};
      (courseRows || []).forEach((c: any) => {
        prices[c.id] = Math.round(Number(c.price) || 0);
      });
      setUpgradeCoursePrices(prices);
      setUpgradeDemoCredit(
        (demoPayments || []).reduce(
          (sum: number, p: any) => sum + (Number(p.amount) || 0),
          0,
        ),
      );
      setUpgradeDemoCount((demoPayments || []).length);
    })();
    return () => {
      cancelled = true;
    };
  }, [showUpgradeDialog, learner?.id]);

  const upgradeCoursePrice = Math.round(Number(upgradeCustomPrice) || 0);
  const upgradeFinalAmount = Math.max(
    0,
    upgradeCoursePrice - upgradeDemoCredit,
  );
  const upgradeCourseDuration =
    PREDEFINED_COURSES.find((c) => c.id === upgradeSelectedCourse)?.duration ??
    0;
  // Completed demos (1 hr each) count as the course's first lessons on every
  // upgrade target, not just Beginner: the demo's price is deducted from the
  // course price below (upgradeFinalAmount), so its hour has to come off the
  // course too — otherwise the learner pays for N hours and drives N+1.
  // Clamped to leave at least one hour on short specialty courses.
  const upgradeDemoLessonOffset = demoLessonOffsetFor(
    upgradeCourseDuration,
    upgradeDemoCount,
  );
  const upgradeLessonCount = Math.max(
    1,
    upgradeCourseDuration - upgradeDemoLessonOffset,
  );

  // Payment plan split. Both installments are derived from the balance AFTER
  // the demo credit, so ops never has to do that arithmetic by hand.
  const upgradeIsInstallment = upgradePaymentType === "installment";
  // Empty means "not edited" — fall back to half. A typed 0 stays 0 so the
  // submit guard below can reject it, rather than silently becoming half.
  const upgradeInstallment1Raw =
    upgradeInstallment1 === ""
      ? Math.round(upgradeFinalAmount / 2)
      : Math.round(Number(upgradeInstallment1) || 0);
  const upgradeInstallment1Amount = upgradeIsInstallment
    ? Math.max(0, Math.min(upgradeFinalAmount, upgradeInstallment1Raw))
    : upgradeFinalAmount;
  const upgradeInstallment2Amount = upgradeIsInstallment
    ? upgradeFinalAmount - upgradeInstallment1Amount
    : 0;
  // What the payment link actually charges now.
  const upgradeLinkAmount = upgradeIsInstallment
    ? upgradeInstallment1Amount
    : upgradeFinalAmount;

  // Lessons unlocked up front. A half-paid enrollment holds back the last two
  // hours until the balance clears (same rule as the payment backends'
  // getHalfPaymentLessons); completePayment recomputes this on payment anyway.
  const upgradeUnlockedLessons = (() => {
    const count = upgradeIsInstallment
      ? upgradeLessonCount <= 2
        ? 1
        : upgradeLessonCount - 2
      : upgradeLessonCount;
    return Array.from(
      { length: count },
      (_, i) => upgradeDemoLessonOffset + i + 1,
    );
  })();

  const handleUpgradeToCourse = async () => {
    if (!upgradeSelectedCourse || !learner) return;
    const course = PREDEFINED_COURSES.find(
      (c) => c.id === upgradeSelectedCourse,
    );
    if (!course) return;
    if (upgradeCoursePrice <= 0) {
      toast({
        title: "Invalid price",
        description: "Enter a course price greater than 0.",
        variant: "destructive",
      });
      return;
    }

    try {
      setIsUpgrading(true);

      // Create new enrollment for the selected course. Storing the negotiated
      // amount (course price minus demo credit) is what makes both the payment
      // page and the payment backends charge/validate this exact figure —
      // without it they fall back to the course list price.
      const { error: enrollError } = await supabase.from("enrollment").insert({
        learner_id: learner.id,
        course_id: course.id,
        status: "pending",
        payment_status: "pending",
        // "installment" (not "first_half") matches what the new-learner course
        // form stores; PaymentPage treats any non-"full" mode as installment.
        installment_mode: upgradeIsInstallment ? "installment" : "full",
        // Always the FULL balance, never the first installment — the payment
        // page derives each installment from this and expectedAmountFor()
        // validates against it.
        amount: upgradeFinalAmount,
        installment1_amount: upgradeIsInstallment
          ? upgradeInstallment1Amount
          : null,
        installment2_amount: upgradeIsInstallment
          ? upgradeInstallment2Amount
          : null,
        // Demo hours already delivered count as the course's first lessons, so
        // unlock only the remaining ones (e.g. 2..10 after 1 demo).
        unlocked_lessons: upgradeUnlockedLessons,
        progress: { type: "course", total_hours: upgradeLessonCount },
      });
      if (enrollError) throw enrollError;

      // Mark demo enrollment as completed
      const { error: demoError } = await supabase
        .from("enrollment")
        .update({ status: "completed" })
        .eq("learner_id", learner.id)
        .is("course_id", null);
      if (demoError)
        console.error("Failed to close demo enrollment:", demoError);

      // Send payment link via WhatsApp. Pre-enrolled course is the latest
      // enrollment for this learner, so PaymentPage will auto-prefill via
      // the existing enrollment lookup (no need for a type param here).
      const paymentLink = `https://inlane-web-app.vercel.app/payment?phone=${learner.phone}`;
      await supabase.functions.invoke("send-message", {
        body: {
          message_type: "PAYMENT_LINK",
          learner_id: learner.id,
          payment_link: paymentLink,
          course_name: course.name,
          // Charge the first installment only when a plan was chosen — the
          // learner is told what this link actually collects.
          payment_amount: upgradeLinkAmount,
          duration: upgradeLessonCount,
        },
      });

      setShowUpgradeDialog(false);
      setUpgradeSelectedCourse("");
      setUpgradeCustomPrice("");
      setUpgradePaymentType("full");
      setUpgradeInstallment1("");
      await syncData();
      toast({
        title: "Upgrade Initiated",
        description: `${learner.name} enrolled in ${course.name} — ${upgradeLessonCount} lesson${upgradeLessonCount === 1 ? "" : "s"} at ₹${upgradeCoursePrice}. Demo credit ₹${upgradeDemoCredit} applied — payment link sent for ₹${upgradeLinkAmount}${
          upgradeIsInstallment
            ? ` (1st of 2; ₹${upgradeInstallment2Amount} due later)`
            : ""
        }.`,
      });
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setIsUpgrading(false);
    }
  };

  const topupAssignedHours = topupSlots.reduce((sum, s) => sum + s.duration, 0);
  const topupRemainingClasses = topupTotalClasses - topupAssignedHours;

  const handleTopupSubmit = async () => {
    if (!learner) return;
    // For demo learners, course_id is null — that's valid
    const courseId = learner?.schedules?.[0]?.course_id ?? null;

    // Validate total hours match
    if (topupRemainingClasses !== 0) {
      toast({
        title: "Error",
        description: `Total hours across slots must equal ${topupTotalClasses} classes. Currently ${topupAssignedHours} hour(s) assigned.`,
        variant: "destructive",
      });
      return;
    }

    // Validate all slots have required fields
    for (const slot of topupSlots) {
      if (!slot.date || !slot.start_time || !slot.instructor_id) {
        toast({
          title: "Error",
          description: "Please fill all fields for each slot.",
          variant: "destructive",
        });
        return;
      }
    }

    if (!isDemo && !topupLessonId) {
      toast({
        title: "Error",
        description: "Please select a lesson for this topup.",
        variant: "destructive",
      });
      return;
    }

    try {
      setIsProcessing(true);

      // Demo guard: if the learner already paid for their demo, ops should
      // schedule via the New Schedule tab — not re-bill them here. The
      // payment-link send + pending_payment status below would charge again.
      if (isDemo) {
        const { data: paidDemo } = await supabase
          .from("enrollment")
          .select("id")
          .eq("learner_id", learner.id)
          .is("course_id", null)
          .in("payment_status", ["full_paid", "half_paid", "paid"])
          .limit(1)
          .maybeSingle();
        if (paidDemo) {
          toast({
            title: "Demo already paid",
            description:
              "This demo learner has already paid. Schedule them from the New Schedule tab instead — using this flow would send another payment link.",
            variant: "destructive",
          });
          return;
        }
      }

      // Conflict check per instructor+date
      const instructorDates = new Map<string, Set<string>>();
      for (const slot of topupSlots) {
        if (!instructorDates.has(slot.instructor_id)) {
          instructorDates.set(slot.instructor_id, new Set());
        }
        instructorDates.get(slot.instructor_id)!.add(slot.date);
      }

      const conflictResults = await Promise.all(
        Array.from(instructorDates).map(([instructorId, dates]) =>
          supabase
            .from("Schedule")
            .select(
              "id, date, start_time, end_time, status, instructor_id, Learner(name)",
            )
            .eq("instructor_id", instructorId)
            .in("date", Array.from(dates))
            .not("isTentative", "eq", true),
        ),
      );

      const allExisting: any[] = [];
      for (const result of conflictResults) {
        if (!result.error && result.data) {
          allExisting.push(
            ...result.data.filter((row) => blocksInstructorSlot(row.status)),
          );
        }
      }

      const conflicts: string[] = [];
      for (const slot of topupSlots) {
        for (const existing of allExisting) {
          if (
            existing.instructor_id !== slot.instructor_id ||
            existing.date !== slot.date
          )
            continue;
          if (
            (slot.start_time >= existing.start_time &&
              slot.start_time < existing.end_time) ||
            (slot.end_time > existing.start_time &&
              slot.end_time <= existing.end_time) ||
            (slot.start_time <= existing.start_time &&
              slot.end_time >= existing.end_time)
          ) {
            const learnerName = (existing.Learner as any)?.name || "Unknown";
            conflicts.push(
              `Instructor already booked on ${slot.date} at ${existing.start_time} for ${learnerName}`,
            );
          }
        }
      }

      if (conflicts.length > 0) {
        toast({
          title: "Scheduling Conflict",
          description: conflicts.join("\n"),
          variant: "destructive",
        });
        return;
      }

      // Insert topup schedule records
      // All topups require ₹599 payment first
      const scheduleStatus = "pending_payment";
      const records = topupSlots.map((slot) => ({
        learner_id: learner.id,
        course_id: courseId,
        lesson_id: isDemo ? null : topupLessonId || null,
        instructor_id: slot.instructor_id,
        date: slot.date,
        start_time: slot.start_time,
        end_time: slot.end_time,
        enabled: true,
        status: scheduleStatus,
        otp: generateRandomOTP(),
        otp_end: generateRandomOTP(),
      }));

      const { error } = await supabase.from("Schedule").insert(records);
      if (error) throw error;

      // Send payment link to learner. Demo uses ?type=demo (1hr @ ₹599);
      // topup uses ?type=topup&hours=N so PaymentPage prefills the right flow.
      // Use topupTotalClasses (admin-selected count) as the canonical number of
      // classes/hours for payment calculation and WhatsApp message.
      const totalHours = topupTotalClasses;
      // Calculate the correct payment amount:
      // - Demo: ₹1 (fixed)
      // - Topup: perLessonCost × totalClasses (admin-editable)
      const paymentAmount = isDemo ? 1 : topupPerLessonCost * topupTotalClasses;
      if (learner.phone) {
        const paymentLink = isDemo
          ? `https://inlane-web-app.vercel.app/payment?phone=${learner.phone}&type=demo`
          : `https://inlane-web-app.vercel.app/payment?phone=${learner.phone}&type=topup&hours=${topupTotalClasses}&amount=${paymentAmount}`;
        try {
          await supabase.functions.invoke("send-message", {
            body: {
              message_type: "PAYMENT_LINK",
              learner_id: learner.id,
              payment_link: paymentLink,
              course_name: isDemo ? "Demo Lesson" : "Topup Classes",
              payment_amount: paymentAmount,
              duration: totalHours,
            },
          });
        } catch (e) {
          console.error("Failed to send payment link:", e);
        }
      }

      setIsTopupDialogOpen(false);
      await syncData();
      // syncData refreshes only this manager's local view of the learner;
      // the Active Learners list in the parent uses its own useQuery, so
      // invalidate it here too. Otherwise the new topup/demo schedule
      // wouldn't appear under the learner's card until the cache expired.
      queryClient.invalidateQueries({ queryKey: ["activeLearners-infinite"] });
      toast({
        title: isDemo ? "Demo Scheduled" : "Topup Added",
        description: `${topupTotalClasses} class(es) scheduled. Payment link (₹${paymentAmount}) sent to ${learner.name}.`,
      });
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div className="space-y-2 md:col-span-2">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between p-3">
          <CardTitle className="text-sm">
            {isLoading
              ? "Updating..."
              : `${learner?.name ?? "Learner"}'s Schedule`}
          </CardTitle>
          {(learner?.schedules?.length > 0 || (isDemo && learner)) && (
            <div className="flex gap-2">
              {pendingNotification && (
                <Button
                  size="sm"
                  className="bg-green-600 text-white hover:bg-green-700"
                  disabled={isSendingNotification}
                  onClick={async () => {
                    setIsSendingNotification(true);
                    try {
                      await supabase.functions.invoke("send-message", {
                        body: {
                          message_type:
                            "WEBAPP_RESCHEDULE_DONE_CHECK_NEW_SCHEDULE",
                          learner_id: learner.id,
                        },
                      });
                      setPendingNotification(false);
                      toast({
                        title: "Notification Sent",
                        description: `Reschedule notification sent to ${learner.name}`,
                      });
                    } catch (err: any) {
                      toast({
                        title: "Error",
                        description:
                          err.message || "Failed to send notification",
                        variant: "destructive",
                      });
                    } finally {
                      setIsSendingNotification(false);
                    }
                  }}
                >
                  {isSendingNotification
                    ? "Sending..."
                    : "Send Reschedule Notification"}
                </Button>
              )}
              {learner?.schedules?.some(
                (s: any) =>
                  s.status === "booked" &&
                  s.date >= format(new Date(), "yyyy-MM-dd"),
              ) && (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-amber-400 bg-amber-50 text-amber-700 hover:bg-amber-100"
                  onClick={() => {
                    setPauseType("all");
                    setPauseReason("payment");
                    setLessonStatusAction("pause");
                    setPauseNotes("");
                    setIsPauseDialogOpen(true);
                  }}
                >
                  Pause Class
                </Button>
              )}
              {learner?.schedules?.some(
                (s: any) =>
                  s.status === "paused" &&
                  s.date >= format(new Date(), "yyyy-MM-dd"),
              ) && (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-green-400 bg-green-50 text-green-700 hover:bg-green-100"
                  disabled={isProcessing}
                  onClick={() => onPauseResumeAll("resume")}
                >
                  Resume Class
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                className="border-blue-400 bg-blue-50 text-blue-700 hover:bg-blue-100"
                disabled={isProcessing}
                onClick={() => {
                  setTopupTotalClasses(1);
                  setTopupSlots([
                    {
                      date: "",
                      start_time: "",
                      end_time: "",
                      duration: 1,
                      instructor_id: "",
                    },
                  ]);
                  setTopupLessonId("");
                  setTopupPerLessonCost(599); // Reset to default when opening dialog
                  setIsTopupDialogOpen(true);
                }}
              >
                {isDemo ? "Schedule Demo" : "+ Topup"}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="border-indigo-400 bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
                onClick={() => setShowAnalytics(true)}
              >
                Analytics
              </Button>
              {isDemo && (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-green-500 bg-green-50 text-green-700 hover:bg-green-100"
                  onClick={() => setShowUpgradeDialog(true)}
                >
                  Upgrade to Course
                </Button>
              )}
            </div>
          )}
        </CardHeader>
        <CardContent className="p-3 pt-0">
          <div className="space-y-2">
            {loadError ? (
              <div
                role="alert"
                className="rounded-md bg-red-50 p-4 text-red-700"
              >
                <p>{loadError}</p>
                <Button
                  type="button"
                  variant="outline"
                  className="mt-2"
                  onClick={() => void syncData()}
                >
                  Retry schedules
                </Button>
              </div>
            ) : learner?.schedules?.length > 0 ? (
              [...learner.schedules]
                .sort(
                  (a, b) =>
                    new Date(`${a.date}T${a.start_time ?? "00:00"}`).getTime() -
                    new Date(`${b.date}T${b.start_time ?? "00:00"}`).getTime(),
                )
                .map((schedule) => (
                  <div
                    key={schedule.id}
                    className={`flex items-center justify-between rounded-md border p-2 ${
                      schedule.status === "paused"
                        ? "border-rose-300 bg-rose-50 hover:bg-rose-100"
                        : schedule.status === "unassigned"
                          ? "border-teal-300 bg-teal-50 hover:bg-teal-100"
                          : "hover:bg-gray-50"
                    }`}
                  >
                    <div className="space-y-0.5">
                      <div className="text-xs font-medium md:text-sm">
                        Lesson {schedule.Lesson?.number ?? "N/A"}
                        {schedule.Lesson?.endNumber
                          ? ` & ${schedule.Lesson.endNumber}`
                          : ""}{" "}
                        — {schedule.date ?? "N/A"}
                      </div>
                      <div className="text-xs text-gray-500 md:text-sm">
                        {schedule.start_time?.substring(0, 5) ?? "N/A"} -{" "}
                        {schedule.end_time?.substring(0, 5) ?? "N/A"}
                        <span className="mx-2">|</span>
                        {schedule.status === "unassigned"
                          ? `Previous instructor: ${schedule.Instructor?.name ?? "Unassigned"}`
                          : `Instructor: ${schedule.Instructor?.name ?? "Unassigned"}`}
                      </div>
                      <div className="flex items-center gap-1.5 text-xs font-medium uppercase text-gray-600">
                        Status: {schedule.status ?? "N/A"}
                        {schedule.status === "topup" && (
                          <span className="rounded bg-purple-100 px-1.5 py-0.5 text-[10px] font-semibold normal-case text-purple-700">
                            Topup
                          </span>
                        )}
                        {schedule.status === "pending_payment" && (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold normal-case text-amber-700">
                            Awaiting Payment
                          </span>
                        )}
                        {schedule.status === "paused" && (
                          <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold normal-case text-rose-700">
                            Paused
                          </span>
                        )}
                        {schedule.status === "unassigned" && (
                          <span className="rounded bg-teal-100 px-1.5 py-0.5 text-[10px] font-semibold normal-case text-teal-800">
                            Unassigned · slot available
                          </span>
                        )}
                      </div>
                      {schedule.status === "unassigned" &&
                        (schedule.pause_notes || schedule.pause_reason) && (
                          <div className="text-xs text-teal-900">
                            Reason:{" "}
                            {schedule.pause_reason === "payment"
                              ? "Due to Payment"
                              : schedule.pause_notes || schedule.pause_reason}
                          </div>
                        )}
                    </div>

                    {schedule.status === "pending_payment" ? (
                      <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-700">
                        Payment Pending
                      </span>
                    ) : (
                      <div className="flex items-center gap-2">
                        {schedule.status === "completed" &&
                          (schedule.started_at && schedule.ended_at ? (
                            <>
                              <span className="rounded-full bg-green-100 px-3 py-1 text-xs font-semibold text-green-700">
                                OTP Verified
                              </span>
                              <button
                                className="rounded-full bg-blue-50 px-2 py-1 text-[10px] font-medium text-blue-600 hover:bg-blue-100"
                                onClick={() => {
                                  setRouteMapScheduleId(schedule.id);
                                  setRouteMapLabel(
                                    `Lesson ${schedule.Lesson?.number ?? ""}`,
                                  );
                                }}
                              >
                                View Route
                              </button>
                            </>
                          ) : (
                            <span className="rounded-full bg-orange-100 px-3 py-1 text-xs font-semibold text-orange-700">
                              Manually Done
                            </span>
                          ))}
                        {schedule.status !== "missed" && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={isProcessing}
                              >
                                Actions
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              {!["completed", "missed", "unassigned"].includes(
                                schedule.status ?? "",
                              ) && (
                                <DropdownMenuItem
                                  onClick={() => {
                                    if (
                                      window.confirm(
                                        "This will mark the lesson as completed WITHOUT OTP verification. It will NOT count for instructor payout. Continue?",
                                      )
                                    ) {
                                      onUpdateStatus(schedule.id, "completed");
                                    }
                                  }}
                                >
                                  Mark as Completed
                                </DropdownMenuItem>
                              )}
                              {schedule.status === "completed" && (
                                <DropdownMenuItem
                                  onClick={() => {
                                    if (
                                      window.confirm(
                                        "Revert this lesson back to Booked? Any OTP/verification data will remain but the lesson will no longer count as completed.",
                                      )
                                    ) {
                                      onUpdateStatus(schedule.id, "booked");
                                    }
                                  }}
                                >
                                  Revert to Booked
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuItem
                                onClick={() => {
                                  setSelectedSchedule(schedule);
                                  setSelectedInstructorId(
                                    schedule.instructor_id,
                                  );
                                  const clickedNumber =
                                    schedule.Lesson?.number ?? null;
                                  setInstructorChangeFromLesson(clickedNumber);
                                  setInstructorChangeToLesson(clickedNumber);
                                  setIsInstructorChangeModalOpen(true);
                                }}
                              >
                                Change Instructor
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => {
                                  setSelectedSchedule({ ...schedule });
                                  setIsRescheduleModalOpen(true);
                                }}
                              >
                                {schedule.status === "unassigned"
                                  ? "Assign Lesson"
                                  : "Reschedule"}
                              </DropdownMenuItem>
                              {!["completed", "missed", "unassigned"].includes(
                                schedule.status ?? "",
                              ) &&
                                (schedule.status === "paused" ? (
                                  <DropdownMenuItem
                                    onClick={() =>
                                      onUpdateStatus(schedule.id, "booked")
                                    }
                                  >
                                    Resume Lesson
                                  </DropdownMenuItem>
                                ) : (
                                  <DropdownMenuItem
                                    onClick={() => {
                                      setSelectedSchedule(schedule);
                                      setPauseReason("payment");
                                      setPauseType("single");
                                      setLessonStatusAction("pause");
                                      setPauseNotes("");
                                      setIsPauseDialogOpen(true);
                                    }}
                                  >
                                    Pause Lesson
                                  </DropdownMenuItem>
                                ))}
                              {!["completed", "missed", "unassigned"].includes(
                                schedule.status ?? "",
                              ) && (
                                <DropdownMenuItem
                                  onClick={() => {
                                    setSelectedSchedule(schedule);
                                    setPauseReason("payment");
                                    setPauseType("single");
                                    setLessonStatusAction("unassign");
                                    setPauseNotes("");
                                    setIsPauseDialogOpen(true);
                                  }}
                                >
                                  Unassign Lesson
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </div>
                    )}
                  </div>
                ))
            ) : isDemo && !isLoading ? (
              <div className="flex flex-col items-center gap-4 py-10 text-center">
                <div className="rounded-full bg-purple-100 p-3">
                  <Users size={24} className="text-purple-600" />
                </div>
                <p className="text-sm font-medium text-purple-700">
                  Demo Learner — No lesson scheduled yet
                </p>
                <p className="text-xs text-gray-500">
                  Use the Topup button above to schedule the demo lesson
                </p>
              </div>
            ) : (
              <div className="py-10 text-center text-gray-500">
                {isLoading ? "Fetching data..." : "No records found."}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Instructor Dialog */}
      <Dialog
        open={isInstructorChangeModalOpen}
        onOpenChange={setIsInstructorChangeModalOpen}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Change Instructor</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <Select
              value={selectedInstructorId}
              onValueChange={setSelectedInstructorId}
            >
              <SelectTrigger>
                <SelectValue placeholder="Select Instructor" />
              </SelectTrigger>
              <SelectContent>
                {instructorData
                  ?.filter((ins) => ins.enabled !== false)
                  .map((ins) => (
                    <SelectItem
                      key={ins.id_instructor}
                      value={ins.id_instructor}
                    >
                      {ins.name}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
            <div className="space-y-2 rounded-md border p-3">
              <div className="text-xs font-medium uppercase tracking-wide text-gray-500">
                Apply to lesson range
              </div>
              <div className="flex items-center gap-2 text-sm">
                <span className="text-gray-600">From #</span>
                <Input
                  type="number"
                  min={1}
                  className="h-8 w-20"
                  value={instructorChangeFromLesson ?? ""}
                  onChange={(e) =>
                    setInstructorChangeFromLesson(
                      e.target.value === "" ? null : parseInt(e.target.value),
                    )
                  }
                />
                <span className="text-gray-600">to #</span>
                <Input
                  type="number"
                  min={1}
                  className="h-8 w-20"
                  value={instructorChangeToLesson ?? ""}
                  onChange={(e) =>
                    setInstructorChangeToLesson(
                      e.target.value === "" ? null : parseInt(e.target.value),
                    )
                  }
                />
                <Button
                  variant="outline"
                  size="sm"
                  className="ml-auto h-8 text-xs"
                  onClick={() => {
                    const maxNumber = (learner?.schedules ?? []).reduce(
                      (max: number, s: any) => {
                        const n = s.Lesson?.endNumber ?? s.Lesson?.number ?? 0;
                        return n > max ? n : max;
                      },
                      0,
                    );
                    if (maxNumber > 0) {
                      setInstructorChangeToLesson(maxNumber);
                    }
                  }}
                >
                  All remaining
                </Button>
              </div>
              <p className="text-[11px] text-gray-500">
                Leave both equal to change just one lesson. Lesson numbers stay
                the same after the change.
              </p>
            </div>
            <ScheduleChangeReason
              value={changeReason}
              onChange={setChangeReason}
              reassignment
            />
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => setIsInstructorChangeModalOpen(false)}
              >
                Cancel
              </Button>
              <Button onClick={onSaveInstructor} disabled={isProcessing}>
                Confirm
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Reschedule Dialog - EXACT structure provided */}
      <Dialog
        open={isRescheduleModalOpen}
        onOpenChange={(open) => {
          if (!isProcessing) {
            setIsRescheduleModalOpen(open);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {selectedSchedule?.status === "unassigned"
                ? "Assign Lesson"
                : "Reschedule Lesson"}
            </DialogTitle>
            <DialogDescription>
              {selectedSchedule?.status === "unassigned"
                ? "The previous instructor and time are prefilled. Keep them to reclaim the original slot if it is still available, or choose another time."
                : "Set reschedule date and time"}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {selectedSchedule && (
              <div className="space-y-4">
                {/* Date Field */}
                <div className="flex items-center gap-2">
                  <label className="block text-sm font-medium text-gray-700">
                    Date
                  </label>
                  <input
                    type="date"
                    value={selectedSchedule.date || ""}
                    onChange={(e) =>
                      setSelectedSchedule((prev: any) => ({
                        ...prev,
                        date: e.target.value,
                      }))
                    }
                    className="mt-1 block h-10 w-full rounded-md border-gray-300 shadow-sm focus:border-indigo-500 focus:ring-indigo-500"
                  />
                </div>

                <div className="flex items-center gap-8">
                  {/* Start Time Field */}
                  <div className="flex flex-col">
                    <label className="mb-1 block text-sm font-medium text-gray-700">
                      Start Time
                    </label>
                    <Select
                      value={selectedSchedule.start_time || ""}
                      onValueChange={(value) => {
                        const startTime = value;
                        const [hours, minutes] = startTime
                          .split(":")
                          .map(Number);

                        // Preserve original duration (calculate from existing start/end)
                        const [oldStartH, oldStartM] = (
                          selectedSchedule.start_time || "00:00:00"
                        )
                          .split(":")
                          .map(Number);
                        const [oldEndH, oldEndM] = (
                          selectedSchedule.end_time || "01:00:00"
                        )
                          .split(":")
                          .map(Number);
                        const durationMinutes =
                          oldEndH * 60 + oldEndM - (oldStartH * 60 + oldStartM);
                        const durHours = Math.max(
                          1,
                          Math.round(durationMinutes / 60),
                        );

                        const endHours = (hours + durHours) % 24;
                        const endTime = `${endHours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}:00`;

                        setSelectedSchedule((prev: any) => ({
                          ...prev,
                          start_time: startTime,
                          end_time: endTime,
                        }));
                      }}
                    >
                      <SelectTrigger className="w-[140px]">
                        <SelectValue placeholder="Start" />
                      </SelectTrigger>
                      <SelectContent>
                        {Array.from({ length: 24 }).map((_, hour) =>
                          [0, 30].map((minute) => {
                            const val = `${hour.toString().padStart(2, "0")}:${minute.toString().padStart(2, "0")}:00`;
                            return (
                              <SelectItem key={`start-${val}`} value={val}>
                                {val.substring(0, 5)}
                              </SelectItem>
                            );
                          }),
                        )}
                      </SelectContent>
                    </Select>
                  </div>

                  <span className="mt-6 text-gray-500">to</span>

                  {/* End Time Field (Filtered) */}
                  <div className="flex flex-col">
                    <label className="mb-1 block text-sm font-medium text-gray-700">
                      End Time
                    </label>
                    <Select
                      value={selectedSchedule.end_time || ""}
                      onValueChange={(value) =>
                        setSelectedSchedule((prev: any) => ({
                          ...prev,
                          end_time: value,
                        }))
                      }
                    >
                      <SelectTrigger className="w-[140px]">
                        <SelectValue placeholder="End" />
                      </SelectTrigger>
                      <SelectContent>
                        {Array.from({ length: 24 }).map((_, hour) =>
                          [0, 30].map((minute) => {
                            const val = `${hour.toString().padStart(2, "0")}:${minute.toString().padStart(2, "0")}:00`;

                            const isPastStart = selectedSchedule.start_time
                              ? val > selectedSchedule.start_time
                              : true;

                            if (!isPastStart) return null;

                            return (
                              <SelectItem key={`end-${val}`} value={val}>
                                {val.substring(0, 5)}
                              </SelectItem>
                            );
                          }),
                        )}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {rescheduleSlotHasPassed && (
                  <div
                    data-testid="reschedule-past-notice"
                    className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
                  >
                    <p className="font-medium">This time has already passed.</p>
                    {canRecordAsHeld ? (
                      <>
                        <p className="mt-1">
                          A class can&apos;t be rescheduled into the past. If it
                          already took place, record it as completed on this
                          date and time. It will show as &quot;Manually
                          Done&quot; (no OTP, no instructor payout).
                        </p>
                        <label className="mt-2 flex items-start gap-2 font-medium">
                          <input
                            type="checkbox"
                            data-testid="reschedule-record-as-held"
                            className="mt-1"
                            checked={recordAsHeld}
                            onChange={(e) => setRecordAsHeld(e.target.checked)}
                          />
                          <span>
                            This class already took place. Record it as
                            completed.
                          </span>
                        </label>
                      </>
                    ) : (
                      <p className="mt-1">Pick a future date and time.</p>
                    )}
                  </div>
                )}

                <ScheduleChangeReason
                  value={changeReason}
                  onChange={setChangeReason}
                />
                {selectedSchedule.status === "unassigned" && (
                  <p className="rounded-md border border-teal-200 bg-teal-50 p-3 text-sm text-teal-900">
                    Saving restores this lesson to Booked and clears its
                    unassignment reason. The slot must still be available.
                  </p>
                )}
                <div className="flex justify-end gap-2 pt-4">
                  <Button
                    variant="outline"
                    onClick={() => setIsRescheduleModalOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={handleRescheduleSubmit}
                    disabled={
                      isProcessing ||
                      (rescheduleSlotHasPassed &&
                        !(canRecordAsHeld && recordAsHeld))
                    }
                  >
                    {isProcessing
                      ? "Saving..."
                      : rescheduleSlotHasPassed
                        ? "Record as completed"
                        : selectedSchedule.status === "unassigned"
                          ? "Assign Lesson"
                          : "Save Changes"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
      {/* Pause Lesson Dialog */}
      <Dialog open={isPauseDialogOpen} onOpenChange={setIsPauseDialogOpen}>
        <DialogContent className="sm:max-w-md [&>button]:rounded-md [&>button]:border [&>button]:border-green-500 [&>button]:hover:bg-green-50">
          <DialogHeader>
            <DialogTitle>
              {lessonStatusAction === "unassign"
                ? "Unassign Lesson"
                : "Pause Lesson"}
            </DialogTitle>
            <DialogDescription>
              {lessonStatusAction === "unassign"
                ? "The lesson will remain on the learner’s schedule, while the instructor’s slot becomes available for another booking. Select a reason."
                : "Select a reason for pausing this lesson."}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="space-y-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="radio"
                  name="pauseReason"
                  value="payment"
                  checked={pauseReason === "payment"}
                  onChange={() => {
                    setPauseReason("payment");
                    setPauseNotes("");
                  }}
                />
                Due to Payment
              </label>

              <label className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="radio"
                  name="pauseReason"
                  value="other"
                  checked={pauseReason === "other"}
                  onChange={() => setPauseReason("other")}
                />
                Other Reason
              </label>
            </div>

            {pauseReason === "other" && (
              <div className="space-y-2">
                <label className="text-sm font-medium text-gray-700">
                  Reason
                </label>

                <textarea
                  value={pauseNotes}
                  onChange={(e) => setPauseNotes(e.target.value)}
                  placeholder={
                    lessonStatusAction === "unassign"
                      ? "Enter reason for unassigning lesson"
                      : "Enter reason for pausing lesson"
                  }
                  className="min-h-[90px] w-full rounded-md border border-gray-300 p-3 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                />
              </div>
            )}

            <div className="flex justify-end gap-2 pt-3">
              <Button
                variant="outline"
                onClick={() => setIsPauseDialogOpen(false)}
              >
                Cancel
              </Button>

              <Button
                disabled={pauseReason === "other" && pauseNotes.trim() === ""}
                onClick={() => {
                  if (lessonStatusAction === "unassign") {
                    if (!selectedSchedule) return;
                    onUpdateStatus(
                      selectedSchedule.id,
                      "unassigned",
                      pauseReason,
                      pauseNotes,
                    );
                  } else if (pauseType === "single") {
                    if (!selectedSchedule) return;

                    onUpdateStatus(
                      selectedSchedule.id,
                      "paused",
                      pauseReason,
                      pauseNotes,
                    );
                  } else {
                    onPauseResumeAll("pause", pauseReason, pauseNotes);
                  }

                  setIsPauseDialogOpen(false);
                }}
              >
                {lessonStatusAction === "unassign"
                  ? "Unassign Lesson"
                  : "Pause"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      {/* Topup Dialog */}
      <Dialog
        open={isTopupDialogOpen}
        onOpenChange={(open) => {
          if (!isProcessing) setIsTopupDialogOpen(open);
        }}
      >
        <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {isDemo ? "Schedule Demo Lesson" : "Add Topup Lessons"}
            </DialogTitle>
            <DialogDescription>
              {isDemo
                ? `Schedule the demo lesson for ${learner?.name} (1 hour)`
                : `Schedule extra classes for ${learner?.name}. Each class = 1 hour. A 2hr slot counts as 2 classes.`}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {/* Total classes selector — hidden for demo (always 1) */}
            {!isDemo && (
              <div className="flex items-center gap-3">
                <label className="text-sm font-medium text-gray-700">
                  Total classes to add:
                </label>
                <Select
                  value={String(topupTotalClasses)}
                  onValueChange={(v) => {
                    const count = Number(v);
                    setTopupTotalClasses(count);
                    setTopupSlots([
                      {
                        date: "",
                        start_time: "",
                        end_time: "",
                        duration: 1,
                        instructor_id: "",
                      },
                    ]);
                  }}
                >
                  <SelectTrigger className="w-[80px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                      <SelectItem key={n} value={String(n)}>
                        {n}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {/* Per-lesson cost — hidden for demo */}
            {!isDemo && (
              <div className="space-y-2">
                <div className="flex items-center gap-3">
                  <label className="text-sm font-medium text-gray-700">
                    Per lesson cost (₹):
                  </label>
                  <Input
                    type="number"
                    min="1"
                    step="1"
                    value={topupPerLessonCost}
                    onChange={(e) =>
                      setTopupPerLessonCost(
                        Math.max(1, Number(e.target.value) || 0),
                      )
                    }
                    className="w-[120px]"
                    disabled={isProcessing}
                  />
                </div>
                <div className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">
                  <span className="font-medium">Total Payment:</span> ₹
                  {topupPerLessonCost * topupTotalClasses}{" "}
                  <span className="text-green-600">
                    ({topupTotalClasses} class
                    {topupTotalClasses > 1 ? "es" : ""} × ₹{topupPerLessonCost})
                  </span>
                </div>
              </div>
            )}

            {/* Lesson allotted to this topup — hidden for demo */}
            {!isDemo && (
              <div className="space-y-1">
                <label className="text-sm font-medium text-gray-700">
                  Lesson
                </label>
                {topupCourseId && COURSES_DATA[topupCourseId] && (
                  <p className="text-xs text-gray-500">
                    {COURSES_DATA[topupCourseId].label} · plan names as shown to
                    the learner
                  </p>
                )}
                <Select
                  value={topupLessonId}
                  onValueChange={setTopupLessonId}
                  disabled={isProcessing || topupLessons.length === 0}
                >
                  <SelectTrigger>
                    <SelectValue
                      placeholder={
                        topupLessons.length === 0
                          ? "No lessons available"
                          : "Select a lesson to allot"
                      }
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {topupLessons.map((l) => {
                      // Prefer the learner-facing lesson-plan name (the same
                      // COURSES_DATA source the learner sees) over the DB's
                      // placeholder description.
                      const planName =
                        (l.number != null && topupCourseId
                          ? COURSES_DATA[topupCourseId]?.lessonsData?.[
                              String(l.number)
                            ]?.description
                          : undefined) ??
                        l.description ??
                        null;
                      return (
                        <SelectItem key={l.id} value={l.id}>
                          Lesson {l.number}
                          {planName ? ` — ${planName}` : ""}
                          {l.duration ? ` (${l.duration}h)` : ""}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
            )}

            {/* Progress indicator — hidden for demo */}
            {!isDemo && (
              <div className="rounded-md bg-gray-50 px-3 py-2 text-sm">
                <span className="font-medium">{topupAssignedHours}</span> of{" "}
                <span className="font-medium">{topupTotalClasses}</span> classes
                assigned
                {topupRemainingClasses > 0 && (
                  <span className="ml-1 text-amber-600">
                    ({topupRemainingClasses} remaining)
                  </span>
                )}
                {topupRemainingClasses === 0 && (
                  <span className="ml-1 text-green-600">(all assigned)</span>
                )}
                {topupRemainingClasses < 0 && (
                  <span className="ml-1 text-red-600">
                    (exceeded by {Math.abs(topupRemainingClasses)})
                  </span>
                )}
              </div>
            )}

            {/* Slots */}
            {topupSlots.map((slot, i) => (
              <div
                key={i}
                className="space-y-3 rounded-md border bg-gray-50 p-3"
              >
                <div className="flex items-center justify-between">
                  <p className="text-sm font-semibold text-gray-700">
                    Slot {i + 1}{" "}
                    <span className="font-normal text-gray-500">
                      ({slot.duration}hr)
                    </span>
                  </p>
                  {topupSlots.length > 1 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 w-6 p-0 text-gray-400 hover:text-red-500"
                      onClick={() =>
                        setTopupSlots((prev) => prev.filter((_, j) => j !== i))
                      }
                    >
                      <X size={14} />
                    </Button>
                  )}
                </div>

                {/* Duration — hidden for demo (always 1hr) */}
                {!isDemo && (
                  <div className="flex items-center gap-2">
                    <label className="w-20 text-sm text-gray-600">
                      Duration
                    </label>
                    <Select
                      value={String(slot.duration)}
                      onValueChange={(value) => {
                        const dur = Number(value);
                        setTopupSlots((prev) =>
                          prev.map((s, j) => {
                            if (j !== i) return s;
                            let endTime = s.end_time;
                            if (s.start_time) {
                              const [h, m] = s.start_time
                                .split(":")
                                .map(Number);
                              const endH = (h + dur) % 24;
                              endTime = `${endH.toString().padStart(2, "0")}:${m.toString().padStart(2, "0")}:00`;
                            }
                            return { ...s, duration: dur, end_time: endTime };
                          }),
                        );
                      }}
                    >
                      <SelectTrigger className="w-[120px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="1">1 Hour</SelectItem>
                        <SelectItem value="2">2 Hours</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}

                {/* Date */}
                <div className="flex items-center gap-2">
                  <label className="w-20 text-sm text-gray-600">Date</label>
                  <input
                    type="date"
                    value={slot.date}
                    min={new Date().toISOString().split("T")[0]}
                    onChange={(e) =>
                      setTopupSlots((prev) =>
                        prev.map((s, j) =>
                          j === i ? { ...s, date: e.target.value } : s,
                        ),
                      )
                    }
                    className="block h-9 flex-1 rounded-md border border-gray-300 px-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-indigo-500"
                  />
                </div>

                {/* Start Time */}
                <div className="flex items-center gap-2">
                  <label className="w-20 text-sm text-gray-600">Time</label>
                  <Select
                    value={slot.start_time}
                    onValueChange={(value) => {
                      const [hours, minutes] = value.split(":").map(Number);
                      const endHours = (hours + slot.duration) % 24;
                      const endTime = `${endHours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}:00`;
                      setTopupSlots((prev) =>
                        prev.map((s, j) =>
                          j === i
                            ? { ...s, start_time: value, end_time: endTime }
                            : s,
                        ),
                      );
                    }}
                  >
                    <SelectTrigger className="w-[120px]">
                      <SelectValue placeholder="Start" />
                    </SelectTrigger>
                    <SelectContent>
                      {Array.from({ length: 24 }).map((_, hour) =>
                        [0, 30].map((minute) => {
                          const val = `${hour.toString().padStart(2, "0")}:${minute.toString().padStart(2, "0")}:00`;
                          return (
                            <SelectItem
                              key={`topup-${i}-start-${val}`}
                              value={val}
                            >
                              {val.substring(0, 5)}
                            </SelectItem>
                          );
                        }),
                      )}
                    </SelectContent>
                  </Select>
                  <span className="text-sm text-gray-500">to</span>
                  <span className="text-sm font-medium text-gray-700">
                    {slot.end_time ? slot.end_time.substring(0, 5) : "--:--"}
                  </span>
                </div>

                {/* Instructor */}
                <div className="flex items-center gap-2">
                  <label className="w-20 text-sm text-gray-600">
                    Instructor
                  </label>
                  <Select
                    value={slot.instructor_id}
                    onValueChange={(value) =>
                      setTopupSlots((prev) =>
                        prev.map((s, j) =>
                          j === i ? { ...s, instructor_id: value } : s,
                        ),
                      )
                    }
                  >
                    <SelectTrigger className="flex-1">
                      <SelectValue placeholder="Select Instructor" />
                    </SelectTrigger>
                    <SelectContent>
                      {[...(instructorData || [])]
                        .filter((ins) => ins.enabled !== false)
                        .sort((a, b) =>
                          (a.name || "").localeCompare(b.name || ""),
                        )
                        .map((ins) => (
                          <SelectItem
                            key={ins.id_instructor}
                            value={ins.id_instructor}
                          >
                            {ins.name}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ))}

            {/* Add slot button — hidden for demo */}
            {!isDemo && topupRemainingClasses > 0 && (
              <Button
                variant="outline"
                size="sm"
                className="w-full border-dashed"
                onClick={() =>
                  setTopupSlots((prev) => [
                    ...prev,
                    {
                      date: "",
                      start_time: "",
                      end_time: "",
                      duration: 1,
                      instructor_id: "",
                    },
                  ])
                }
              >
                + Add Slot
              </Button>
            )}

            <div className="flex justify-end gap-2 pt-4">
              <Button
                variant="outline"
                onClick={() => setIsTopupDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button
                onClick={handleTopupSubmit}
                disabled={isProcessing || topupRemainingClasses !== 0}
              >
                {isProcessing ? "Adding..." : "Add Topup Lessons"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Lesson Route Map Dialog */}
      <LessonRouteMap
        scheduleId={routeMapScheduleId ?? 0}
        open={routeMapScheduleId !== null}
        onClose={() => setRouteMapScheduleId(null)}
        lessonLabel={routeMapLabel}
      />

      {/* Instructor Analytics Dialog — shows for the primary instructor of this learner */}
      {(() => {
        const primaryInstructorId = learner?.schedules?.[0]?.instructor_id;
        const primaryInstructorName =
          learner?.schedules?.[0]?.Instructor?.name ?? "Instructor";
        return primaryInstructorId ? (
          <InstructorAnalytics
            instructorId={primaryInstructorId}
            instructorName={primaryInstructorName}
            open={showAnalytics}
            onClose={() => setShowAnalytics(false)}
          />
        ) : null;
      })()}

      {/* Upgrade to Course Dialog */}
      <Dialog
        open={showUpgradeDialog}
        onOpenChange={(open) => {
          if (!isUpgrading) setShowUpgradeDialog(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Upgrade to Full Course</DialogTitle>
            <DialogDescription>
              Select a course for {learner?.name}. The price is editable for
              discounted deals — the demo amount already paid is deducted and
              the payment link is sent for the balance.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <Select
              value={upgradeSelectedCourse}
              onValueChange={(value) => {
                setUpgradeSelectedCourse(value);
                const listPrice = upgradeCoursePrices[value];
                setUpgradeCustomPrice(listPrice ? String(listPrice) : "");
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder="Select a course" />
              </SelectTrigger>
              <SelectContent>
                {PREDEFINED_COURSES.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name} — {c.duration} hours
                    {upgradeCoursePrices[c.id]
                      ? ` — ₹${upgradeCoursePrices[c.id]}`
                      : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {upgradeSelectedCourse && (
              <div>
                <label
                  htmlFor="upgradePrice"
                  className="mb-1 block text-sm font-medium"
                >
                  Course Price (₹)
                </label>
                <Input
                  id="upgradePrice"
                  type="number"
                  min={1}
                  value={upgradeCustomPrice}
                  onChange={(e) => setUpgradeCustomPrice(e.target.value)}
                  placeholder="e.g. 7000"
                />
                {upgradeCoursePrices[upgradeSelectedCourse] ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    List price ₹{upgradeCoursePrices[upgradeSelectedCourse]} —
                    edit to offer a discounted price.
                  </p>
                ) : null}
              </div>
            )}

            {upgradeSelectedCourse && upgradeFinalAmount > 0 && (
              <div className="space-y-3">
                <div>
                  <label
                    htmlFor="upgradePaymentType"
                    className="mb-1 block text-sm font-medium"
                  >
                    Payment Type
                  </label>
                  <Select
                    value={upgradePaymentType}
                    onValueChange={(value) => {
                      setUpgradePaymentType(value as "full" | "installment");
                      // Reset to the derived half so a stale figure from a
                      // previous price can't carry over.
                      setUpgradeInstallment1("");
                    }}
                  >
                    <SelectTrigger id="upgradePaymentType">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="full">Full Payment</SelectItem>
                      <SelectItem value="installment">
                        Installment (Half now)
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {upgradeIsInstallment && (
                  <div>
                    <label
                      htmlFor="upgradeInstallment1"
                      className="mb-1 block text-sm font-medium"
                    >
                      1st Payment (₹)
                    </label>
                    <Input
                      id="upgradeInstallment1"
                      type="number"
                      min={1}
                      max={upgradeFinalAmount}
                      value={
                        upgradeInstallment1 === ""
                          ? String(upgradeInstallment1Amount)
                          : upgradeInstallment1
                      }
                      onChange={(e) => setUpgradeInstallment1(e.target.value)}
                      onWheel={(e) => e.currentTarget.blur()}
                    />
                    <p className="mt-1 text-xs text-muted-foreground">
                      2nd payment: ₹{upgradeInstallment2Amount} — collected
                      later from the same link.
                    </p>
                  </div>
                )}
              </div>
            )}

            {upgradeSelectedCourse && upgradeCoursePrice > 0 && (
              <div className="space-y-1 rounded-md bg-green-50 p-3 text-sm text-green-700">
                <div className="flex justify-between">
                  <span>Course price</span>
                  <span>₹{upgradeCoursePrice}</span>
                </div>
                <div className="flex justify-between">
                  <span>Demo credit (paid)</span>
                  <span>− ₹{upgradeDemoCredit}</span>
                </div>
                {upgradeDemoLessonOffset > 0 && (
                  <div className="flex justify-between">
                    <span>Lessons</span>
                    <span>
                      {upgradeCourseDuration} − {upgradeDemoLessonOffset} demo ={" "}
                      {upgradeLessonCount}
                    </span>
                  </div>
                )}
                <div className="flex justify-between border-t border-green-200 pt-1">
                  <span>Balance</span>
                  <span>₹{upgradeFinalAmount}</span>
                </div>
                {upgradeIsInstallment && (
                  <div className="flex justify-between">
                    <span>2nd payment (later)</span>
                    <span>₹{upgradeInstallment2Amount}</span>
                  </div>
                )}
                <div className="flex justify-between border-t border-green-200 pt-1 font-medium">
                  <span>Payment link amount</span>
                  <span>₹{upgradeLinkAmount}</span>
                </div>
              </div>
            )}

            {upgradeSelectedCourse &&
              upgradeCoursePrice > 0 &&
              upgradeFinalAmount <= 0 && (
                <div className="rounded-md bg-amber-50 p-3 text-sm text-amber-700">
                  The demo credit covers the whole course price — nothing is
                  left to pay, so a payment link can&apos;t be sent. Increase
                  the price.
                </div>
              )}

            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => setShowUpgradeDialog(false)}
              >
                Cancel
              </Button>
              <Button
                onClick={handleUpgradeToCourse}
                disabled={
                  !upgradeSelectedCourse ||
                  upgradeCoursePrice <= 0 ||
                  upgradeFinalAmount <= 0 ||
                  // A ₹0 or full-balance first installment isn't an
                  // installment plan — it would send a link for nothing or
                  // leave a ₹0 second payment stranded.
                  (upgradeIsInstallment &&
                    (upgradeInstallment1Amount <= 0 ||
                      upgradeInstallment2Amount <= 0)) ||
                  isUpgrading
                }
              >
                {isUpgrading ? "Upgrading..." : "Upgrade & Send Payment Link"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};
