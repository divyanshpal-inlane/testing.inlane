// Compatibility boundary: browser + Edge Function use the same availability
// engine. Leave searches request exact slots; reallocation alternatives must
// fit the learner's saved availability and all existing instructor constraints.
import { isInstructorUnavailableForCoverage } from "../../constants/instructorStatus";
import { findTrainerReplacements } from "../sales-dashboard/availability";
import { istTodayISO, timeToMinutes } from "../sales-dashboard/validation";
import { isActionableCoverageClass } from "./class-state";
import { isRecoveryCaseStatus } from "./queue";
import { affectedPairSignal } from "./signals";
import type {
  AffectedContext,
  AffectedResponse,
  CoverageLeave,
  CoverageSchedule,
  ReallocationContext,
  ReplacementCandidate,
  ReplacementResponse,
  ReplacementSlot,
} from "./types";
export {
  findExactSlotReplacements,
  instructorWindows,
  learnerPoint,
  radiusFallback,
  radiusStageFor,
  replacementRankGroup,
} from "../sales-dashboard/availability";
export type {
  AffectedResponse,
  CoverageLearner,
  ReplacementResponse,
  ReplacementSlot,
} from "./types";
export { istTodayISO };
export { rescheduleWindowDays } from "../sales-dashboard/availability";
export {
  AUDIT_REASON_MAX,
  CHANGE_CONTEXT_MAX,
  describeReassignmentAudit,
  formatReassignmentReason,
  RESPONSIBLE_PARTIES,
} from "./change-reason";
export {
  describeNotificationOutcome,
  normalizeNotificationState,
  normalizeNotificationStates,
  notificationButtonState,
  OVERALL_NOTIFICATION_LABEL,
  overallNotificationStatus,
} from "./notification-state";
export { buildCoverageProgress } from "./progress";
export {
  countCoverageLearners,
  countReallocatedRecords,
  coverageQueueRows,
  inCoverageView,
  isOpenNoReplacementCase,
  matchesTrainerQuery,
  reallocatedRecords,
} from "./queue";
const clock = (value: unknown) =>
  typeof value === "string" ? timeToMinutes(value) : NaN;
const timed = (s: CoverageSchedule) =>
  Number.isFinite(clock(s.start_time)) &&
  Number.isFinite(clock(s.end_time)) &&
  clock(s.start_time) < clock(s.end_time);
export function isReallocationSource(
  record: Parameters<typeof isInstructorUnavailableForCoverage>[0],
): boolean {
  return isInstructorUnavailableForCoverage(record);
}
function approvedLeaveOverlaps(
  instructorId: string,
  schedule: CoverageSchedule,
  leaves: CoverageLeave[],
): boolean {
  return leaves.some((leave) => {
    if (
      (leave.status !== undefined && leave.status !== "approved") ||
      leave.instructor_id !== instructorId ||
      typeof leave.from_date !== "string" ||
      typeof leave.to_date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(leave.from_date) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(leave.to_date) ||
      leave.from_date > leave.to_date ||
      leave.from_date > schedule.date ||
      leave.to_date < schedule.date
    )
      return false;
    if (leave.all_day === true) return true;
    const start = clock(leave.start_time),
      end = clock(leave.end_time);
    return (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      start >= 0 &&
      end <= 1440 &&
      start < end &&
      start < clock(schedule.end_time) &&
      clock(schedule.start_time) < end
    );
  });
}
export function affectedLearners(
  context: AffectedContext,
  now = new Date(),
): AffectedResponse {
  const i = context.instructor;
  const unavailableByStatus = isReallocationSource(i);
  const learners = context.learners
    .filter((l) => l.enabled !== false)
    .flatMap((learner) => {
      const detection = affectedPairSignal(
        context.detection_signals,
        i.id_instructor,
        learner.id,
      );
      const schedules = context.schedules
        .filter((s) => {
          const caseState = context.cases?.find((c) => c.schedule_id === s.id);
          const recovery = isRecoveryCaseStatus(caseState?.status);
          const startsAt = timed(s)
            ? Date.parse(`${s.date}T${s.start_time}+05:30`)
            : NaN;
          return (
            s.learner_id === learner.id &&
            s.instructor_id === i.id_instructor &&
            isActionableCoverageClass(s, recovery) &&
            Number.isFinite(startsAt) &&
            startsAt > now.getTime() &&
            (unavailableByStatus ||
              detection ||
              approvedLeaveOverlaps(i.id_instructor, s, context.leaves))
          );
        })
        .sort((a, b) =>
          `${a.date}${a.start_time}`.localeCompare(`${b.date}${b.start_time}`),
        );
      // Context RPC filters by actual class enrollment/payment. Remaining hours
      // or unscheduled historical cases alone do not identify affected classes.
      if (!schedules.length) return [];
      const urgent =
        Date.parse(`${schedules[0].date}T${schedules[0].start_time}+05:30`) -
          now.getTime() <
        24 * 3600000;
      return [
        {
          learner,
          schedules,
          ...(detection ? { detection } : {}),
          risk: urgent
            ? ("At Risk" as const)
            : ("Reallocation Required" as const),
          reallocationStatus: context.cases?.some(
            (c) =>
              schedules.some((s) => s.id === c.schedule_id) &&
              c.status === "no_replacement",
          )
            ? "No Replacement"
            : "Reallocation Required",
        },
      ];
    });
  return {
    instructor: i,
    learners,
    history: context.history,
  };
}
// Normal coverage assignment never changes the appointment. Ranking and
// filtering remain in the same engine used by leave and alternative searches.
export function findBestReplacements(
  context: ReallocationContext,
  now = new Date(),
) {
  return findTrainerReplacements(context, now, "coverage");
}
export function findReplacements(
  context: ReallocationContext,
  now = new Date(),
) {
  // Reuse the existing distance/workload comparator without coverage mode's
  // fixed appointment or three-result truncation.
  return findTrainerReplacements(context, now, "alternatives", true);
}
// Keep the affected class at its EXACT saved date/time and change only the
// instructor. Same eligibility rules as every other search (verified service
// area, active status, availability, conflicts, leave, vehicle, capacity); only
// the learner's selected-window gate is skipped, because the class already
// exists at this time.
export function findSameTimeReplacements(
  context: ReallocationContext,
  now = new Date(),
) {
  return findTrainerReplacements(context, now, "exact", true);
}
// Trainer Reallocation discovery (Affected Learners): EVERY active, non-backup
// instructor, with no service-area / vehicle / transmission / language
// exclusion and no early stop at the first radius stage. Instructors who cannot
// take the class right now are listed with their reasons and NO slots, so only
// a genuinely valid interval can ever be selected or assigned. The learner's
// selected availability, bookings and travel buffer, leave / calendar, daily
// capacity and learner constraints are the same checks as every other search.
export function findBroadReplacements(
  context: ReallocationContext,
  now = new Date(),
) {
  return findTrainerReplacements(context, now, "alternatives", true, {
    broad: true,
  });
}
// The broad learner-window search PLUS the unchanged class time, merged so each
// instructor appears once (see withSameTimeOptions).
export function findAllInstructorReplacements(
  context: ReallocationContext,
  now = new Date(),
) {
  return withSameTimeOptions(
    findBroadReplacements(context, now),
    findTrainerReplacements(context, now, "exact", true, { broad: true }),
  );
}
// An instructor who can take the class (has a slot) is a REPLACEMENT OPTION. An
// instructor who is merely listed is not: classification and bulk suggestions
// must count only these.
export const hasAssignableSlot = (c: Pick<ReplacementCandidate, "slots">) =>
  c.slots.length > 0;
