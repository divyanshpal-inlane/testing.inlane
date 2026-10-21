import { INSTRUCTOR_STATUSES } from "../../constants/instructorStatus";
import { isActionableCoverageClass } from "./class-state";
import type {
  AffectedLearner,
  AffectedResponse,
  CoverageCase,
  CoverageSlaCase,
  ReplacementResponse,
} from "./types";

export const matchesTrainerQuery = (
  trainer: { id: string; name: string; status: string },
  query: string,
) => {
  const q = query.trim().toLowerCase();
  const status = q.replace(/\s+/g, "_");
  // Recognized statuses are exact: "active" must not match "inactive".
  if (INSTRUCTOR_STATUSES.some((s) => s.value === status))
    return trainer.status === status;
  return `${trainer.name} ${trainer.id} ${trainer.status} ${trainer.status.replaceAll("_", " ")}`
    .toLowerCase()
    .includes(q);
};

// Preserve the existing stuck definition. Queue and reports must
// consume this single projection rather than inventing a second stuck rule.
export const isStuckCase = (status: string | undefined) =>
  status === "rejected" || status === "expired";
// The escalation a Support resolution (manual override / reschedule) may close.
// This mirrors the database guard in `ops_override_trainer_coverage` exactly:
// an open no-replacement case, or a rejected/expired recovery case that still
// carries its no-replacement reason. Anything else is not an open escalation.
export const isOpenNoReplacementCase = (
  c: Pick<CoverageCase, "status" | "escalation_reason"> | null | undefined,
) =>
  !!c &&
  (c.status === "no_replacement" ||
    (isStuckCase(c.status) &&
      c.escalation_reason?.startsWith("no_replacement:") === true));
// Legacy fallback only: used when a context has no canonical `stuck`
// projection (e.g. an older cached payload, or a fixture built without it).
// The canonical six-condition projection in `trainer_coverage_stuck()` is the
// real source of truth once present - see `canonicalStuckLearnerIds()` below.
export const isStuckLearner = (
  item: AffectedLearner,
  cases: CoverageCase[] = [],
) =>
  item.reallocationStatus === "Stuck" ||
  cases.some((c) => isStuckCase(c.status));
// One shared membership set for a given context's canonical stuck projection.
// Trainer Coverage dashboard, the Stuck Learners queue and any other Phase 1
// Support view that needs "is this learner stuck" must all read this, not a
// second slightly-different predicate.
export function canonicalStuckLearnerIds(
  context: Pick<AffectedResponse, "stuck">,
): Set<string> | null {
  return context.stuck
    ? new Set(context.stuck.learners.map((l) => l.learner.id))
    : null;
}
// Every open trainer-related reallocation case whose configured SLA has
// already elapsed, across every loaded instructor context, most overdue
// first. One case object even if it is visible from more than one context
// (it cannot be: a case belongs to exactly one previous_instructor_id/context,
// but a defensive de-dupe by id keeps this correct if that ever changes).
export function breachedSlaCases(
  contexts: readonly Pick<AffectedResponse, "stuck">[],
): CoverageSlaCase[] {
  const byId = new Map<string, CoverageSlaCase>();
  for (const context of contexts)
    for (const c of context.stuck?.cases ?? [])
      if (c.sla_breached) byId.set(c.id, c);
  return [...byId.values()].sort(
    (a, b) => b.overdue_seconds - a.overdue_seconds,
  );
}
type ReplacementSearchResult = Pick<
  ReplacementResponse,
  "candidates" | "marketSearchComplete" | "stage"
>;
export type ReplacementSearchResults = ReadonlyMap<
  number,
  ReplacementSearchResult | null
>;

// Search owns eligibility. Missing/failed/incomplete checks are not evidence of
// an available instructor (or of zero matches). A saved open escalation remains
// useful evidence until a fresh search supplies a result for that exact class.
function classReplacementStatus(
  search: ReplacementSearchResult | null | undefined,
  cases: CoverageCase[],
) {
  // Null explicitly records a failed refresh: even a saved no-match case is
  // historical evidence, not a successfully verified current search.
  if (search === null) return "unknown";
  if (search) {
    if (search.marketSearchComplete === false) return "unknown";
    if (search.candidates.length > 0) return "pending";
    return search.marketSearchComplete === true &&
      search.stage === "service-area"
      ? "no_replacement"
      : "unknown";
  }
  return cases.some((c) => isOpenNoReplacementCase(c))
    ? "no_replacement"
    : "unknown";
}

