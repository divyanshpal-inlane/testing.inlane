import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  scheduleIdentity,
  schedulingQueryKeys,
} from "@/lib/scheduling/operations";
import {
  trainerRequest,
  usesLocalTrainerData,
} from "@/lib/trainer-reallocation/client";
import {
  countCoverageLearners,
  coverageViewRows,
  isOpenNoReplacementCase,
} from "@/lib/trainer-reallocation/queue";
import type {
  CoverageLearner,
  ReplacementSlot,
} from "@/lib/trainer-reallocation/types";

import EscalationResolution from "./EscalationResolution";
import ReplacementSlots, {
  orderSlots,
  slotLabel as replacementSlotLabel,
} from "./ReplacementSlots";
import TrainerCoveragePermissionGate, {
  useTrainerCoveragePermissions,
} from "./TrainerCoveragePermissionGate";
import {
  prioritizeReplacementSearch,
  replacementQueryOptions,
  useTrainerCoverage,
} from "./useTrainerCoverage";

export { fetchAffectedLearners } from "./useTrainerCoverage";
export const TRAINER_LEARNER_VIEWS = [
  { value: "affected", label: "Affected Learners" },
  { value: "pending", label: "Reallocation Pending" },
  { value: "reallocated", label: "Reallocated" },
  { value: "stuck", label: "Stuck Learners" },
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
// Compact, human-readable class date/time for the case-status list. Never
// shows the internal case id - that stays available in code for existing
// operations (overrides/resolution), just not rendered to Support. Reused by
// the Breached SLA report so both views format a class the same way.
export const caseClassLabel = (slot: {
  date: string;
  start_time: string | null;
  end_time: string | null;
}) => {
  const date = new Date(`${slot.date}T00:00:00Z`);
  const day = Number.isNaN(date.getTime())
    ? slot.date
    : date.toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      });
  const start = slot.start_time?.slice(0, 5) ?? "Unknown";
  const end = slot.end_time?.slice(0, 5) ?? "Unknown";
  return (
    day +
    " " +
    String.fromCharCode(183) +
    " " +
    start +
    String.fromCharCode(8211) +
    end
  );
};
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
  const content = <TrainerReallocationPanelContent {...props} />;
  return (
    <TrainerCoveragePermissionGate permission="trainer_coverage_view">
      {props.view === "no_replacement" ? (
        <TrainerCoveragePermissionGate permission="trainer_coverage_escalations">
          {content}
        </TrainerCoveragePermissionGate>
      ) : (
        content
      )}
    </TrainerCoveragePermissionGate>
  );
}

