import { blocksInstructorSlot } from "@/constants/scheduleStatus";
import { isValidDateISO } from "@/lib/sales-dashboard/validation";

import type { ReplacementSlot } from "./types";

export interface ReallocationAppointment {
  id: number;
  instructor_id: string;
  date: string;
  start_time: string;
  end_time: string;
  status: string | null;
  isTentative: boolean | null;
  learner: { name: string | null; area: string | null } | null;
}

export const timetableMinute = (time: string) => {
  const [hour, minute, second = 0] = time.split(":").map(Number);
  return hour * 60 + minute + second / 60;
};

export const replacementSlotKey = (slot: ReplacementSlot) =>
  `${slot.date}:${slot.start_time}:${slot.end_time}`;

export function validTimetableInterval(row: {
  date: string;
  start_time: string;
  end_time: string;
}) {
  const clock = (time: string) =>
    /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time);
  return (
    isValidDateISO(row.date) &&
    clock(row.start_time) &&
    (clock(row.end_time) ||
      row.end_time === "24:00" ||
      row.end_time === "24:00:00") &&
    timetableMinute(row.start_time) < timetableMinute(row.end_time)
  );
}

// Not a matcher. This can only REMOVE a stale/occupied interval from the
// server's allowlist, never generate another start, duration or instructor.
export function calendarEligibleSlots(
  slots: readonly ReplacementSlot[],
  appointments: readonly ReallocationAppointment[],
  from: string,
  to: string,
  now = Date.now(),
) {
  if (appointments.some((row) => !validTimetableInterval(row))) return [];
  return slots.filter(
    (slot) =>
      validTimetableInterval(slot) &&
      slot.date >= from &&
      slot.date <= to &&
      Date.parse(
        `${slot.date}T${slot.start_time.length === 5 ? slot.start_time + ":00" : slot.start_time}+05:30`,
      ) > now &&
      !appointments.some(
        (row) =>
          row.date === slot.date &&
          blocksInstructorSlot(row.status) &&
          timetableMinute(row.start_time) < timetableMinute(slot.end_time) &&
          timetableMinute(row.end_time) > timetableMinute(slot.start_time),
      ),
  );
}
