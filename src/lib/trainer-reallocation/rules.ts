// Compatibility boundary: browser + Edge Function use the same availability
// engine. Leave searches request exact slots; reallocation alternatives must
// fit the learner's saved availability and all existing instructor constraints.
import { isInstructorUnavailableForCoverage } from "../../constants/instructorStatus";
import { findTrainerReplacements } from "../sales-dashboard/availability";
import { istTodayISO, timeToMinutes } from "../sales-dashboard/validation";
import { isActionableCoverageClass } from "./class-state";
import { isStuckCase } from "./queue";
import { affectedPairSignal } from "./signals";
import type {
  AffectedContext,
  AffectedResponse,
  CoverageLeave,
  CoverageSchedule,
  ReallocationContext,
} from "./types";
export {
  findExactSlotReplacements,
  instructorWindows,
  learnerPoint,
  radiusFallback,
} from "../sales-dashboard/availability";
export type {
  AffectedResponse,
  CoverageLearner,
  ReplacementResponse,
  ReplacementSlot,
} from "./types";
export { istTodayISO };
export { rescheduleWindowDays } from "../sales-dashboard/availability";
export { buildCoverageProgress } from "./progress";
export {
  breachedSlaCases,
  canonicalStuckLearnerIds,
  countCoverageLearners,
  coverageQueueRows,
  inCoverageView,
  isOpenNoReplacementCase,
  isStuckCase,
  isStuckLearner,
  matchesTrainerQuery,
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
          const recovery = isStuckCase(caseState?.status);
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
            : context.cases?.some(
                  (c) =>
                    schedules.some((s) => s.id === c.schedule_id) &&
                    isStuckCase(c.status),
                )
              ? "Stuck"
              : "Reallocation Required",
        },
      ];
    });
  // Canonical six-condition/SLA projection, computed once in SQL for this
  // exact source instructor. Passed through unchanged; never recomputed here.
  return {
    instructor: i,
    learners,
    history: context.history,
    stuck: context.stuck,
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
