import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2, X } from "lucide-react";
import {
  Fragment,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import NotificationHistoryDialog from "@/components/admin/NotificationHistoryDialog";
import AffectedLearnerReplacementDetail from "@/components/scheduling/AffectedLearnerReplacementDetail";
import AffectedOverviewRow from "@/components/scheduling/AffectedOverviewRow";
import LearnerClassSummary, {
  type SummaryClassRow,
} from "@/components/scheduling/LearnerClassSummary";
import LearnerCustomerDetails, {
  LearnerAvatar,
} from "@/components/scheduling/LearnerCustomerDetails";
import ReallocatedRecordCard from "@/components/scheduling/ReallocatedRecordCard";
import ReallocationAssignmentControls, {
  CHANGE_NOTE_MAX,
} from "@/components/scheduling/ReallocationAssignmentControls";
import {
  type ReallocationDetailHostProps,
  ReallocationDetailOutlet,
  ReallocationLearnerSummary,
} from "@/components/scheduling/ReallocationDetailOutlet";
import { ScheduleChangeReason } from "@/components/scheduling/ScheduleChangeReason";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/context/auth-context";
import { addDaysISO, istTodayISO } from "@/lib/sales-dashboard/validation";
import {
  type ChangeReason,
  scheduleIdentity,
  schedulingQueryKeys,
} from "@/lib/scheduling/operations";
import {
  trainerRequest,
  usesLocalTrainerData,
} from "@/lib/trainer-reallocation/client";
import { canBeAssigned } from "@/lib/trainer-reallocation/instructor-label";
import {
  excludeLearnerConflicts,
  otherLearnerClasses,
} from "@/lib/trainer-reallocation/learner-schedule";
import {
  describeNotificationOutcome,
  normalizeNotificationStates,
  type NotificationStates,
} from "@/lib/trainer-reallocation/notification-state";
import {
  countCoverageLearners,
  countReallocatedRecords,
  coverageViewRows,
  isOpenNoReplacementCase,
  type ReallocatedRecord,
  reallocatedRecords,
} from "@/lib/trainer-reallocation/queue";
import {
  calendarEligibleSlots,
  replacementSlotKey,
  timetableMinute,
} from "@/lib/trainer-reallocation/timetable";
import type {
  CoverageLearner,
  ReplacementSlot,
} from "@/lib/trainer-reallocation/types";

import NoReplacementResolution from "./NoReplacementResolution";
import ReplacementSlots, {
  orderSlots,
  slotLabel as replacementSlotLabel,
} from "./ReplacementSlots";
import {
  isCurrentReplacementActive,
  useReallocationInstructorDetails,
} from "./useReallocationInstructorDetails";
import { useReallocationLearnerSchedule } from "./useReallocationLearnerSchedule";
import { useReallocationTimetable } from "./useReallocationTimetable";
import {
  coverageQueryKey,
  prioritizeReplacementSearch,
  replacementQueryOptions,
  useTrainerCoverage,
} from "./useTrainerCoverage";

export { fetchAffectedLearners } from "./useTrainerCoverage";
const EMPTY_CHANGE: ChangeReason = {
  reasonCode: "",
  responsibleParty: "unknown",
  note: "",
};
export const TRAINER_LEARNER_VIEWS = [
  { value: "affected", label: "Affected Learners" },
  { value: "pending", label: "Reallocation Pending" },
  { value: "reallocated", label: "Reallocated" },
  { value: "no_replacement", label: "No Replacement Found" },
] as const;
export type TrainerLearnerView =
  (typeof TRAINER_LEARNER_VIEWS)[number]["value"];

export interface CoverageVisualization {
  sourceId: string;
  // Queue ownership survives a per-class instructor change/awaiting acceptance.
  queueSourceId: string;
  learner: CoverageLearner | null;
  candidateIds: string[];
  coverageStatus?: "pending" | "reallocated";
}
const without = <T,>(map: Record<number, T>, key: number) =>
  Object.fromEntries(
    Object.entries(map).filter(([id]) => Number(id) !== key),
  ) as Record<number, T>;
export const caseStatusLabel = (status: string) =>
  status === "no_replacement"
    ? "No replacement found"
    : status.replaceAll("_", " ").replace(/^./, (ch) => ch.toUpperCase());

export const slotLabel = (slot: {
  date: string;
  start_time: string | null;
  end_time: string | null;
}) =>
  `${slot.date} · ${slot.start_time?.slice(0, 5) ?? "Unknown"}–${slot.end_time?.slice(0, 5) ?? "Unknown"} IST`;

export default function TrainerReallocationPanel(
  props: Parameters<typeof TrainerReallocationPanelContent>[0],
) {
  const { user } = useAuth();
  if (!user?.id)
    return <p role="alert">Sign in required to view trainer coverage.</p>;
  return <TrainerReallocationPanelContent key={user.id} {...props} />;
}

function TrainerReallocationPanelContent({
  instructorId,
  instructorIds,
  instructorRoster,
  rosterLoading = false,
  rosterError,
  onRetryRoster,
  onSelectInstructor,
  view,
  replacementId,
  onSelectReplacement,
  onVisualization,
  onClose,
  layout = "map",
  detailTarget,
  onDetailOpenChange,
  detailResetKey,
  toolbar,
}: {
  /** Filter / focus controls shown with the list when it lives in the right pane. */
  toolbar?: ReactNode;
  instructorId?: string;
  instructorIds?: readonly string[];
  instructorRoster: readonly { id: string; name: string; status: string }[];
  rosterLoading?: boolean;
  rosterError?: Error | null;
  onRetryRoster?: () => void;
  onSelectInstructor?: (id: string) => void;
  view: TrainerLearnerView;
  replacementId: string | null;
  onSelectReplacement: (id: string | null) => void;
  onVisualization: (state: CoverageVisualization | null) => void;
  /** Not rendered in the "page" layout, which has nothing to close. */
  onClose?: () => void;
  /**
   * "map": the absolutely positioned side panel over the Instructor Zone Map.
   * "page": the same content as an in-flow card inside Schedule Management.
   * "sidebar": compact in-flow content below the Reschedule Requests controls.
   */
  layout?: "map" | "page" | "sidebar";
} & ReallocationDetailHostProps) {
  const { user } = useAuth();
  const [learnerId, setLearnerId] = useState<string | null>(null);
  const [selectedInstructorId, setSelectedInstructorId] = useState<
    string | null
  >(null);
  const [scheduleId, setScheduleId] = useState<number | null>(null);
  const [searchDraft, setSearchDraft] = useState("");
  const [profileLearnerId, setProfileLearnerId] = useState<string | null>(null);
  const learnerSearch = searchDraft.trim().toLowerCase();
  const requestStyle =
    view === "affected" || view === "pending" || view === "no_replacement";
  const keepAffectedList = requestStyle && !!detailTarget;
  // No Replacement Found is a tracking view: learner, class and original
  // instructor details only. Assigning (instructor picker, slots, manual
  // recovery) lives in Reallocation Pending.
  const viewOnly = view === "no_replacement";
  useEffect(() => setSearchDraft(""), [view, instructorId]);
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<{
    subject: string;
    slot: ReplacementSlot;
    change: ChangeReason;
  } | null>(null);
  const [notice, setNotice] = useState("");
  // A request-row click returns the detail pane to the existing request flow.
  useEffect(() => {
    if (requestStyle) {
      setLearnerId(null);
      setScheduleId(null);
      setChoice(null);
      onSelectReplacement(null);
    }
  }, [detailResetKey, requestStyle, onSelectReplacement]);
  const submitting = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const mutation = useMutation({
    retry: false,
    mutationFn: (body: Record<string, unknown>) => {
      return trainerRequest<{ status?: string }>(body);
    },
    onSuccess: async (data) => {
      // Status comes only from refreshed committed audit/Schedule evidence.
      await Promise.all(
        schedulingQueryKeys.map((key) =>
          queryClient.invalidateQueries({ queryKey: [key] }),
        ),
      );
      void queryClient.invalidateQueries({
        queryKey: ["trainer-reallocation-calendar"],
      });
      // A booked slot must never reappear as available (for this or any other
      // still-affected class of the same learner). Clear cached candidate
      // searches outright rather than only marking them stale, so the next
      // search - for this class or a remaining one - is guaranteed fresh from
      // the database's existing double-booking/availability checks.
      void queryClient.resetQueries({ queryKey: ["trainer-replacements"] });
      if (alive.current) {
        setNotice(
          data.status === "awaiting_acceptance"
            ? "Class saved. Existing instructor confirmation is still pending."
            : "Class rescheduled successfully. Coverage has been refreshed from saved records.",
        );
        setChoice(null);
        setLearnerId(null);
        setScheduleId(null);
        onSelectReplacement(null);
      }
    },
    onError: () => {
      void queryClient.resetQueries({ queryKey: ["trainer-replacements"] });
      void queryClient.invalidateQueries({ queryKey: ["trainer-coverage"] });
    },
  });
  const contentRef = useRef<HTMLDivElement>(null);
  const selectedReplacementButtonRef = useRef<HTMLButtonElement>(null);
  const ids = useMemo(
    () => (instructorId ? [instructorId] : (instructorIds ?? [])),
    [instructorId, instructorIds],
  );
  // The map loads/polls the shared queries for all four counts. Observe only
  // this panel's scope without starting another polling/fetch cycle.
  const coverage = useTrainerCoverage(ids, false, user?.id);
  const viewLabel = TRAINER_LEARNER_VIEWS.find((v) => v.value === view)!.label;
  // One filter and one detail implementation for both scopes. Never merge a
  // learner's classes from different original instructors into a single row.
  const queueRows = coverage.rows;
  const actionableLearners = useMemo(
    () => coverageViewRows(queueRows, view),
    [queueRows, view],
  );
  // Presentation only: search the already-qualified section. Membership,
  // counts, selected-class context and replacement queries remain unchanged.
  const matchingLearners = useMemo(
    () =>
      actionableLearners.filter(({ item }) =>
        (item.learner.name ?? "").toLowerCase().includes(learnerSearch),
      ),
    [actionableLearners, learnerSearch],
  );
  const matchingLearnerCount = new Set(
    matchingLearners.map(({ item }) => item.learner.id),
  ).size;
  // Reallocated lists CLASS records (one per reassigned class), not learners.
  const isRecordView = view === "reallocated";
  const records = useMemo(() => reallocatedRecords(queueRows), [queueRows]);
  const matchingRecords = useMemo(
    () =>
      records.filter(({ learner }) =>
        (learner.name ?? "").toLowerCase().includes(learnerSearch),
      ),
    [records, learnerSearch],
  );
  const visibleCount = isRecordView
    ? records.length
    : actionableLearners.length;
  // Manual WhatsApp notification of a reallocated class. Assigning a class never
  // sends; Operations presses Send/Retry on the record. The database refuses a
  // second message to a recipient that was already sent, whatever the browser does.
  const [sendingNotifications, setSendingNotifications] = useState<
    ReadonlySet<number>
  >(new Set());
  const sendingRef = useRef(new Set<number>());
  const [notificationStates, setNotificationStates] = useState<
    Record<number, NotificationStates>
  >({});
  const [notificationFeedback, setNotificationFeedback] = useState<
    Record<number, { tone: "success" | "error" | "info"; message: string }>
  >({});
  const sendNotification = async (entry: ReallocatedRecord) => {
    const scheduleId = entry.record.schedule_id;
    // Synchronous guard: a double click cannot start a second request.
    if (sendingRef.current.has(scheduleId)) return;
    sendingRef.current.add(scheduleId);
    setSendingNotifications(new Set(sendingRef.current));
    setNotificationFeedback((current) => without(current, scheduleId));
    try {
      const result = await trainerRequest<{
        notifications: Record<string, string>;
        attempted: string[];
        reconciled?: string[];
        unconfirmed?: string[];
      }>(
        {
          action: "sendReassignmentNotifications",
          scheduleId,
          ...(entry.record.details?.notification_event_id
            ? { eventId: entry.record.details.notification_event_id }
            : {}),
        },
        undefined,
        {
          // Two provider calls plus the safety timeout of each on the server.
          timeoutMs: 75000,
          timeoutMessage:
            "The notification request is taking longer than expected. It may still be processing; the status below refreshes from the saved record.",
        },
      );
      const states = normalizeNotificationStates(result.notifications);
      if (alive.current) {
        setNotificationStates((current) => ({
          ...current,
          [scheduleId]: states,
        }));
        setNotificationFeedback((current) => ({
          ...current,
          [scheduleId]: describeNotificationOutcome(states, result.attempted, {
            reconciled: result.reconciled,
            unconfirmed: result.unconfirmed,
          }),
        }));
      }
    } catch (error) {
      if (alive.current)
        setNotificationFeedback((current) => ({
          ...current,
          [scheduleId]: {
            tone: "error",
            message:
              error instanceof Error
                ? error.message
                : "Notification could not be sent. Try again.",
          },
        }));
    } finally {
      // Reload the saved state from the database so it survives refresh/sign-in.
      try {
        await queryClient.invalidateQueries({
          queryKey: coverageQueryKey(entry.originalInstructor.id, user?.id),
        });
      } finally {
        sendingRef.current.delete(scheduleId);
        if (alive.current) {
          setSendingNotifications(new Set(sendingRef.current));
          setNotificationStates((current) => without(current, scheduleId));
        }
      }
    }
  };
  const runLearnerSearch = () => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  };
  const selectedRow = actionableLearners.find(
    (row) =>
      row.context.instructor.id_instructor === selectedInstructorId &&
      row.item.learner.id === learnerId,
  );
  const selected = selectedRow?.item;
  const queueSourceId =
    selectedRow?.context.instructor.id_instructor ?? instructorId ?? "";
  const affected = {
    data:
      selectedRow?.context ?? (instructorId ? coverage.contexts[0] : undefined),
    isLoading:
      rosterLoading ||
      (view === "pending" || view === "no_replacement"
        ? coverage.isLoading
        : coverage.isDiscoveryLoading),
    error:
      rosterError ??
      (view === "pending" || view === "no_replacement"
        ? coverage.error
        : coverage.discoveryError),
    refetch: () => {
      if (rosterError) onRetryRoster?.();
      return coverage.refetch();
    },
  };
  // A search failure must remain visible/retryable even in a discovery-only
  // list whose rows and count are already known.
  const loadError = affected.error ?? coverage.error;
  const unverifiedRows = queueRows.filter(
    (row) => row.unverifiedSchedules.length > 0,
  );
  const unverifiedClassCount = unverifiedRows.reduce(
    (total, row) => total + row.unverifiedSchedules.length,
    0,
  );
  const filteredQueue = view === "pending" || view === "no_replacement";
  const incompleteQueue = filteredQueue && coverage.hasUnverifiedClasses;
  useEffect(() => {
    if (learnerId && !selected) {
      setLearnerId(null);
      setScheduleId(null);
    } else if (
      selected &&
      !selected.schedules.some((s) => s.id === scheduleId)
    ) {
      setScheduleId(selected.schedules[0]?.id ?? null);
    }
  }, [learnerId, selected, scheduleId]);
  const schedule = selected?.schedules.find((s) => s.id === scheduleId);
  const isReallocated = selected?.coverageStatus === "reallocated";
  // Queue ownership can be historical (e.g. a replacement awaiting acceptance).
  // Only the selected Schedule.instructor_id identifies its CURRENT trainer.
  // Reuse the map's existing roster; never fall back to another class's trainer.
  const classContext = coverage.contexts.find(
    (context) => context.instructor.id_instructor === schedule?.instructor_id,
  );
  const classInstructor = classContext?.instructor;
  const detection = isReallocated
    ? selected?.detection
    : classContext?.learners.find((item) => item.learner.id === learnerId)
        ?.detection;
  const rosterInstructor = instructorRoster.find(
    (instructor) => instructor.id === schedule?.instructor_id,
  );
  const currentTrainerName =
    rosterInstructor?.name ?? classInstructor?.name ?? "Instructor not found";
  const sourceId =
    !isReallocated && schedule ? schedule.instructor_id : queueSourceId;
  // The ONE open No Replacement escalation for this class, if any. Support
  // resolves that existing record; it is never duplicated or recreated.
  const hasOpenEscalation =
    !!schedule &&
    !!selectedRow?.cases.some(
      (c) => c.schedule_id === schedule.id && isOpenNoReplacementCase(c),
    );
  const transmission =
    selected?.learner.coverage_preferences?.transmission ||
    (requestStyle
      ? isReallocated
        ? affected.data?.instructor.car_mode
        : classInstructor?.car_mode
      : isReallocated
        ? affected.data?.instructor.car_make
        : classInstructor?.car_make);
  const languages = selected?.learner.coverage_preferences?.languages ?? [];
  const canSearch =
    !!schedule &&
    !isReallocated &&
    !selected?.unconfirmedScheduleIds?.includes(schedule.id);
  const search = useQuery({
    ...replacementQueryOptions(schedule?.id ?? 0, user?.id),
    // The map's shared hook owns searching/polling for class classification.
    enabled: false,
  });
  useEffect(() => {
    if (schedule?.id) prioritizeReplacementSearch(schedule.id);
  }, [schedule?.id]);
  // Failed refreshes retain Query's cached payload. Never present its old
  // candidates/slots as currently verified, even in the all-affected view.
  const searchResult = search.error ? undefined : search.data;
  useEffect(() => {
    if (searchResult?.escalation?.id)
      void queryClient.invalidateQueries({
        queryKey: ["trainer-coverage", sourceId],
      });
  }, [searchResult?.escalation?.id, sourceId, queryClient]);
  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
    if (requestStyle && detailTarget) detailTarget.scrollTop = 0;
  }, [selected?.learner.id, selectedInstructorId, requestStyle, detailTarget]);
  const selectReplacementRef = useRef(onSelectReplacement);
  selectReplacementRef.current = onSelectReplacement;
  useEffect(() => {
    selectReplacementRef.current(null);
  }, [learnerId, selectedInstructorId, scheduleId, sourceId, isReallocated]);
  const visualization = useMemo(
    () => ({
      sourceId,
      queueSourceId,
      coverageStatus: selected?.coverageStatus,
      learner: selected?.learner ?? null,
      candidateIds: canSearch
        ? (searchResult?.candidates.filter(canBeAssigned).map((c) => c.id) ??
          [])
        : [],
    }),
    [
      sourceId,
      queueSourceId,
      selected?.learner,
      selected?.coverageStatus,
      canSearch,
      searchResult,
    ],
  );
  useEffect(() => {
    onVisualization(visualization);
  }, [onVisualization, visualization]);
  useEffect(() => () => onVisualization(null), [onVisualization]);
  const candidate = canSearch
    ? searchResult?.candidates.find((c) => c.id === replacementId)
    : undefined;
  const subject = `${sourceId}:${learnerId}:${scheduleId}:${replacementId}`;
  const selectedSlot =
    choice?.subject === subject &&
    candidate?.slots.some(
      (s) =>
        s.date === choice.slot.date &&
        s.start_time === choice.slot.start_time &&
        s.end_time === choice.slot.end_time,
    )
      ? choice.slot
      : null;
  const change: ChangeReason =
    choice?.subject === subject ? choice.change : EMPTY_CHANGE;
  const updateChange = (next: ChangeReason) =>
    setChoice((current) =>
      current?.subject === subject ? { ...current, change: next } : current,
    );
  // Switching to another time keeps what Support already entered for THIS class.
  const chooseSlot = (slot: ReplacementSlot) =>
    setChoice((current) => ({
      subject,
      slot,
      change: current?.subject === subject ? current.change : EMPTY_CHANGE,
    }));
  const [weekSelection, setWeekSelection] = useState<{
    subject: string;
    start: string;
  } | null>(null);
  const weekStart =
    weekSelection?.subject === subject
      ? weekSelection.start
      : (orderSlots(candidate?.slots ?? [])[0]?.date ??
        schedule?.date ??
        istTodayISO());
  // A broad search also lists instructors with no valid interval. Lists,
  // groups, map highlights and the assignment controls use only the ones that
  // can actually take the class; the picker itself shows everyone.
  const candidates = (searchResult?.candidates ?? []).filter(canBeAssigned);
  const calendar = useReallocationTimetable(
    user?.id,
    candidate?.id,
    weekStart,
    requestStyle && canSearch && !viewOnly,
  );
  const profile = useReallocationInstructorDetails(
    user?.id,
    candidate?.id,
    requestStyle && canSearch && !viewOnly,
  );
  const learnerClasses = useReallocationLearnerSchedule(
    user?.id,
    selected?.learner.id,
    weekStart,
    requestStyle && canSearch && !viewOnly,
  );
  const affectedIds = useMemo(
    () =>
      new Set([
        ...(selected?.schedules ?? []).map((s) => s.id),
        ...(selectedRow?.allSchedules ?? []).map((s) => s.id),
      ]),
    [selected?.schedules, selectedRow?.allSchedules],
  );
  const calendarSlots = useMemo(
    () =>
      calendar.data && learnerClasses.data
        ? excludeLearnerConflicts(
            calendarEligibleSlots(
              candidate?.slots ?? [],
              calendar.data,
              weekStart,
              addDaysISO(weekStart, 6),
              Math.max(calendar.dataUpdatedAt, Date.now()),
            ),
            otherLearnerClasses(learnerClasses.data, affectedIds),
            selected?.learner.unavailability,
          )
        : [],
    [
      calendar.data,
      calendar.dataUpdatedAt,
      learnerClasses.data,
      affectedIds,
      selected?.learner.unavailability,
      candidate?.slots,
      weekStart,
    ],
  );
  const knownCandidateStatus = instructorRoster.find(
    (i) => i.id === candidate?.id,
  )?.status;
  const affectedSlotVerified =
    profile.isSuccess &&
    !profile.isFetching &&
    !profile.error &&
    isCurrentReplacementActive(profile.data) &&
    calendar.isSuccess &&
    !calendar.isFetching &&
    !calendar.error &&
    learnerClasses.isSuccess &&
    !learnerClasses.isFetching &&
    !learnerClasses.error &&
    searchResult?.marketSearchComplete !== false &&
    (!knownCandidateStatus || knownCandidateStatus === "active") &&
    !!selectedSlot &&
    calendarSlots.some(
      (slot) => replacementSlotKey(slot) === replacementSlotKey(selectedSlot),
    );
  useEffect(
    () => setChoice(null),
    [learnerId, selectedInstructorId, scheduleId, sourceId, replacementId],
  );
  const groups = [
    {
      id: "top",
      label:
        candidates.length > 3
          ? "Top 3 nearby instructors"
          : "Available instructors",
      items: candidates.slice(0, 3),
    },
    ...(candidates.length > 3
      ? [
          {
            id: "remaining",
            label: "Other eligible instructors",
            items: candidates.slice(3),
          },
        ]
      : []),
  ];
  const canReschedule =
    canSearch &&
    !!candidate &&
    !!selectedSlot &&
    !!change.reasonCode &&
    (!requestStyle || affectedSlotVerified) &&
    (change.note ?? "").trim().length <= CHANGE_NOTE_MAX &&
    !mutation.isPending &&
    !search.isFetching &&
    !search.error;
  const escalationResolved = (status: string | undefined) => {
    if (!alive.current) return;
    setNotice(
      status === "awaiting_acceptance"
        ? "Replacement updated. Instructor confirmation pending."
        : "No Replacement case resolved.",
    );
    setChoice(null);
    setLearnerId(null);
    setScheduleId(null);
    onSelectReplacement(null);
  };
  const rescheduleClass = async () => {
    if (
      !canReschedule ||
      !schedule ||
      !selectedSlot ||
      !candidate ||
      submitting.current
    )
      return;
    submitting.current = true;
    setNotice("");
    try {
      await mutation.mutateAsync({
        action: "reschedule",
        scheduleId: schedule.id,
        replacementId: candidate.id,
        slot: selectedSlot,
        changeReason: {
          reasonCode: change.reasonCode,
          responsibleParty: change.responsibleParty,
          ...(change.note?.trim() ? { note: change.note.trim() } : {}),
        },
        expected: {
          ...scheduleIdentity(schedule),
          learner_id: schedule.learner_id,
        },
      });
    } catch {
      /* Show the mutation error; never optimistically complete. */
    } finally {
      submitting.current = false;
    }
  };

  const summaryClasses: SummaryClassRow[] =
    !isReallocated && selectedRow
      ? selectedRow.allSchedules.map((s) => {
          const awaiting = selected?.unconfirmedScheduleIds?.includes(s.id);
          const pending = selectedRow.pendingSchedules.some(
            (c) => c.id === s.id,
          );
          const none = selectedRow.noReplacementSchedules.some(
            (c) => c.id === s.id,
          );
          return {
            id: s.id,
            when: slotLabel(s),
            statusLabel: awaiting
              ? "Awaiting instructor confirmation"
              : pending
                ? "Reallocation Pending — eligible replacement options found"
                : none
                  ? "No Replacement Found"
                  : "Not verified — check incomplete",
            tone: awaiting
              ? "awaiting"
              : pending
                ? "pending"
                : none
                  ? "none"
                  : "unverified",
          };
        })
      : [];
  const intervalHours = (
    interval?: {
      start_time: string | null;
      end_time: string | null;
    } | null,
  ) =>
    interval?.start_time && interval.end_time
      ? (timetableMinute(interval.end_time) -
          timetableMinute(interval.start_time)) /
        60
      : 0;
  const assignmentActions =
    candidates.length > 0 ? (
      <ReallocationAssignmentControls
        slot={selectedSlot}
        instructorName={candidate?.name}
        change={change}
        onChange={updateChange}
        onConfirm={() => void rescheduleClass()}
        ready={!!canReschedule}
        pending={mutation.isPending}
        selectedHours={intervalHours(selectedSlot)}
        requiredHours={intervalHours(schedule)}
        requestStyle
      />
    ) : null;

  // Affected Learners and Reallocated are listed in Schedule Management's
  // right-hand pane (no dropdown in the sidebar). The panel stays mounted here
  // as the data owner and portals its whole section into that pane.
  const recordPane =
    (isRecordView || view === "affected") &&
    layout === "sidebar" &&
    !!detailTarget;
  const panel = (
    <section
      aria-label={viewLabel}
      className={
        layout === "page"
          ? "flex h-[calc(100dvh-6rem)] min-h-[32rem] w-full flex-col rounded-md border bg-background"
          : recordPane
            ? "flex min-h-0 w-full min-w-0 flex-col rounded-md border bg-background"
            : layout === "sidebar"
              ? "flex min-h-0 w-full min-w-0 flex-col rounded-md border bg-background"
              : "absolute bottom-3 right-14 top-14 z-20 flex w-96 max-w-[calc(100%-4.5rem)] flex-col rounded-md border bg-background shadow-lg"
      }
    >
      <div
        className={
          recordPane
            ? "sticky top-0 z-10 flex items-center justify-between gap-3 rounded-t-md border-b bg-background p-3"
            : "flex items-center justify-between border-b p-3"
        }
      >
        <div>
          <h2 className="text-sm font-semibold">
            {viewLabel}{" "}
            <span className="tabular-nums">
              (
              {affected.isLoading || affected.error || incompleteQueue
                ? "—"
                : isRecordView
                  ? countReallocatedRecords(queueRows)
                  : countCoverageLearners(queueRows, view)}
              )
            </span>
          </h2>
          <p className="text-xs text-muted-foreground">
            {(selected && !isReallocated
              ? currentTrainerName
              : affected.data?.instructor.name) ??
              (instructorId ? "Loading instructor…" : "All instructors")}
          </p>
        </div>
        {layout !== "page" && onClose && (
          <div className="flex items-center gap-1">
            {recordPane && isRecordView && <NotificationHistoryDialog />}
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label={`Close ${viewLabel}`}
              onClick={onClose}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        )}
      </div>
      {usesLocalTrainerData && (
        <p
          data-testid="coverage-data-source"
          className="border-b bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
        >
          Local database — separate from production; production edits are not
          synced here.
          {layout === "map" && (
            <>
              {" "}
              Compare these classes with{" "}
              <a
                href="/admin/schedules"
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-foreground underline"
              >
                local Schedule Management
              </a>
              .
            </>
          )}
        </p>
      )}
      {recordPane && toolbar && (
        <div data-testid="side-pane-toolbar" className="space-y-2 border-b p-3">
          {toolbar}
        </div>
      )}
      {(!selected || keepAffectedList) && (
        <div
          role="search"
          aria-label={`Search ${viewLabel}`}
          className="relative border-b p-3"
        >
          <Input
            type="search"
            aria-label="Search learner name"
            placeholder="Search learner name"
            className="h-9 w-full py-2 pr-10 text-sm [&::-webkit-search-cancel-button]:appearance-none"
            value={searchDraft}
            disabled={mutation.isPending}
            onChange={(e) => {
              setSearchDraft(e.target.value);
              runLearnerSearch();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                runLearnerSearch();
              }
            }}
          />
          {searchDraft && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="absolute right-3 top-3 h-9 w-9"
              aria-label="Clear learner search"
              disabled={mutation.isPending}
              onClick={() => {
                setSearchDraft("");
                runLearnerSearch();
              }}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
      <div
        ref={contentRef}
        data-testid="trainer-reallocation-content"
        className={
          recordPane
            ? "min-h-0 flex-1 space-y-3 p-3 text-sm"
            : layout === "sidebar"
              ? "max-h-[min(65dvh,42rem)] min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 text-sm"
              : "min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 text-sm"
        }
        aria-busy={affected.isLoading}
      >
        {notice && (
          <p role="status" className="rounded border p-2 text-xs">
            {notice}
          </p>
        )}
        {mutation.error && (
          <p role="alert">
            {mutation.error instanceof Error
              ? mutation.error.message
              : "Rescheduling failed. Refresh and try again."}
          </p>
        )}
        {affected.isLoading && (
          <p role="status" className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading {viewLabel}…
            {!instructorId && coverage.totalCount > 0
              ? ` ${coverage.loadedCount} / ${coverage.totalCount} instructors`
              : ""}
          </p>
        )}
        {loadError && (
          <p role="alert">
            {!instructorId && coverage.failedCount > 0
              ? `${coverage.failedCount} instructor(s) could not be loaded. `
              : ""}
            {loadError.message}{" "}
            <Button
              size="sm"
              variant="outline"
              onClick={() => void affected.refetch()}
            >
              Retry
            </Button>
          </p>
        )}
        {(loadError ||
          coverage.isDiscoveryLoading ||
          unverifiedClassCount > 0) && (
          <div
            data-testid="coverage-incomplete"
            className="space-y-2 rounded border border-amber-400 bg-amber-50 p-2 text-xs text-amber-950"
          >
            <p className="font-semibold">
              Results incomplete — this is not a complete class list.
            </p>
            <p>
              Some instructors or replacement checks are still loading or could
              not be verified. Last-loaded details may be stale. If sign-in is
              required, sign in again, then Retry.
            </p>
            {unverifiedClassCount > 0 && (
              <details>
                <summary className="cursor-pointer font-medium">
                  {unverifiedClassCount} affected class(es) not verified
                </summary>
                <ul className="mt-2 space-y-2">
                  {unverifiedRows.flatMap((row) =>
                    row.unverifiedSchedules.map((s) => (
                      <li
                        key={s.id}
                        data-testid="coverage-unverified-class"
                        data-schedule-id={s.id}
                      >
                        <p className="font-medium">{row.item.learner.name}</p>
                        <p>{slotLabel(s)}</p>
                        <p>Current trainer: {row.context.instructor.name}</p>
                        <p>Not verified — not counted as an eligible match.</p>
                      </li>
                    )),
                  )}
                </ul>
              </details>
            )}
            {!loadError && !coverage.isLoading && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void affected.refetch()}
              >
                Retry checks
              </Button>
            )}
          </div>
        )}
        {!affected.isLoading &&
          !affected.error &&
          !incompleteQueue &&
          visibleCount === 0 && (
            <p role="status">
              {view === "no_replacement"
                ? "No learners are awaiting a replacement"
                : view === "pending"
                  ? "No learners are awaiting reallocation"
                  : view === "reallocated"
                    ? "No classes have been reallocated yet"
                    : "No learners have affected upcoming classes"}{" "}
              {instructorId ? "for this instructor" : "across instructors"}.
            </p>
          )}
        {!selected &&
          learnerSearch &&
          !affected.isLoading &&
          !affected.error &&
          visibleCount > 0 && (
            <p role="status" className="text-xs text-muted-foreground">
              {(isRecordView ? matchingRecords.length : matchingLearnerCount)
                ? isRecordView
                  ? `Showing ${matchingRecords.length} of ${records.length} reallocated classes`
                  : `Showing ${matchingLearnerCount} of ${countCoverageLearners(queueRows, view)} learners`
                : isRecordView
                  ? "No reallocated classes match your search."
                  : "No learners match your search."}
            </p>
          )}
        {isRecordView &&
          !selected &&
          matchingRecords.map((entry) => (
            <ReallocatedRecordCard
              key={entry.key}
              entry={entry}
              onOpenProfile={setProfileLearnerId}
              onSendNotification={(item) => void sendNotification(item)}
              sending={sendingNotifications.has(entry.record.schedule_id)}
              statesOverride={notificationStates[entry.record.schedule_id]}
              feedback={notificationFeedback[entry.record.schedule_id]}
            />
          ))}
        {!isRecordView &&
          (!selected || keepAffectedList) &&
          matchingLearners.map(
            ({
              item,
              context,
              cases,
              allSchedules,
              unverifiedSchedules,
              pendingSchedules,
              noReplacementSchedules,
            }) => {
              // Overview only: nothing here opens a selection view, a schedule
              // or a reallocation. Work happens in Pending / No Replacement.
              if (view === "affected") {
                const ordered = [...item.schedules].sort((a, b) =>
                  `${a.date}${a.start_time}`.localeCompare(
                    `${b.date}${b.start_time}`,
                  ),
                );
                return (
                  <AffectedOverviewRow
                    key={`${context.instructor.id_instructor}:${item.learner.id}`}
                    learnerId={item.learner.id}
                    name={item.learner.name}
                    area={item.learner.area}
                    trainerName={context.instructor.name}
                    instructorId={context.instructor.id_instructor}
                    classCount={allSchedules.length}
                    nextClass={ordered[0] ? slotLabel(ordered[0]) : null}
                    pendingCount={pendingSchedules.length}
                    noReplacementCount={noReplacementSchedules.length}
                    unverifiedCount={unverifiedSchedules.length}
                    checking={coverage.isLoading}
                    reallocated={item.coverageStatus === "reallocated"}
                    onOpenProfile={setProfileLearnerId}
                  />
                );
              }
              const rowButton = (
                <button
                  type="button"
                  data-testid="trainer-learner-row"
                  data-instructor-id={context.instructor.id_instructor}
                  aria-pressed={
                    selectedRow?.context.instructor.id_instructor ===
                      context.instructor.id_instructor &&
                    learnerId === item.learner.id
                  }
                  disabled={mutation.isPending}
                  aria-label={
                    requestStyle
                      ? `${item.learner.name} · Current trainer: ${context.instructor.name}`
                      : undefined
                  }
                  title={
                    requestStyle
                      ? `Current trainer: ${context.instructor.name}`
                      : undefined
                  }
                  className={
                    requestStyle
                      ? "min-w-0 flex-1 text-left after:absolute after:inset-0 after:content-['']"
                      : "w-full space-y-1.5 rounded border p-3 text-left hover:bg-accent"
                  }
                  onClick={() => {
                    mutation.reset();
                    setNotice("");
                    setLearnerId(item.learner.id);
                    setSelectedInstructorId(context.instructor.id_instructor);
                    const highlighted = item.schedules.find((s) =>
                      cases.some(
                        (c) =>
                          c.schedule_id === s.id &&
                          view === "no_replacement" &&
                          c.no_replacement,
                      ),
                    );
                    setScheduleId(
                      highlighted?.id ?? item.schedules[0]?.id ?? null,
                    );
                    onSelectInstructor?.(context.instructor.id_instructor);
                    onSelectReplacement(null);
                  }}
                >
                  {requestStyle ? (
                    <>
                      <span
                        data-testid="trainer-learner-name"
                        className="block truncate font-medium"
                      >
                        {item.learner.name}
                      </span>
                      <span
                        data-testid="trainer-learner-area"
                        className="block truncate text-sm text-muted-foreground"
                      >
                        {item.learner.area}
                      </span>
                    </>
                  ) : (
                    <p>
                      <span
                        data-testid="trainer-learner-name"
                        className="inline-block rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-foreground"
                      >
                        {item.learner.name}
                      </span>
                    </p>
                  )}
                  {!requestStyle && (
                    <>
                      <p className="text-xs text-muted-foreground">
                        {item.coverageStatus === "reallocated"
                          ? "Original trainer:"
                          : "Current trainer:"}{" "}
                        <span
                          data-testid="trainer-current-name"
                          className="rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-foreground"
                        >
                          {context.instructor.name}
                        </span>
                      </p>
                      <p
                        data-testid="trainer-learner-location"
                        className="truncate text-xs text-muted-foreground"
                        title={
                          item.learner.pick_up_location ??
                          item.learner.area ??
                          "Location not recorded"
                        }
                      >
                        {item.learner.pick_up_location ??
                          item.learner.area ??
                          "Location not recorded"}
                      </p>
                      {item.coverageStatus === "reallocated" && (
                        <p className="text-xs">
                          New trainer:{" "}
                          <span className="font-semibold">
                            {[
                              ...new Set(
                                item.reallocatedClasses?.map(
                                  (c) => c.new_instructor_name,
                                ),
                              ),
                            ].join(", ")}
                          </span>
                        </p>
                      )}
                      <p className="text-xs text-muted-foreground">
                        {item.coverageStatus === "reallocated"
                          ? "Class:"
                          : "Next:"}{" "}
                        {slotLabel(item.schedules[0])}
                      </p>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span
                          data-testid="coverage-progress-status"
                          className="rounded bg-muted px-1.5 py-0.5"
                        >
                          {item.coverageStatus === "reallocated"
                            ? "Reallocated"
                            : "Reallocation Pending"}
                        </span>
                        <span>
                          {item.schedules.length}{" "}
                          {item.coverageStatus === "reallocated"
                            ? "scheduled"
                            : "affected"}{" "}
                          {item.schedules.length === 1 ? "class" : "classes"}
                          {filteredQueue && " in this queue"}
                        </span>
                        {filteredQueue && (
                          <span>
                            {allSchedules.length} total affected with this
                            trainer
                          </span>
                        )}
                        {unverifiedSchedules.length > 0 && (
                          <span className="font-medium text-amber-700">
                            {unverifiedSchedules.length} not verified
                          </span>
                        )}
                      </div>
                      {layout === "sidebar" && (
                        <span className="inline-flex rounded border bg-background px-2 py-1 text-xs font-medium">
                          {item.coverageStatus === "reallocated"
                            ? "View details"
                            : "View / Reallocate"}
                        </span>
                      )}
                    </>
                  )}
                </button>
              );
              // Same card as a Reschedule Request: initials, name, area. The
              // whole card opens the learner; the avatar opens Customer Details.
              return requestStyle ? (
                <div
                  key={`${context.instructor.id_instructor}:${item.learner.id}`}
                  className="relative mb-2 flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 transition-all hover:border-primary/30 hover:bg-gray-50 hover:shadow-sm"
                >
                  <button
                    type="button"
                    data-testid="trainer-learner-profile"
                    aria-label={`View customer details for ${item.learner.name}`}
                    title="View customer details"
                    className="relative z-10 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    onClick={() => setProfileLearnerId(item.learner.id)}
                  >
                    <LearnerAvatar name={item.learner.name} />
                  </button>
                  {rowButton}
                </div>
              ) : (
                <Fragment
                  key={`${context.instructor.id_instructor}:${item.learner.id}`}
                >
                  {rowButton}
                </Fragment>
              );
            },
          )}
        {selected && (
          <ReallocationDetailOutlet
            target={requestStyle ? detailTarget : null}
            onOpenChange={requestStyle ? onDetailOpenChange : undefined}
          >
            <div
              data-testid="reallocation-learner-detail"
              className={
                requestStyle
                  ? "space-y-4 rounded-lg border bg-white p-4"
                  : "space-y-2"
              }
            >
              {requestStyle && (
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    data-testid="trainer-learner-profile"
                    aria-label={`View customer details for ${selected.learner.name}`}
                    title="View customer details"
                    className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    onClick={() => setProfileLearnerId(selected.learner.id)}
                  >
                    <LearnerAvatar
                      name={selected.learner.name}
                      className="h-10 w-10"
                    />
                  </button>
                  <h2 className="text-xl font-semibold">
                    <span data-testid="trainer-learner-name">
                      {selected.learner.name}
                    </span>
                    &apos;s Schedule
                  </h2>
                </div>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={mutation.isPending}
                onClick={() => {
                  setLearnerId(null);
                  setScheduleId(null);
                  onSelectReplacement(null);
                }}
              >
                <ArrowLeft className="mr-1 h-4 w-4" />
                Back to {viewLabel}
              </Button>
              {!requestStyle && (
                <h3>
                  <span
                    data-testid="trainer-learner-name"
                    className="inline-block rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-foreground"
                  >
                    {selected.learner.name}
                  </span>
                </h3>
              )}
              <ReallocationLearnerSummary compact={requestStyle}>
                {requestStyle ? (
                  <LearnerClassSummary
                    address={selected.learner.pick_up_location}
                    area={selected.learner.area}
                    remainingHours={selected.learner.remaining_classes}
                    trainerName={
                      (isReallocated
                        ? affected.data?.instructor.name
                        : currentTrainerName) ?? currentTrainerName
                    }
                    trainerStatus={
                      rosterInstructor?.status ??
                      classInstructor?.status ??
                      null
                    }
                    vehicle={classInstructor?.car_make ?? null}
                    transmission={transmission || null}
                    languages={languages}
                    twoHour={selected.learner.prefers_two_hour_classes ?? null}
                    permanentlyUnavailable={
                      selected.coverageStatus !== "reallocated" &&
                      (rosterInstructor?.status ?? classInstructor?.status) ===
                        "inactive"
                    }
                    classes={summaryClasses}
                    scopeNote={
                      filteredQueue && selectedRow
                        ? `Showing ${selected.schedules.length} of ${selectedRow.allSchedules.length} in ${viewLabel}. Other affected classes are listed below, not dropped.`
                        : null
                    }
                    detection={detection ?? null}
                  />
                ) : (
                  <>
                    <p>
                      {selected.learner.pick_up_location ??
                        selected.learner.area}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {isReallocated ? "Original trainer:" : "Current trainer:"}{" "}
                      <span
                        data-testid="trainer-current-name"
                        className="rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-foreground"
                      >
                        {isReallocated
                          ? affected.data?.instructor.name
                          : currentTrainerName}
                      </span>
                    </p>
                    {requestStyle && (
                      <p className="text-sm text-muted-foreground">
                        Existing instructor status:{" "}
                        {rosterInstructor?.status ??
                          classInstructor?.status ??
                          "Not recorded"}
                        {classInstructor?.car_make
                          ? ` · Vehicle: ${classInstructor.car_make}`
                          : ""}
                      </p>
                    )}
                    <p className="text-xs">
                      Classes remaining: {selected.learner.remaining_classes}{" "}
                      lesson hours
                    </p>
                    {!isReallocated && selectedRow && (
                      <div
                        data-testid="coverage-class-breakdown"
                        className="space-y-2 rounded border p-2 text-xs"
                      >
                        <p className="font-medium">
                          Total affected classes with this trainer:{" "}
                          {selectedRow.allSchedules.length}
                        </p>
                        {filteredQueue && (
                          <p>
                            Showing {selected.schedules.length} of{" "}
                            {selectedRow.allSchedules.length} in {viewLabel}.
                            Other affected classes are listed below, not
                            dropped.
                          </p>
                        )}
                        <ul className="space-y-2">
                          {selectedRow.allSchedules.map((s) => (
                            <li key={s.id} data-schedule-id={s.id}>
                              <p>{slotLabel(s)}</p>
                              <p className="font-medium">
                                {selected.unconfirmedScheduleIds?.includes(s.id)
                                  ? "Awaiting instructor confirmation"
                                  : selectedRow.pendingSchedules.some(
                                        (c) => c.id === s.id,
                                      )
                                    ? "Reallocation Pending — eligible replacement options found"
                                    : selectedRow.noReplacementSchedules.some(
                                          (c) => c.id === s.id,
                                        )
                                      ? "No Replacement Found"
                                      : "Not verified — check incomplete"}
                              </p>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {(transmission || languages.length > 0) && (
                      <p className="text-xs">
                        {transmission && <>Transmission: {transmission}</>}
                        {transmission && languages.length > 0 ? " · " : null}
                        {languages.length > 0 && (
                          <>Languages: {languages.join(", ")}</>
                        )}
                      </p>
                    )}
                    {selected.learner.prefers_two_hour_classes && (
                      <p className="text-xs">Two-hour preference: Yes</p>
                    )}
                    {selected.coverageStatus !== "reallocated" &&
                      (rosterInstructor?.status ?? classInstructor?.status) ===
                        "inactive" && (
                        <p className="text-xs text-muted-foreground">
                          Current trainer is permanently unavailable.
                        </p>
                      )}
                    {detection && (
                      <p
                        className="text-xs text-muted-foreground"
                        data-testid="coverage-detection"
                      >
                        Phase 0 history: {detection.reschedule_count}{" "}
                        reschedule(s) · {detection.trainer_missed_count}{" "}
                        trainer-caused missed class(es)
                      </p>
                    )}
                  </>
                )}
                {!!selected.reallocatedClasses?.length && (
                  <div
                    className="space-y-1 rounded border p-2"
                    data-testid="confirmed-reallocations"
                  >
                    <p className="font-medium">
                      {isReallocated
                        ? "Reallocated"
                        : `${selectedRow?.allSchedules.length ?? selected.schedules.length} class(es) still need reallocation`}
                    </p>
                    {selected.reallocatedClasses.map((c) => (
                      <div key={c.schedule_id} className="text-xs">
                        <p>
                          New trainer:{" "}
                          <span
                            data-testid="reallocated-trainer-name"
                            className="font-semibold"
                          >
                            {c.new_instructor_name}
                          </span>
                        </p>
                        <p>{replacementSlotLabel(c.schedule)}</p>
                        <p className="text-muted-foreground">
                          Assigned: {new Date(c.reassigned_at).toLocaleString()}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </ReallocationLearnerSummary>
              <label className="block text-xs">
                {isReallocated ? "Scheduled class" : "Affected class"}
                <select
                  aria-label={
                    isReallocated ? "Scheduled class" : "Affected class"
                  }
                  value={scheduleId ?? ""}
                  disabled={mutation.isPending}
                  className="mt-1 w-full rounded border bg-background p-2"
                  onChange={(e) => {
                    const next = selected.schedules.find(
                      (s) => s.id === Number(e.target.value),
                    );
                    setScheduleId(next?.id ?? null);
                    setChoice(null);
                    setNotice("");
                    mutation.reset();
                    onSelectReplacement(null);
                    if (next && !isReallocated)
                      onSelectInstructor?.(next.instructor_id);
                  }}
                >
                  <option value="" disabled>
                    Select a class
                  </option>
                  {selected.schedules.map((s) => (
                    <option key={s.id} value={s.id}>
                      {slotLabel(s)}
                    </option>
                  ))}
                </select>
              </label>
              {schedule &&
                selected.unconfirmedScheduleIds?.includes(schedule.id) && (
                  <p className="text-xs" role="status">
                    The existing instructor assignment is not yet complete.
                  </p>
                )}
              {viewOnly && schedule && (
                <p
                  role="status"
                  data-testid="no-replacement-view-only"
                  className="rounded border bg-muted/40 p-2 text-xs text-muted-foreground"
                >
                  No nearby replacement instructor was found for this class
                  (none inside a matching service area or matching radius). This
                  list is for tracking only. Assign an instructor from
                  Reallocation Pending, where instructors outside the service
                  area or radius can still be chosen.
                </p>
              )}
              {!viewOnly && canSearch && search.isFetching && (
                <p className="flex items-center gap-2 text-xs">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Checking server availability…
                </p>
              )}
              {!viewOnly && canSearch && search.error && (
                <p role="alert">{search.error.message}</p>
              )}
              {!viewOnly && canSearch && searchResult && (
                <>
                  {requestStyle && schedule ? (
                    <AffectedLearnerReplacementDetail
                      key={`${sourceId}:${learnerId}:${scheduleId}`}
                      result={searchResult}
                      onRefreshEligibility={() => void search.refetch()}
                      refreshing={mutation.isPending || search.isFetching}
                      candidate={candidate}
                      selectedSlot={selectedSlot}
                      onInstructorSelect={onSelectReplacement}
                      onSlotSelect={chooseSlot}
                      weekStart={weekStart}
                      onWeekChange={(start) => {
                        setWeekSelection({ subject, start });
                        setChoice(null);
                      }}
                      calendar={calendar}
                      learnerClasses={learnerClasses}
                      affectedIds={affectedIds}
                      profile={profile}
                      learner={selected.learner}
                      actions={assignmentActions}
                      affectedSchedules={selectedRow?.allSchedules}
                      eligibleSlots={
                        !isCurrentReplacementActive(profile.data) ||
                        (knownCandidateStatus &&
                          knownCandidateStatus !== "active")
                          ? []
                          : calendarSlots
                      }
                      disabled={
                        mutation.isPending ||
                        search.isFetching ||
                        searchResult.marketSearchComplete === false
                      }
                      schedule={schedule}
                      instructorRoster={instructorRoster}
                    />
                  ) : (
                    <>
                      <h3 className="font-medium">
                        Eligible Replacement Instructors
                      </h3>
                      {!candidates.length && (
                        <p role="status">
                          {searchResult.marketSearchComplete === false
                            ? "Replacement eligibility could not be fully checked. Operations review required."
                            : "No eligible replacement instructor found."}
                        </p>
                      )}
                      {groups.map((group) => (
                        <section
                          key={group.id}
                          data-testid={`${group.id}-instructors`}
                          className="space-y-2"
                        >
                          {group.items.length > 0 && (
                            <h4 className="font-medium">{group.label}</h4>
                          )}
                          {group.items.map((c) => (
                            <div
                              key={c.id}
                              data-testid="replacement-instructor"
                              data-instructor-id={c.id}
                              className="space-y-2"
                            >
                              <button
                                type="button"
                                aria-pressed={replacementId === c.id}
                                ref={
                                  replacementId === c.id
                                    ? selectedReplacementButtonRef
                                    : undefined
                                }
                                className={`w-full space-y-1 rounded border p-3 text-left ${replacementId === c.id ? "border-primary bg-accent" : "hover:bg-accent"}`}
                                disabled={mutation.isPending}
                                onClick={() => onSelectReplacement(c.id)}
                              >
                                <p className="font-semibold">
                                  {c.name} ·{" "}
                                  {c.distanceKm === null
                                    ? "Distance not recorded"
                                    : `${c.distanceKm.toFixed(1)} km`}
                                </p>
                                <p
                                  className="text-xs text-muted-foreground"
                                  data-testid="replacement-instructor-location"
                                >
                                  Location:{" "}
                                  {c.address?.trim() || "Address not recorded"}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  Next:{" "}
                                  {replacementSlotLabel(orderSlots(c.slots)[0])}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  Workload on first available day:{" "}
                                  {c.workload ?? "not recorded"} ·{" "}
                                  {c.slots.length} available{" "}
                                  {c.slots.length === 1 ? "slot" : "slots"}
                                </p>
                              </button>
                              {candidate?.id === c.id && (
                                <ReplacementSlots
                                  key={`${scheduleId}:${c.id}`}
                                  candidate={candidate}
                                  disabled={mutation.isPending}
                                  selectedSlot={selectedSlot}
                                  onSelectSlot={chooseSlot}
                                  onClose={() => {
                                    onSelectReplacement(null);
                                    selectedReplacementButtonRef.current?.focus();
                                  }}
                                />
                              )}
                            </div>
                          ))}
                        </section>
                      ))}
                    </>
                  )}
                  {candidates.length > 0 && !requestStyle && (
                    <div
                      data-testid="reschedule-class-actions"
                      className="space-y-2 rounded border p-3"
                    >
                      {selectedSlot && (
                        <>
                          <p className="text-xs">
                            Selected: {candidate?.name} ·{" "}
                            {replacementSlotLabel(selectedSlot)}
                          </p>
                          <ScheduleChangeReason
                            reassignment
                            value={change}
                            onChange={updateChange}
                            noteMaxLength={CHANGE_NOTE_MAX}
                          />
                        </>
                      )}
                      <Button
                        type="button"
                        disabled={!canReschedule}
                        onClick={() => void rescheduleClass()}
                      >
                        {mutation.isPending
                          ? "Rescheduling…"
                          : "Reschedule Class"}
                      </Button>
                    </div>
                  )}
                </>
              )}
              {!requestStyle && canSearch && schedule && hasOpenEscalation && (
                <NoReplacementResolution
                  key={schedule.id}
                  schedule={schedule}
                  layout="compact"
                  learner={selected.learner}
                  instructorRoster={instructorRoster}
                  onResolved={escalationResolved}
                />
              )}
            </div>
          </ReallocationDetailOutlet>
        )}
      </div>
      <LearnerCustomerDetails
        learnerId={profileLearnerId}
        onClose={() => setProfileLearnerId(null)}
      />
    </section>
  );
  return (
    <ReallocationDetailOutlet
      target={recordPane ? detailTarget : null}
      onOpenChange={recordPane ? onDetailOpenChange : undefined}
    >
      {panel}
    </ReallocationDetailOutlet>
  );
}
