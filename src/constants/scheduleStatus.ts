// Schedule is legacy nullable text, NOT a database enum. Preserve valid older
// values; missed is a final, non-completed outcome pending responsibility review.
export const NON_OCCUPYING_SCHEDULE_STATUSES = [
  "cancelled",
  "rejected",
  "missed",
  // Keep the learner's lesson visible while releasing the instructor slot.
  "unassigned",
] as const;
export const isCompletedSchedule = (status: string | null | undefined) =>
  status === "completed";
export const isMissedSchedule = (status: string | null | undefined) =>
  status === "missed";
export const canStartSchedule = (status: string | null | undefined) =>
  status === "booked";
export const blocksInstructorSlot = (status: string | null | undefined) =>
  !NON_OCCUPYING_SCHEDULE_STATUSES.some(
    (nonOccupying) => nonOccupying === status?.trim().toLowerCase(),
  );
