import { blocksInstructorSlot } from "@/constants/scheduleStatus";
import { isTimeUnavailable } from "@/lib/sales-dashboard/availability";

import { timetableMinute, validTimetableInterval } from "./timetable";
import type { ReplacementSlot } from "./types";

// One of the LEARNER's classes (any instructor), shown on the learner grid.
export interface LearnerClass {
  id: number;
  learner_id: string;
  instructor_id: string | null;
  date: string;
  start_time: string;
  end_time: string;
  status: string | null;
  isTentative: boolean | null;
}

const DAY_NAMES = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const dayName = (date: string) =>
  DAY_NAMES[new Date(`${date}T12:00:00Z`).getUTCDay()];

// The learner's other (not affected, not tentative) classes, like the blue
// "Scheduled Lessons" cells of Reschedule Request.
export function otherLearnerClasses(
  classes: readonly LearnerClass[],
  affectedIds: ReadonlySet<number>,
) {
  return classes.filter(
    (row) =>
      !affectedIds.has(row.id) &&
      !row.isTentative &&
      blocksInstructorSlot(row.status) &&
      validTimetableInterval(row),
  );
}

export const coversMinute = (
  row: { date: string; start_time: string; end_time: string },
  date: string,
  minute: number,
) =>
  row.date === date &&
  timetableMinute(row.start_time) <= minute &&
  timetableMinute(row.end_time) > minute;

// The learner marked this time as unavailable (same stored shapes the
// instructor availability uses).
export const learnerUnavailableAt = (
  unavailability: unknown[] | null | undefined,
  date: string,
  minute: number,
) => isTimeUnavailable(unavailability, date, dayName(date), minute);

// Not a matcher: only REMOVES server-returned starts that collide with the
// learner's own other classes or marked-unavailable times.
export function excludeLearnerConflicts(
  slots: readonly ReplacementSlot[],
  others: readonly LearnerClass[],
  unavailability: unknown[] | null | undefined,
) {
  return slots.filter((slot) => {
    if (!validTimetableInterval(slot)) return false;
    const start = timetableMinute(slot.start_time);
    const end = timetableMinute(slot.end_time);
    if (
      others.some(
        (row) =>
          row.date === slot.date &&
          timetableMinute(row.start_time) < end &&
          timetableMinute(row.end_time) > start,
      )
    )
      return false;
    for (let minute = start; minute < end; minute += 30)
      if (learnerUnavailableAt(unavailability, slot.date, minute)) return false;
    return true;
  });
}

const PREFERENCE_DAY_LABELS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const hourLabel = (hour: number) =>
  hour % 24 === 0
    ? "12 AM"
    : hour < 12
      ? `${hour} AM`
      : hour === 12
        ? "12 PM"
        : `${hour - 12} PM`;

// Read-only summary of the learner's saved timing choices (schedule_preferences:
// Sunday = 0, "6-9" hour blocks), for display next to their weekly grid. It
// merges only touching/overlapping choices and ignores malformed rows, exactly
// like the matcher's own window parsing; it never invents availability.
export function summarizePreferenceWindows(
  preferences:
    | readonly { day_of_week: number; time_slot: string }[]
    | null
    | undefined,
): { day: string; windows: string[] }[] {
  const byDay = new Map<number, { start: number; end: number }[]>();
  for (const p of Array.isArray(preferences) ? preferences : []) {
    if (
      !p ||
      !Number.isInteger(p.day_of_week) ||
      p.day_of_week < 0 ||
      p.day_of_week > 6 ||
      typeof p.time_slot !== "string" ||
      !/^\d{1,2}-\d{1,2}$/.test(p.time_slot)
    )
      continue;
    const [start, end] = p.time_slot.split("-").map(Number);
    if (start < 0 || end > 24 || start >= end) continue;
    byDay.set(p.day_of_week, [
      ...(byDay.get(p.day_of_week) ?? []),
      { start, end },
    ]);
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => a - b)
    .map(([day, windows]) => {
      const merged: { start: number; end: number }[] = [];
      for (const window of windows.sort((a, b) => a.start - b.start)) {
        const last = merged[merged.length - 1];
        if (last && window.start <= last.end)
          last.end = Math.max(last.end, window.end);
        else merged.push({ ...window });
      }
      return {
        day: PREFERENCE_DAY_LABELS[day],
        windows: merged.map((w) => `${hourLabel(w.start)}–${hourLabel(w.end)}`),
      };
    });
}

// Every reason a Learner's Selected Time Slots cell is (or is not) a usable
// reallocation option, in the SAME priority order as the grid's own colour
// ternary (AffectedLearnerReplacementDetail) so the text and the colour never
// disagree. Pure and read-only: it only explains an already-computed cell, it
// never decides eligibility itself.
export function learnerCellStatus({
  hasInstructorSelected,
  hasEligibleSlot,
  isSelected,
  isPast,
  isLearnerClass,
  isAffected,
  isTentative,
  isLearnerBlocked,
  isPreferred,
  isSameAsAffected,
}: {
  hasInstructorSelected: boolean;
  hasEligibleSlot: boolean;
  isSelected: boolean;
  isPast: boolean;
  isLearnerClass: boolean;
  isAffected: boolean;
  isTentative: boolean;
  isLearnerBlocked: boolean;
  isPreferred: boolean;
  isSameAsAffected: boolean;
}): string {
  if (isSelected) return "Selected";
  if (isPast) return "This time has already passed";
  // A real eligible slot (confirmed free, confirmed assignable) always takes
  // priority once reached: the only other status that can coexist with one is
  // "this is the affected class's own time" (isSameAsAffected), which changes
  // the wording below instead of hiding the slot's own availability. Every
  // other status (learner's own other class, tentative hold, learner-marked
  // unavailable) is already excluded from eligible slots upstream and can
  // never coincide with one.
  if (hasEligibleSlot) {
    if (isSameAsAffected)
      return "Available — keep the affected class at this time with the selected instructor";
    if (isPreferred)
      return "Available — within the learner's preferred hours. Select to reallocate here.";
    return "Available for this instructor at this time";
  }
  if (isLearnerClass)
    return "The learner already has another class at this time — unavailable";
  if (isAffected) return "This is the affected class being reallocated";
  if (isTentative) return "A tentative hold exists at this time — unavailable";
  if (isLearnerBlocked) return "The learner has marked this time unavailable";
  if (isPreferred)
    return hasInstructorSelected
      ? "Within the learner's preferred hours, but the selected instructor does not have this exact start available"
      : "Within the learner's preferred hours — select an instructor to see availability here";
  return "Outside the learner's preferred hours — not offered";
}
