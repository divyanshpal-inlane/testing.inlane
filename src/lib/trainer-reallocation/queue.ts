import { INSTRUCTOR_STATUSES } from "../../constants/instructorStatus";
import { isActionableCoverageClass } from "./class-state";
import type {
  AffectedLearner,
  AffectedResponse,
  CoverageCase,
  ReassignedClass,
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

// Failed replacement cases can still recover their cancelled original class.
export const isRecoveryCaseStatus = (status: string | undefined) =>
  status === "rejected" || status === "expired";
// The existing No Replacement case a manual override / reschedule may close.
// This mirrors the database guard in `ops_override_trainer_coverage` exactly:
// an open no-replacement case, or a rejected/expired recovery case that still
// carries its no-replacement reason. This is not a level-based escalation.
export const isOpenNoReplacementCase = (
  c: Pick<CoverageCase, "status" | "escalation_reason"> | null | undefined,
) =>
  !!c &&
  (c.status === "no_replacement" ||
    (isRecoveryCaseStatus(c.status) &&
      c.escalation_reason?.startsWith("no_replacement:") === true));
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
    // Discovering an instructor is not assigning one: a broad search also lists
    // instructors with NO assignable slot. Only a real slot makes a class
    // Pending; none anywhere in the complete roster check is No Replacement.
    // This is unchanged by "nearby" tracking below: an assignable instructor,
    // near or far, still keeps the class (and its assignment UI) in Pending.
    if (search.candidates.some((c) => c.slots.length > 0)) return "pending";
    return search.marketSearchComplete === true &&
      search.stage === "service-area"
      ? "no_replacement"
      : "unknown";
  }
  return cases.some((c) => isOpenNoReplacementCase(c))
    ? "no_replacement"
    : "unknown";
}

// "Nearby" mirrors the picker's own badges: inside a verified service-area
// polygon, or within the configured 3 / 5 / 8 km search stage. A candidate is
// FAR only when the server explicitly reports both (outside every polygon and
// beyond the last stage). A response that carries neither field (older server,
// no proximity evidence) is never taken as proof of "far": nothing is invented.
const isNearbyCandidate = (c: {
  slots: { length: number };
  inServiceArea?: boolean;
  radiusKm?: number | null;
}) =>
  c.slots.length > 0 &&
  (c.inServiceArea === true ||
    c.radiusKm != null ||
    (c.inServiceArea === undefined && c.radiusKm === undefined));
// No Replacement Found now tracks "no NEARBY assignable instructor", not "zero
// assignable instructor anywhere": the broader fetch can find someone outside
// the service area / matching radius, and that still keeps the class (and its
// assignment UI) in Reallocation Pending — unchanged. This predicate is
// deliberately independent of (and can overlap with) `classReplacementStatus`,
// exactly like every other category here ("categories may overlap", below).
function classHasNoNearbyReplacement(
  search: ReplacementSearchResult | null | undefined,
  cases: CoverageCase[],
): boolean {
  if (search === null) return false;
  if (search) {
    if (search.marketSearchComplete === false) return false;
    if (search.marketSearchComplete !== true || search.stage !== "service-area")
      return false;
    return !search.candidates.some(isNearbyCandidate);
  }
  return cases.some((c) => isOpenNoReplacementCase(c));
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
                (c) => c.schedule_id === s.id && isRecoveryCaseStatus(c.status),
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
        const classified = item.schedules.map((schedule) => {
          const schedCases = cases.filter((c) => c.schedule_id === schedule.id);
          const confirming = item.unconfirmedScheduleIds?.includes(schedule.id);
          return {
            schedule,
            status: !pending
              ? "unknown"
              : confirming
                ? "pending" // An existing replacement is awaiting confirmation, not another search.
                : classReplacementStatus(searches.get(schedule.id), schedCases),
            // Independent of `status` above — see classHasNoNearbyReplacement.
            noNearby:
              pending &&
              !confirming &&
              classHasNoNearbyReplacement(
                searches.get(schedule.id),
                schedCases,
              ),
          };
        });
        const pendingSchedules = classified
          .filter((c) => c.status === "pending")
          .map((c) => c.schedule);
        const noReplacementSchedules = classified
          .filter((c) => c.status === "no_replacement" || c.noNearby)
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
          noReplacement: noReplacementSchedules.length > 0,
        };
      }),
  );
}
// One reassigned CLASS. A learner whose five classes were reallocated one by
// one has five of these, while their remaining classes stay in Pending.
export interface ReallocatedRecord {
  key: string;
  learner: AffectedLearner["learner"];
  originalInstructor: { id: string; name: string };
  record: ReassignedClass;
}
export function reallocatedRecords(
  rows: ReturnType<typeof coverageQueueRows>,
): ReallocatedRecord[] {
  const seen = new Set<number>();
  const out: ReallocatedRecord[] = [];
  for (const row of rows)
    for (const record of row.item.reallocatedClasses ?? []) {
      // A replacement still awaiting confirmation is not a completed record;
      // a class that is no longer upcoming belongs to history.
      if (record.awaiting_acceptance || seen.has(record.schedule_id)) continue;
      if (!isActionableCoverageClass(record.schedule)) continue;
      seen.add(record.schedule_id);
      out.push({
        key: `${record.audit_id}:${record.schedule_id}`,
        learner: row.item.learner,
        originalInstructor: {
          id: row.context.instructor.id_instructor,
          name: row.context.instructor.name,
        },
        record,
      });
    }
  return out.sort(
    (a, b) =>
      Date.parse(b.record.reassigned_at) - Date.parse(a.record.reassigned_at) ||
      a.record.schedule_id - b.record.schedule_id,
  );
}
export const countReallocatedRecords = (
  rows: ReturnType<typeof coverageQueueRows>,
) => reallocatedRecords(rows).length;
export type CoverageQueueView =
  | "affected"
  | "pending"
  | "reallocated"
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
