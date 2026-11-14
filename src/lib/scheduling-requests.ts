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
  // Keyed by learner_id only. enrollment_id has proven unreliable as a
  // narrowing key: verified live example (2026-11) -- a request wanted
  // enrollment_id A, but every one of the learner's 23 real completed
  // classes for those exact lesson_ids was filed under a DIFFERENT
  // enrollment_id B (a second/duplicate enrollment row for the same
  // learner+course). Matching by enrollment therefore produced false
  // negatives even with a real, non-null enrollment_id on both sides -- not
  // just the already-fixed null-enrollment_id case. The exact lesson_id
  // match below is what actually proves fulfillment ("never fulfill ... an
  // unrelated lesson"); the enrollment key was never the correctness
  // guarantee, just a first-pass narrowing that turned out to be unsafe to
  // rely on.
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

    const pool = byLearner.get(request.learner_id) ?? [];
    const recent = pool.filter(
      (row) => Date.parse(row.created_at!) >= requestedAt - FULFILL_BACKDATE_MS,
    );

    // Virtual lessons have no Lesson FK yet, so they can't be matched by ID --
    // any qualifying recent class counts toward the requested count instead.
    // (Previously only a null-lesson_id class counted, which stopped
    // matching the moment a demo/custom enrollment's "new" request was
    // superseded by the learner buying a real predefined course: verified
    // live examples where a request asked for 1-3 virtual lessons and the
    // learner already had 11-15 REAL, non-null-lesson_id classes booked
    // under the new course, yet still showed as needing scheduling.)
    const virtual = lessons.filter((id) => id.startsWith("virtual-lesson-"));
    const real = lessons.filter((id) => !id.startsWith("virtual-lesson-"));
    const scheduledLessons = new Set(recent.map((row) => row.lesson_id));
    const realFulfilled = real.every((id) => scheduledLessons.has(id));
    const virtualFulfilled =
      virtual.length === 0 || recent.length >= virtual.length;
    return !(realFulfilled && virtualFulfilled);
  });
}

// "Learners Needing Schedule" lumped two very different situations into one
// count: a learner with ZERO real classes booked (has never been touched),
// and a learner who is mid-course with SOME real classes already booked but
// not yet everything the (possibly outdated) "new" request originally asked
// for. The second group is real, active progress, not a backlog item in the
// same sense as the first -- separating them is what actually answers "how
// many learners has nobody even started scheduling yet".
//
// Tags each still-pending 'new' request with whether the learner has ANY
// qualifying real class at all (any status/lesson_id, not scoped to a
// specific enrollment or lesson set -- same "enrollment_id is unreliable"
// lesson as filterUnfulfilledSchedulingRequests). Non-'new' requests
// (reschedule/lesson10) always report true: by definition they refer to an
// already-scheduled class, so they are never "brand new, zero progress".
export function withScheduleProgress<T extends QueueRequest>(
  requests: T[],
  schedules: ExistingSchedule[],
): (T & { hasAnyRealSchedule: boolean })[] {
  const learnersWithSchedules = new Set<string>();
  for (const schedule of schedules) {
    if (
      !schedule.learner_id ||
      schedule.isTentative === true ||
      !FULFILLING_STATUSES.has((schedule.status ?? "").toLowerCase())
    ) {
      continue;
    }
    learnersWithSchedules.add(schedule.learner_id);
  }
  return requests.map((request) => ({
    ...request,
    hasAnyRealSchedule:
      request.type !== "new" || learnersWithSchedules.has(request.learner_id),
  }));
}
