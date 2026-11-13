import type { CoverageSchedule } from "./types";

// Per-class operational holds, not a learner's historical trainer or overall
// remaining hours. Shared by discovery, matching and reassignment evidence.
export function isCoverageClassBlocked(schedule: CoverageSchedule): boolean {
  return (
    schedule.payment_locked === true ||
    schedule.status === "paused" ||
    schedule.status === "pending_payment" ||
    schedule.pause_reason?.trim().toLowerCase() === "payment"
  );
}

// One movable-class rule for discovery, search and cached queue projection.
// Completed/started lessons never supply a learner's current affected trainer.
export function isActionableCoverageClass(
  schedule: CoverageSchedule,
  recovery = false,
): boolean {
  return (
    (["booked", "reschedule_requested"].includes(schedule.status ?? "") ||
      (recovery && schedule.status === "cancelled")) &&
    !schedule.isTentative &&
    !schedule.started_at &&
    !schedule.ended_at &&
    !isCoverageClassBlocked(schedule)
  );
}
