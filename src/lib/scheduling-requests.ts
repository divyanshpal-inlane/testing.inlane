type QueueRequest = {
  learner_id: string;
  enrollment_id: string | null;
  type: string;
  lesson_ids: string[] | null;
  created_at: string | null;
};

type ExistingSchedule = {
  learner_id: string | null;
  enrollment_id: string | null;
  lesson_id: string | null;
  created_at: string | null;
  status: string | null;
  isTentative: boolean | null;
};

// The admin queue is newest-first. Collapse only identical pending reschedule
// lesson sets for display; retain every stored row and distinct/overlapping set.
export function uniqueRescheduleQueueRequests<
  T extends QueueRequest & { status: string },
>(requests: T[]): T[] {
  const seen = new Set<string>();
  return requests.filter((request) => {
    // QueueRequest.lesson_ids is nullable in this codebase.
    const lessonIds = request.lesson_ids ?? [];
    if (
      request.type !== "reschedule" ||
      request.status !== "pending" ||
      !request.learner_id ||
      lessonIds.length === 0
    ) {
      return true;
    }
    const key = JSON.stringify([
      request.learner_id,
      [...new Set(lessonIds)].sort(),
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Allow the original payment-webhook race, but never fulfill another enrollment
// or an unrelated lesson. Keep ambiguous/partial requests visible for review.
const FULFILL_BACKDATE_MS = 24 * 60 * 60 * 1000;
const FULFILLING_STATUSES = new Set([
  "booked",
  "ongoing",
  "completed",
  "reschedule_requested",
]);

export function filterUnfulfilledSchedulingRequests<T extends QueueRequest>(
  requests: T[],
  schedules: ExistingSchedule[],
): T[] {
  const byEnrollment = new Map<string, ExistingSchedule[]>();
  // Fallback index for requests with no enrollment_id (see below) -- every
  // qualifying schedule for the learner, regardless of which enrollment it
  // belongs to.
  const byLearner = new Map<string, ExistingSchedule[]>();
  for (const schedule of schedules) {
    if (
      !schedule.learner_id ||
      !schedule.created_at ||
      schedule.isTentative === true ||
      !FULFILLING_STATUSES.has((schedule.status ?? "").toLowerCase())
    ) {
      continue;
    }
    const learnerRows = byLearner.get(schedule.learner_id) ?? [];
    learnerRows.push(schedule);
    byLearner.set(schedule.learner_id, learnerRows);
    if (!schedule.enrollment_id) continue;
    const key = `${schedule.learner_id}/${schedule.enrollment_id}`;
    const rows = byEnrollment.get(key) ?? [];
    rows.push(schedule);
    byEnrollment.set(key, rows);
  }

  return requests.filter((request) => {
    // Reschedules and lesson10 deliberately refer to already scheduled lessons.
    if (request.type !== "new") return true;
    if (!request.learner_id || !request.created_at) return true;
    const lessons = Array.isArray(request.lesson_ids)
      ? [...new Set(request.lesson_ids)]
      : [];
    const requestedAt = Date.parse(request.created_at);
    if (!lessons.length || !Number.isFinite(requestedAt)) return true;

    // A request with no enrollment_id (e.g. the one-time
    // 20261006000000_recover_missing_new_scheduling_requests.sql backfill,
    // which never set it) cannot be matched by enrollment -- fall back to
    // every qualifying schedule the learner has, of any enrollment. This is
    // still safe: the exact lesson_id match below is what actually proves
    // fulfillment ("never fulfill ... an unrelated lesson"), the enrollment
    // key was only ever a first-pass narrowing, not the correctness
    // guarantee. Without this fallback, every request missing enrollment_id
    // was unconditionally treated as still pending forever, however many
    // real classes the learner had already completed.
    const pool = request.enrollment_id
      ? (byEnrollment.get(`${request.learner_id}/${request.enrollment_id}`) ??
        [])
      : (byLearner.get(request.learner_id) ?? []);
    const recent = pool.filter(
      (row) => Date.parse(row.created_at!) >= requestedAt - FULFILL_BACKDATE_MS,
    );

    // Virtual lessons have no Lesson FK yet; only null-lesson classes in the
    // actual enrollment can fulfill them. Real lesson IDs are matched distinctly
    // so duplicate schedules for one lesson cannot hide a missing lesson.
    const virtual = lessons.filter((id) => id.startsWith("virtual-lesson-"));
    const real = lessons.filter((id) => !id.startsWith("virtual-lesson-"));
    const scheduledLessons = new Set(recent.map((row) => row.lesson_id));
    const realFulfilled = real.every((id) => scheduledLessons.has(id));
    const virtualFulfilled =
      recent.filter((row) => row.lesson_id == null).length >= virtual.length;
    return !(realFulfilled && virtualFulfilled);
  });
}
