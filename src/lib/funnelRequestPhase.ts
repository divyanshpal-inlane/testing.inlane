// Where a website-purchase (funnel) learner's class request stands, for the learner app.
//
// A funnel purchase's lessons carry `Schedule.booking_id` (Sales-origin lessons never do):
//   status 'tentative'  -> paid, waiting for Ops to approve in Schedule management > Web funnel requests
//   status 'booked'     -> Ops approved: the classes are real (same rows every other module reads)
// (A REJECTED request is a different signal: the enrollment's licence_resubmission marker, see lib/funnelRejection.ts.)
//
// Pure derivation (no app imports, so it is unit-tested on its own); the query hook is in funnelRequestStatus.ts, so the learner home can say "awaiting approval" / "approved and booked" instead of
// the generic "Set up your lessons" that a normal (Sales-origin) learner sees.

export type FunnelRequestPhase = "none" | "awaiting_approval" | "approved";

export interface FunnelLessonRow {
  status: string | null;
  date: string | null;
  start_time: string | null;
  started_at?: string | null;
  ended_at?: string | null;
}

export interface FunnelRequestStatus {
  phase: FunnelRequestPhase;
  /** Lessons in the request (tentative while waiting, booked once approved). */
  lessonCount: number;
  /** The first lesson that has not started, for "your first class is on ...". */
  firstLesson: { date: string; startTime: string } | null;
}

const key = (r: FunnelLessonRow) => `${r.date ?? ""}T${r.start_time ?? ""}`;

export function deriveFunnelRequestStatus(
  rows: FunnelLessonRow[] | null | undefined,
): FunnelRequestStatus {
  const list = (rows ?? []).filter((r) => r.date);
  const tentative = list.filter(
    (r) => (r.status ?? "").toLowerCase() === "tentative",
  );
  const booked = list.filter(
    (r) => (r.status ?? "").toLowerCase() === "booked",
  );
  const sorted = (a: FunnelLessonRow[]) =>
    [...a].sort((x, y) => key(x).localeCompare(key(y)));
  const first = (a: FunnelLessonRow[]) => {
    const r = sorted(a)[0];
    return r?.date ? { date: r.date, startTime: r.start_time ?? "" } : null;
  };
  // Waiting for Ops: any lesson of the request is still tentative.
  if (tentative.length > 0)
    return {
      phase: "awaiting_approval",
      lessonCount: tentative.length,
      firstLesson: first(tentative),
    };
  // Approved: booked lessons and the learner has not yet started any class (after the first class the normal home takes over).
  const anyStarted = list.some(
    (r) =>
      !!r.started_at ||
      !!r.ended_at ||
      (r.status ?? "").toLowerCase() === "completed",
  );
  if (booked.length > 0 && !anyStarted)
    return {
      phase: "approved",
      lessonCount: booked.length,
      firstLesson: first(booked),
    };
  return { phase: "none", lessonCount: 0, firstLesson: null };
}