export function coverageQueueRows(
  contexts: AffectedResponse[],
  searches: ReplacementSearchResults = new Map(),
) {
  return contexts.flatMap((context) =>
    context.learners
      .map((item) => ({
        ...item,
        // Completed reassignment proof belongs to history, not today's active
        // affected cohort. Every row must still have an actionable class.
        schedules: item.schedules.filter((s) =>
          isActionableCoverageClass(
            s,
            item.coverageStatus !== "reallocated" &&
              (context.cases ?? []).some(
                (c) => c.schedule_id === s.id && isStuckCase(c.status),
              ),
          ),
        ),
      }))
      .filter((item) => item.schedules.length > 0)
      .map((item) => {
        const classes = new Set(item.schedules.map((s) => s.id));
        const cases = (context.cases ?? []).filter(
          (c) => c.schedule_id != null && classes.has(c.schedule_id),
        );
        const pending = item.coverageStatus !== "reallocated";
        const canonicalStuck = canonicalStuckLearnerIds(context);
        const stuck =
          pending &&
          (canonicalStuck
            ? canonicalStuck.has(item.learner.id)
            : isStuckLearner(item, cases));
        const classified = item.schedules.map((schedule) => ({
          schedule,
          status: !pending
            ? "unknown"
            : item.unconfirmedScheduleIds?.includes(schedule.id)
              ? "pending" // An existing replacement is awaiting confirmation, not another search.
              : classReplacementStatus(
                  searches.get(schedule.id),
                  cases.filter((c) => c.schedule_id === schedule.id),
                ),
        }));
        const pendingSchedules = classified
          .filter((c) => c.status === "pending")
          .map((c) => c.schedule);
        const noReplacementSchedules = classified
          .filter((c) => c.status === "no_replacement")
          .map((c) => c.schedule);
        return {
          context,
          item,
          cases,
          // Preserve the complete source list when a view narrows its selector.
          allSchedules: item.schedules,
          pendingSchedules,
          noReplacementSchedules,
          unverifiedSchedules: pending
            ? classified
                .filter((c) => c.status === "unknown")
                .map((c) => c.schedule)
            : [],
          stuck,
          noReplacement: noReplacementSchedules.length > 0,
        };
      }),
  );
}
export type CoverageQueueView =
  | "affected"
  | "pending"
  | "reallocated"
  | "stuck"
  | "no_replacement";
// Count people, not classes or original-instructor rows. Keep membership tied
// to the exact predicate used by the learner lists (categories may overlap).
export function countCoverageLearners(
  rows: ReturnType<typeof coverageQueueRows>,
  view: CoverageQueueView,
) {
  return new Set(
    rows
      .filter((row) => inCoverageView(row, view))
      .map((row) => row.item.learner.id),
  ).size;
}
export function inCoverageView(
  row: ReturnType<typeof coverageQueueRows>[number],
  view: CoverageQueueView,
) {
  if (view === "affected") return true;
  if (view === "stuck") return row.stuck;
  if (view === "no_replacement") return row.noReplacement;
  if (view === "pending") return row.pendingSchedules.length > 0;
  return row.item.coverageStatus === "reallocated";
}

// Lists, class selectors and counts all consume the same membership. Never let
// a learner-level aggregate put another class's zero-match result in Pending.
export function coverageViewRows(
  rows: ReturnType<typeof coverageQueueRows>,
  view: CoverageQueueView,
) {
  return rows
    .filter((row) => inCoverageView(row, view))
    .map((row) => {
      const schedules =
        view === "pending"
          ? row.pendingSchedules
          : view === "no_replacement"
            ? row.noReplacementSchedules
            : row.item.schedules;
      return {
        ...row,
        item: { ...row.item, schedules },
        cases: row.cases.filter((c) =>
          schedules.some((s) => s.id === c.schedule_id),
        ),
      };
    });
}