function TrainerReallocationPanelContent({
  initialCase,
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
}: {
  initialCase?: {
    caseId: string;
    learnerId: string;
    scheduleId: number | null;
  };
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
  onClose: () => void;
}) {
  const access = useTrainerCoveragePermissions();
  const [learnerId, setLearnerId] = useState<string | null>(null);
  const [selectedInstructorId, setSelectedInstructorId] = useState<
    string | null
  >(null);
  const [scheduleId, setScheduleId] = useState<number | null>(null);
  const [searchDraft, setSearchDraft] = useState("");
  const learnerSearch = searchDraft.trim().toLowerCase();
  useEffect(() => setSearchDraft(""), [view, instructorId]);
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<{
    subject: string;
    slot: ReplacementSlot;
    reason: string;
  } | null>(null);
  const [notice, setNotice] = useState("");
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
      if (!access.canReassign)
        throw new Error("Trainer Coverage reassignment permission required");
      return trainerRequest<{ status?: string }>(body);
    },
    onSuccess: async (data) => {
      // Status comes only from refreshed committed audit/Schedule evidence.
      void queryClient.invalidateQueries({
        queryKey: ["trainer-escalation-queue"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["trainer-escalation-case"],
      });
      await Promise.all(
        schedulingQueryKeys.map((key) =>
          queryClient.invalidateQueries({ queryKey: [key] }),
        ),
      );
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
  // The map loads/polls the shared queries for all five counts. Observe only
  // this panel's scope without starting another polling/fetch cycle.
  const coverage = useTrainerCoverage(ids, false);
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
  const runLearnerSearch = () => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  };
  const entryApplied = useRef<string | null>(null);
  useEffect(() => {
    if (!initialCase || entryApplied.current === initialCase.caseId) return;
    const row = actionableLearners.find(
      (entry) =>
        entry.item.learner.id === initialCase.learnerId &&
        entry.cases.some((c) => c.id === initialCase.caseId),
    );
    if (!row) return;
    entryApplied.current = initialCase.caseId;
    setLearnerId(initialCase.learnerId);
    setSelectedInstructorId(row.context.instructor.id_instructor);
    setScheduleId(initialCase.scheduleId);
  }, [initialCase, actionableLearners]);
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
    (isReallocated
      ? affected.data?.instructor.car_make
      : classInstructor?.car_make);
  const languages = selected?.learner.coverage_preferences?.languages ?? [];
  const canSearch =
    !!schedule &&
    !isReallocated &&
    !selected?.unconfirmedScheduleIds?.includes(schedule.id);
  const search = useQuery({
    ...replacementQueryOptions(schedule?.id ?? 0),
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
  }, [selected?.learner.id, selectedInstructorId]);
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
        ? (searchResult?.candidates.map((c) => c.id) ?? [])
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
  const reason = choice?.subject === subject ? choice.reason : "";
  useEffect(
    () => setChoice(null),
    [learnerId, selectedInstructorId, scheduleId, sourceId, replacementId],
  );
  const candidates = searchResult?.candidates ?? [];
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
    access.canReassign &&
    canSearch &&
    !!candidate &&
    !!selectedSlot &&
    !!reason.trim() &&
    reason.trim().length <= 480 &&
    !mutation.isPending &&
    !search.isFetching &&
    !search.error;
  const escalationResolved = (status: string | undefined) => {
    if (!alive.current) return;
    setNotice(
      status === "awaiting_acceptance"
        ? "Escalation updated. Instructor confirmation pending."
        : "Escalation resolved.",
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
        reason: reason.trim(),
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

  return (
    <section
      aria-label={viewLabel}
      className="absolute bottom-3 right-14 top-14 z-20 flex w-96 max-w-[calc(100%-4.5rem)] flex-col rounded-md border bg-background shadow-lg"
    >
      <div className="flex items-center justify-between border-b p-3">
        <div>
          <h2 className="text-sm font-semibold">
            {viewLabel}{" "}
            <span className="tabular-nums">
              (
              {affected.isLoading || affected.error || incompleteQueue
                ? "—"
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
        <div className="flex items-center gap-1">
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
      </div>
      {usesLocalTrainerData && (
        <p
          data-testid="coverage-data-source"
          className="border-b bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
        >
          Local database — separate from production; production edits are not
          synced here. Compare these classes with{" "}
          <a
            href="/admin/schedules"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-foreground underline"
          >
            local Schedule Management
          </a>
          .
        </p>
      )}
      {!selected && (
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
        className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 text-sm"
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
          actionableLearners.length === 0 && (
            <p role="status">
              {view === "stuck"
                ? "No stuck learners"
                : view === "no_replacement"
                  ? "No learners are awaiting a replacement escalation"
                  : view === "pending"
                    ? "No learners are awaiting reallocation"
                    : view === "reallocated"
                      ? "No learners have a completed reassignment with a scheduled class"
                      : "No learners have affected upcoming classes"}{" "}
              {instructorId ? "for this instructor" : "across instructors"}.
            </p>
          )}
        {!selected &&
          learnerSearch &&
          !affected.isLoading &&
          !affected.error &&
          actionableLearners.length > 0 && (
            <p role="status" className="text-xs text-muted-foreground">
              {matchingLearnerCount
                ? `Showing ${matchingLearnerCount} of ${countCoverageLearners(queueRows, view)} learners`
                : "No learners match your search."}
            </p>
          )}
        {!selected &&
          matchingLearners.map(
            ({ item, context, cases, allSchedules, unverifiedSchedules }) => (
              <button
                type="button"
                key={`${context.instructor.id_instructor}:${item.learner.id}`}
                data-testid="trainer-learner-row"
                data-instructor-id={context.instructor.id_instructor}
                disabled={mutation.isPending}
                className="w-full space-y-1.5 rounded border p-3 text-left hover:bg-accent"
                onClick={() => {
                  mutation.reset();
                  setNotice("");
                  setLearnerId(item.learner.id);
                  setSelectedInstructorId(context.instructor.id_instructor);
                  const highlighted = item.schedules.find((s) =>
                    cases.some(
                      (c) =>
                        c.schedule_id === s.id &&
                        (view === "no_replacement"
                          ? c.no_replacement
                          : view === "stuck"
                            ? ["rejected", "expired"].includes(c.status)
                            : false),
                    ),
                  );
                  setScheduleId(
                    highlighted?.id ?? item.schedules[0]?.id ?? null,
                  );
                  onSelectInstructor?.(context.instructor.id_instructor);
                  onSelectReplacement(null);
                }}
              >
                <p>
                  <span
                    data-testid="trainer-learner-name"
                    className="inline-block rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-foreground"
                  >
                    {item.learner.name}
                  </span>
                </p>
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
                  {item.coverageStatus === "reallocated" ? "Class:" : "Next:"}{" "}
                  {slotLabel(item.schedules[0])}
                </p>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span
                    data-testid="coverage-progress-status"
                    className="rounded bg-muted px-1.5 py-0.5"
                  >
                    {item.coverageStatus === "reallocated"
                      ? "Reallocated"
                      : view === "no_replacement"
                        ? "No Replacement Found"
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
                      {allSchedules.length} total affected with this trainer
                    </span>
                  )}
                  {unverifiedSchedules.length > 0 && (
                    <span className="font-medium text-amber-700">
                      {unverifiedSchedules.length} not verified
                    </span>
                  )}
                </div>
              </button>
            ),
          )}
        {selected && (
          <div data-testid="reallocation-learner-detail" className="space-y-2">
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
            <h3>
              <span
                data-testid="trainer-learner-name"
                className="inline-block rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-foreground"
              >
                {selected.learner.name}
              </span>
            </h3>
            <p>{selected.learner.pick_up_location ?? selected.learner.area}</p>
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
            <p className="text-xs">
              Classes remaining: {selected.learner.remaining_classes} lesson
              hours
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
                    {selectedRow.allSchedules.length} in {viewLabel}. Other
                    affected classes are listed below, not dropped.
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
                {languages.length > 0 && <>Languages: {languages.join(", ")}</>}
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
                Phase 0 history: {detection.reschedule_count} reschedule(s) ·{" "}
                {detection.trainer_missed_count} trainer-caused missed class(es)
              </p>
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
            {!!selectedRow?.cases.length && (
              <div
                className="space-y-1 rounded border p-2 text-xs"
                data-testid="coverage-case-status"
              >
                {selectedRow.cases.map((c) => {
                  const caseClass = selected.schedules.find(
                    (s) => s.id === c.schedule_id,
                  );
                  return (
                    <p key={c.id}>
                      {caseClass && `${caseClassLabel(caseClass)} · `}
                      {caseStatusLabel(c.status)}
                    </p>
                  );
                })}
              </div>
            )}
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
            {canSearch && search.isFetching && (
              <p className="flex items-center gap-2 text-xs">
                <Loader2 className="h-3 w-3 animate-spin" />
                Checking server availability…
              </p>
            )}
            {canSearch && search.error && (
              <p role="alert">{search.error.message}</p>
            )}
            {!isReallocated && filteredQueue && (
              <p className="text-xs text-muted-foreground">
                The class selector only shows {viewLabel} classes. See the full
                affected-class breakdown above for other classes.
              </p>
            )}
            {canSearch && searchResult && (
              <>
                <h3 className="font-medium">
                  Eligible Replacement Instructors
                </h3>
                {!searchResult.candidates.length && (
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
                            Next: {replacementSlotLabel(orderSlots(c.slots)[0])}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            Workload on first available day:{" "}
                            {c.workload ?? "not recorded"} · {c.slots.length}{" "}
                            available {c.slots.length === 1 ? "slot" : "slots"}
                          </p>
                        </button>
                        {candidate?.id === c.id && (
                          <ReplacementSlots
                            key={`${scheduleId}:${c.id}`}
                            candidate={candidate}
                            disabled={mutation.isPending}
                            selectedSlot={selectedSlot}
                            onSelectSlot={(slot) =>
                              setChoice({ subject, slot, reason: "" })
                            }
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
                {candidates.length > 0 && (
                  <TrainerCoveragePermissionGate permission="trainer_coverage_reassign">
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
                          <label className="block text-xs">
                            Reason (required)
                            <textarea
                              aria-label="Reason"
                              required
                              maxLength={480}
                              disabled={mutation.isPending}
                              value={reason}
                              onChange={(e) =>
                                setChoice((current) =>
                                  current?.subject === subject
                                    ? { ...current, reason: e.target.value }
                                    : current,
                                )
                              }
                              className="mt-1 w-full rounded border bg-background p-2"
                            />
                          </label>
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
                  </TrainerCoveragePermissionGate>
                )}
              </>
            )}
            {canSearch &&
              schedule &&
              hasOpenEscalation &&
              access.canEscalate && (
                <EscalationResolution
                  key={schedule.id}
                  schedule={schedule}
                  onResolved={escalationResolved}
                />
              )}
          </div>
        )}
      </div>
    </section>
  );
}
