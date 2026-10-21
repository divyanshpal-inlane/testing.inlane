import { isValidDateISO, timeToMinutes } from "../sales-dashboard/validation";
import { isCoverageClassBlocked } from "./class-state";
import type {
  AffectedLearner,
  AffectedResponse,
  ReallocationProgress,
  ReassignedClass,
} from "./types";

// A committed audit alone is NOT completion. The actual class must still be
// scheduled with the audited replacement, for the same learner. A completed
// or already-started class is also proof that assignment/scheduling succeeded.
function confirmedClass(e: ReassignedClass, sourceId: string, now: Date) {
  const s = e.schedule;
  if (
    !s ||
    !e.audit_id ||
    e.original_instructor_id !== sourceId ||
    e.new_instructor_id === sourceId ||
    s.id !== e.schedule_id ||
    s.learner_id !== e.learner_id ||
    s.instructor_id !== e.new_instructor_id ||
    !["booked", "reschedule_requested", "completed"].includes(s.status ?? "") ||
    s.isTentative ||
    isCoverageClassBlocked(s) ||
    (s.ended_at && s.status !== "completed") ||
    !isValidDateISO(s.date) ||
    !s.start_time ||
    !s.end_time ||
    !Number.isFinite(Date.parse(e.reassigned_at))
  )
    return false;
  const start = timeToMinutes(s.start_time),
    end = timeToMinutes(s.end_time);
  return (
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start >= 0 &&
    end <= 1440 &&
    start < end &&
    (s.status === "completed" ||
      (s.started_at
        ? Number.isFinite(Date.parse(s.started_at)) &&
          Date.parse(s.started_at) <= now.getTime()
        : Date.parse(`${s.date}T${s.start_time}+05:30`) > now.getTime()))
  );
}

export function buildCoverageProgress(
  affected: AffectedResponse,
  progress: ReallocationProgress,
  now = new Date(),
): AffectedResponse {
  const rows = new Map<string, AffectedLearner>(
    affected.learners.map((row) => [
      row.learner.id,
      {
        ...row,
        schedules: [...row.schedules],
        coverageStatus: "pending",
        reallocatedClasses: [],
        unconfirmedScheduleIds: [],
      },
    ]),
  );
  const learners = new Map(progress.learners.map((l) => [l.id, l]));
  const seen = new Set<number>();
  for (const evidence of progress.reassignments) {
    if (
      seen.has(evidence.schedule_id) ||
      !confirmedClass(evidence, affected.instructor.id_instructor, now)
    )
      continue;
    const learner = learners.get(evidence.learner_id);
    if (!learner || learner.enabled === false) continue;
    seen.add(evidence.schedule_id);
    let row = rows.get(learner.id);
    if (!row) {
      row = {
        learner,
        schedules: [],
        coverageStatus: evidence.awaiting_acceptance
          ? "pending"
          : "reallocated",
        reallocatedClasses: [],
        unconfirmedScheduleIds: [],
        risk: evidence.awaiting_acceptance
          ? "Reallocation Required"
          : "Reallocated",
        reallocationStatus: evidence.awaiting_acceptance
          ? "Reallocation Pending"
          : "Reallocated",
      };
      rows.set(learner.id, row);
    }
    if (evidence.awaiting_acceptance) {
      if (row.coverageStatus === "reallocated") row.schedules = [];
      row.coverageStatus = "pending";
      row.risk = "Reallocation Required";
      row.reallocationStatus = "Reallocation Pending";
      row.unconfirmedScheduleIds!.push(evidence.schedule_id);
      row.schedules.push(evidence.schedule);
      continue;
    }
    row.reallocatedClasses!.push(evidence);
    // Partial reassignments stay Pending until no affected class remains.
    if (row.coverageStatus === "reallocated")
      row.schedules.push(evidence.schedule);
  }
  for (const row of rows.values()) {
    row.reallocatedClasses?.sort((a, b) =>
      `${a.schedule.date}${a.schedule.start_time}`.localeCompare(
        `${b.schedule.date}${b.schedule.start_time}`,
      ),
    );
    row.schedules.sort((a, b) =>
      `${a.date}${a.start_time}`.localeCompare(`${b.date}${b.start_time}`),
    );
  }
  return { ...affected, learners: [...rows.values()] };
}
