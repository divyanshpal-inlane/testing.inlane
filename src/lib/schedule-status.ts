// Statuses that mean a lesson has been removed from the calendar: it is no
// longer taught, so it must never render in a timetable and must never block a
// slot for a new booking.
//
// This is the same list the Sales Availability Dashboard reads from
// `app_settings` (`booking_flow.excluded_schedule_statuses`, see
// `useSalesData`) and the same list the DB exclusion constraint
// `schedule_no_overlap_new_rows` already ignores — so a read path that keeps
// these rows is inconsistent with the table itself. Kept in sync with the
// fallback in `supabase/functions/instructor-slot-booking/index.ts`.
export const EXCLUDED_SCHEDULE_STATUSES = ["cancelled", "rejected"] as const;

// A PostgREST `not in` value, e.g. "(cancelled,rejected)", for
// `.not("status", "in", excludeStatusFilter())`. Reads that already drop other
// statuses locally (e.g. `.neq("status", "paused")`) can pass them as `extra`
// so the two conditions live in one filter.
export function excludeStatusFilter(extra: readonly string[] = []): string {
  return `(${[...EXCLUDED_SCHEDULE_STATUSES, ...extra].join(",")})`;
}

// A lesson is "tentative" — held for the learner but not yet a live booked
// class — when it carries either tentative marker:
//   * `isTentative` — the legacy Sales Dashboard hold flag (`status='hold'`), and
//   * `status='tentative'` — the funnel direct-booking state set by
//     `confirm-booking` / `review-booking` (paid, awaiting Ops approval).
//
// The Sales Availability Dashboard keys off `status` while Instructor
// Management historically keyed off `isTentative` alone, so a funnel lesson
// whose flag was missing/false rendered as a live booked (indigo) class on the
// instructor timetable while the dashboard showed it as tentative — the two
// modules disagreeing on the same row. Read BOTH markers here so the timetable
// can never present a held lesson as booked, regardless of which column the
// writer set.
export function isTentativeSchedule(schedule: {
  isTentative?: boolean | null;
  status?: string | null;
}): boolean {
  return (
    schedule.isTentative === true ||
    (schedule.status ?? "").toLowerCase() === "tentative"
  );
}
