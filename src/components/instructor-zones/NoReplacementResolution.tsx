import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import ReallocationRequestDetail from "@/components/scheduling/AffectedLearnerReplacementDetail";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/context/auth-context";
import { addDaysISO } from "@/lib/sales-dashboard/validation";
import {
  scheduleIdentity,
  schedulingQueryKeys,
} from "@/lib/scheduling/operations";
import { trainerRequest } from "@/lib/trainer-reallocation/client";
import {
  excludeLearnerConflicts,
  otherLearnerClasses,
} from "@/lib/trainer-reallocation/learner-schedule";
import {
  calendarEligibleSlots,
  replacementSlotKey,
  timetableMinute,
} from "@/lib/trainer-reallocation/timetable";
import type {
  CoverageLearner,
  CoverageSchedule,
  ReplacementResponse,
  ReplacementSlot,
} from "@/lib/trainer-reallocation/types";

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

type Mode = "override" | "reschedule";
// Mirrors the server: a justification of 3-480 characters is mandatory.
const REASON_MIN = 3;
const REASON_MAX = 480;

const sameSlot = (a: ReplacementSlot, b: ReplacementSlot) =>
  a.date === b.date &&
  a.start_time === b.start_time &&
  a.end_time === b.end_time;

/**
 * Resolves an EXISTING "No Replacement Found" case, not a level-based
 * escalation. Two ways out:
 *
 * - Manual Override: the SAME class date/time, service area relaxed, nearest
 *   instructor first. Only instructors free at that exact time are listed.
 * - Reschedule: the learner's own availability first, inside the reschedule
 *   window, so the class date/time changes to the slot Support picks.
 *
 * Nothing is written until Support confirms with a reason. Eligibility is
 * always re-derived server-side; this component only displays and submits.
 */
