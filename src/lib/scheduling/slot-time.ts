// The operating time zone is India (the database compares class times in 'Asia/Kolkata'), whatever the
// browser's own time zone is.
const IST_OFFSET = "+05:30";

/** True when a class starting at `date` + `startTime` (IST, "HH:MM[:SS]") is not in the future any more. */
export function slotHasPassed(
  date: string | null | undefined,
  startTime: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!date || !startTime) return false;
  const hhmmss =
    startTime.length === 5 ? `${startTime}:00` : startTime.slice(0, 8);
  const start = new Date(`${date}T${hhmmss}${IST_OFFSET}`).getTime();
  return Number.isFinite(start) && start <= now;
}
