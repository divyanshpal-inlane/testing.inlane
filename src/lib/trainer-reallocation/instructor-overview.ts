// Display-only helpers for Schedule Management's "Instructor Overview".
// Nothing here changes an instructor's status, availability or any matching
// rule: it only groups the existing roster by its existing status and counts
// learners the existing coverage discovery already identified.
import {
  INSTRUCTOR_STATUSES,
  type InstructorStatus,
} from "../../constants/instructorStatus";

export interface OverviewInstructor {
  id: string;
  name: string;
  status: InstructorStatus;
  company?: boolean;
}

/** One group per canonical status, in the application's own status order. */
export function groupInstructorsByStatus<T extends OverviewInstructor>(
  roster: readonly T[],
) {
  return INSTRUCTOR_STATUSES.map((meta) => ({
    ...meta,
    instructors: roster
      .filter((instructor) => instructor.status === meta.value)
      .sort((a, b) => a.name.localeCompare(b.name)),
  }));
}

interface CoverageRowLike {
  context: { instructor: { id_instructor: string } };
  item: { learner: { id: string }; coverageStatus?: string };
}

/** Only owners of rows actually displayed in Affected Learners, not the roster. */
export function affectedInstructorOptions(
  rows: readonly CoverageRowLike[],
  roster: readonly Pick<OverviewInstructor, "id" | "name">[],
) {
  const learners = new Map<string, Set<string>>();
  for (const row of rows) {
    const id = row.context.instructor.id_instructor;
    const set = learners.get(id) ?? new Set<string>();
    set.add(row.item.learner.id);
    learners.set(id, set);
  }
  return roster
    .filter((instructor) => learners.has(instructor.id))
    .map((instructor) => ({
      ...instructor,
      learnerCount: learners.get(instructor.id)!.size,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Learners still needing reallocation, per ORIGINAL instructor. A learner with
 * several affected classes counts once; completed reassignments are excluded.
 */
export function pendingAffectedLearnerCounts(
  rows: readonly CoverageRowLike[],
): Map<string, number> {
  const learners = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.item.coverageStatus === "reallocated") continue;
    const id = row.context.instructor.id_instructor;
    const set = learners.get(id) ?? new Set<string>();
    set.add(row.item.learner.id);
    learners.set(id, set);
  }
  return new Map([...learners].map(([id, set]) => [id, set.size]));
}