const slotKey = (s: ReplacementSlot) =>
  `${s.date}|${s.start_time}|${s.end_time}`;
// The reschedule search PLUS the unchanged-time option. It never invents a slot:
// it only unions two results of the same engine, once per instructor.
// Canonical alternatives keep their order; instructors who are free only at the
// saved time are appended in the same-time search's own (distance-first) order.
// (In a broad search both results list the same instructors, so nobody is
// appended and the broad ranking is preserved.)
export function withSameTimeOptions(
  ranked: ReplacementResponse,
  sameTime: ReplacementResponse,
): ReplacementResponse {
  const merged = ranked.candidates.map((c) => ({
    ...c,
    slots: c.slots.map((s) => ({ ...s })),
  }));
  const byId = new Map(merged.map((c) => [c.id, c]));
  const extra: ReplacementCandidate[] = [];
  for (const candidate of sameTime.candidates) {
    const existing = byId.get(candidate.id);
    if (!existing) {
      extra.push({
        ...candidate,
        slots: candidate.slots.map((s) => ({ ...s, preferred: false })),
      });
      continue;
    }
    for (const slot of candidate.slots)
      if (!existing.slots.some((s) => slotKey(s) === slotKey(slot)))
        existing.slots.push({ ...slot, preferred: false });
    // A slot found by either search makes the instructor assignable; otherwise
    // both searches' reasons are kept (at most three).
    if (existing.slots.length) delete existing.unassignableReasons;
    else if (candidate.unassignableReasons?.length)
      existing.unassignableReasons = [
        ...new Set([
          ...(existing.unassignableReasons ?? []),
          ...candidate.unassignableReasons,
        ]),
      ].slice(0, 3);
  }
  return {
    ...ranked,
    marketSearchComplete:
      ranked.marketSearchComplete === false ||
      sameTime.marketSearchComplete === false
        ? false
        : ranked.marketSearchComplete,
    candidates: [...merged, ...extra],
  };
}
// Manual override for an escalated class: the SAME class date/time, service
// area relaxed, every other availability/double-booking rule intact, nearest
// instructor first with no radius staging.
export function findOverrideReplacements(
  context: ReallocationContext,
  now = new Date(),
) {
  return findTrainerReplacements(context, now, "override", true);
}
// Reschedule for an escalated class: the learner's selected availability gates
// every slot in the reschedule window; the normal service area still applies.
export function findRescheduleReplacements(
  context: ReallocationContext,
  now = new Date(),
) {
  return findTrainerReplacements(context, now, "reschedule", true);
}