export default function NoReplacementResolution({
  schedule,
  caseId,
  onResolved,
  layout = "compact",
  learner,
  instructorRoster = [],
}: {
  schedule: CoverageSchedule;
  layout?: "compact" | "request";
  learner?: CoverageLearner;
  instructorRoster?: readonly { id: string; name: string; status: string }[];
  caseId?: string;
  onResolved: (status: string | undefined) => void;
}) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  // A cancelled recovery class cannot be reassigned in place: only the
  // reschedule path (which re-books it) applies there. The server enforces the
  // full booked-class rule; this only avoids offering an action that must fail.
  const canOverride = schedule.status !== "cancelled";
  const [mode, setMode] = useState<Mode>(
    canOverride ? "override" : "reschedule",
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [slot, setSlot] = useState<ReplacementSlot | null>(null);
  const [reason, setReason] = useState("");
  const submitting = useRef(false);

  const search = useQuery({
    queryKey: [
      "trainer-replacements",
      mode,
      schedule.id,
      ...(caseId ? [caseId] : []),
      user?.id,
    ],
    queryFn: ({ signal }) =>
      trainerRequest<ReplacementResponse>(
        {
          action:
            mode === "override"
              ? "overrideSearch"
              : "escalationRescheduleSearch",
          scheduleId: schedule.id,
          ...(caseId ? { caseId } : {}),
        },
        signal,
      ),
    retry: false,
    refetchInterval: 30000,
  });
  const mutation = useMutation({
    retry: false,
    mutationFn: (body: Record<string, unknown>) => {
      return trainerRequest<{ status?: string }>(body);
    },
    onSuccess: async (data) => {
      // Completion comes only from the refreshed committed records. A booked
      // slot must never reappear, so cached candidate searches are cleared.
      await Promise.all(
        schedulingQueryKeys.map((key) =>
          queryClient.invalidateQueries({ queryKey: [key] }),
        ),
      );
      void queryClient.resetQueries({ queryKey: ["trainer-replacements"] });
      onResolved(data?.status);
    },
    onError: () => {
      void queryClient.resetQueries({ queryKey: ["trainer-replacements"] });
      void queryClient.invalidateQueries({ queryKey: ["trainer-coverage"] });
    },
  });

  const candidates = search.data?.candidates ?? [];
  // The one empty-result reason Support can fix themselves: the reschedule
  // search fails closed rather than guessing when no availability is recorded.
  const missingAvailability = Object.keys(search.data?.reasons ?? {}).some(
    (reason) => /availability missing or invalid/i.test(reason),
  );
  const candidate = candidates.find((c) => c.id === selectedId);
  const chosenSlot =
    mode === "reschedule" &&
    candidate &&
    slot &&
    candidate.slots.some((s) => sameSlot(s, slot))
      ? slot
      : null;
  const requestView = layout === "request" && !!learner;
  const subject = `${mode}:${schedule.id}:${selectedId}`;
  const [week, setWeek] = useState<{ subject: string; start: string } | null>(
    null,
  );
  const weekStart =
    week?.subject === subject
      ? week.start
      : (orderSlots(candidate?.slots ?? [])[0]?.date ?? schedule.date);
  const calendar = useReallocationTimetable(
    user?.id,
    candidate?.id,
    weekStart,
    requestView && !search.error,
  );
  const profile = useReallocationInstructorDetails(
    user?.id,
    candidate?.id,
    requestView && !search.error,
  );
  const learnerClasses = useReallocationLearnerSchedule(
    user?.id,
    learner?.id,
    weekStart,
    requestView && !search.error,
  );
  const affectedIds = new Set([schedule.id]);
  const needsLearnerSchedule = mode === "reschedule";
  const calendarSlots =
    requestView && Array.isArray(calendar.data)
      ? calendarEligibleSlots(
          candidate?.slots ?? [],
          calendar.data,
          weekStart,
          addDaysISO(weekStart, 6),
        )
      : [];
  // Rescheduling to a NEW time respects the learner's own classes and marked
  // unavailable times, like Reschedule Request. Manual Override keeps the
  // class's exact existing time, so it is never narrowed by them.
  const allowedSlots = !needsLearnerSchedule
    ? calendarSlots
    : learnerClasses.data
      ? excludeLearnerConflicts(
          calendarSlots,
          otherLearnerClasses(learnerClasses.data, affectedIds),
          learner?.unavailability,
        )
      : [];
  const originalSlot = allowedSlots.find(
    (s) =>
      s.date === schedule.date &&
      schedule.start_time &&
      schedule.end_time &&
      timetableMinute(s.start_time) === timetableMinute(schedule.start_time) &&
      timetableMinute(s.end_time) === timetableMinute(schedule.end_time),
  );
  const displayedSlot =
    mode === "override" ? (originalSlot ?? null) : chosenSlot;
  const verified =
    (!needsLearnerSchedule ||
      (learnerClasses.isSuccess &&
        !learnerClasses.isFetching &&
        !learnerClasses.error)) &&
    calendar.isSuccess &&
    !calendar.isFetching &&
    !calendar.error &&
    profile.isSuccess &&
    !profile.isFetching &&
    !profile.error &&
    isCurrentReplacementActive(profile.data) &&
    !!displayedSlot &&
    allowedSlots.some(
      (s) => replacementSlotKey(s) === replacementSlotKey(displayedSlot),
    );
  const trimmed = reason.trim();
  const reasonValid =
    trimmed.length >= REASON_MIN && trimmed.length <= REASON_MAX;
  const ready =
    !!candidate &&
    (mode === "override" || !!chosenSlot) &&
    reasonValid &&
    (!requestView || verified) &&
    !mutation.isPending &&
    !search.isFetching &&
    !search.error;

  const switchMode = (next: Mode) => {
    if (next === mode || mutation.isPending) return;
    setMode(next);
    setSelectedId(null);
    setSlot(null);
    setReason("");
    mutation.reset();
  };
  const confirm = async () => {
    if (!ready || !candidate || submitting.current) return;
    submitting.current = true;
    try {
      await mutation.mutateAsync({
        action: mode === "override" ? "overrideAssign" : "escalationReschedule",
        scheduleId: schedule.id,
        ...(caseId ? { caseId } : {}),
        replacementId: candidate.id,
        ...(mode === "reschedule" ? { slot: chosenSlot } : {}),
        reason: trimmed,
        expected: {
          ...scheduleIdentity(schedule),
          learner_id: schedule.learner_id,
        },
      });
    } catch {
      /* The mutation error is shown; never optimistically complete. */
    } finally {
      submitting.current = false;
    }
  };

  const noun = mode === "override" ? "Manual Override" : "Reschedule";
  const confirmation = (
    <>
      {mutation.error && (
        <p role="alert">
          {mutation.error instanceof Error
            ? mutation.error.message
            : `${noun} failed. Refresh and try again.`}
        </p>
      )}

      {candidate && (mode === "override" || chosenSlot) && (
        <div
          data-testid="escalation-confirmation"
          className="space-y-2 rounded border p-3"
        >
          <p className="text-xs font-medium" data-testid="escalation-booking">
            {candidate.name} ·{" "}
            {replacementSlotLabel(
              mode === "reschedule" && chosenSlot ? chosenSlot : schedule,
            )}
          </p>
          <label className="block text-xs">
            Reason (required)
            <textarea
              aria-label={
                mode === "override" ? "Override reason" : "Reschedule reason"
              }
              required
              maxLength={REASON_MAX}
              disabled={mutation.isPending}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="mt-1 w-full rounded border bg-background p-2"
            />
          </label>
        </div>
      )}
      <Button type="button" disabled={!ready} onClick={() => void confirm()}>
        {mutation.isPending ? `${noun}…` : `Confirm ${noun}`}
      </Button>
    </>
  );
  return (
    <section
      aria-label="Resolve No Replacement case"
      data-testid="escalation-resolution"
      className="space-y-2 rounded border p-3"
    >
      <h3 className="font-medium">Resolve No Replacement case</h3>
      <div role="group" aria-label="Resolution type" className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant={mode === "override" ? "default" : "outline"}
          aria-pressed={mode === "override"}
          disabled={mutation.isPending || !canOverride}
          title={
            canOverride
              ? undefined
              : "This class is cancelled; use Reschedule to re-book it."
          }
          onClick={() => switchMode("override")}
        >
          Manual Override
        </Button>
        <Button
          type="button"
          size="sm"
          variant={mode === "reschedule" ? "default" : "outline"}
          aria-pressed={mode === "reschedule"}
          disabled={mutation.isPending}
          onClick={() => switchMode("reschedule")}
        >
          Reschedule
        </Button>
      </div>

      <p className="text-xs text-muted-foreground">
        {mode === "override"
          ? "Same date & time · nearest first"
          : `Learner availability${
              search.data?.rescheduleWindow
                ? ` · ${search.data.rescheduleWindow.from} – ${search.data.rescheduleWindow.to}`
                : ""
            }`}
      </p>

      {search.isFetching && !search.data && (
        <p role="status" className="flex items-center gap-2 text-xs">
          <Loader2 className="h-3 w-3 animate-spin" />
          Loading…
        </p>
      )}
      {search.error && <p role="alert">{search.error.message}</p>}
      {search.data && !candidates.length && (
        <p role="status" className="text-xs">
          {search.data.marketSearchComplete === false
            ? mode === "reschedule" && missingAvailability
              ? "No learner availability on file."
              : "Could not be checked. Operations review required."
            : mode === "override"
              ? "No instructor is free at the original time."
              : "No available slots."}
        </p>
      )}

      {requestView && search.data && learner && !search.error && (
        <ReallocationRequestDetail
          key={`${mode}:${schedule.id}`}
          result={search.data}
          actions={confirmation}
          candidate={candidate}
          learner={learner}
          schedule={schedule}
          profile={profile}
          calendar={calendar}
          learnerClasses={learnerClasses}
          affectedIds={affectedIds}
          learnerScheduleRequired={needsLearnerSchedule}
          eligibleSlots={
            isCurrentReplacementActive(profile.data) ? allowedSlots : []
          }
          selectedSlot={displayedSlot}
          onInstructorSelect={(id) => {
            setSelectedId(id);
            setSlot(null);
            setReason("");
          }}
          onSlotSelect={setSlot}
          weekStart={weekStart}
          onWeekChange={(start) => {
            setWeek({ subject, start });
            setSlot(null);
            setReason("");
          }}
          instructorRoster={instructorRoster}
          disabled={
            mutation.isPending ||
            search.isFetching ||
            search.data.marketSearchComplete === false
          }
          refreshing={mutation.isPending || search.isFetching}
          onRefreshEligibility={() => void search.refetch()}
        />
      )}
      {!requestView &&
        candidates.map((c) => (
          <div
            key={c.id}
            data-testid="escalation-candidate"
            data-instructor-id={c.id}
            className="space-y-2"
          >
            <button
              type="button"
              aria-pressed={selectedId === c.id}
              disabled={mutation.isPending}
              className={`w-full space-y-1 rounded border p-3 text-left ${selectedId === c.id ? "border-primary bg-accent" : "hover:bg-accent"}`}
              onClick={() => {
                setSelectedId(c.id);
                setSlot(null);
              }}
            >
              <p className="font-semibold">
                {c.name} ·{" "}
                {c.distanceKm === null
                  ? "Distance not recorded"
                  : `${c.distanceKm.toFixed(1)} km`}
              </p>
              <p className="text-xs text-muted-foreground">
                {c.address?.trim() || "Address not recorded"}
              </p>
              {mode === "override" && c.inServiceArea === false && (
                <p
                  className="text-xs font-medium"
                  data-testid="outside-service-area"
                >
                  Outside normal service area
                </p>
              )}
              {mode === "reschedule" && (
                <p className="text-xs text-muted-foreground">
                  {c.slots.length} {c.slots.length === 1 ? "slot" : "slots"}
                </p>
              )}
            </button>
            {mode === "reschedule" && candidate?.id === c.id && (
              <ReplacementSlots
                candidate={candidate}
                disabled={mutation.isPending}
                selectedSlot={chosenSlot}
                onSelectSlot={setSlot}
                onClose={() => {
                  setSelectedId(null);
                  setSlot(null);
                }}
              />
            )}
          </div>
        ))}

      {!requestView && confirmation}
    </section>
  );
}
