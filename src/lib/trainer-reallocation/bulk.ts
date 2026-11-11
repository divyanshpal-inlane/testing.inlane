// Ephemeral review drafts, NOT a case store or matcher. Canonical discovery,
// ranked candidates and completion evidence remain owned by existing Phase 1.
import { isActionableCoverageClass } from "./class-state";
import { coverageQueueRows, isOpenNoReplacementCase } from "./queue";
import type {
  AffectedResponse,
  CoverageCase,
  CoverageSchedule,
  ReplacementResponse,
  ReplacementSlot,
} from "./types";

export interface BulkSource {
  key: string;
  sourceId: string;
  trainerName: string;
  learnerId: string;
  learnerName: string;
  schedule: CoverageSchedule;
  reallocationStatus: string;
  escalation: CoverageCase | null;
  awaitingAcceptance: boolean;
}
export interface BulkChoice {
  instructorId: string;
  instructorName: string;
  slot: ReplacementSlot;
}
export type BulkOutcome = "idle" | "submitting" | "succeeded" | "failed";
export interface BulkDraft {
  source: BulkSource;
  active: boolean;
  suggestion: BulkChoice | null;
  choice: BulkChoice | null;
  reason: string;
  reviewed: boolean;
  selected: boolean;
  overridden: boolean;
  outcome: BulkOutcome;
  error: string | null;
  notice: string | null;
  needsRefresh: boolean;
  savedStatus?: string;
}
export interface BulkSearch {
  data?: ReplacementResponse;
  error?: Error | null;
  fetching: boolean;
}
const clock = (value: string) => {
  const [h, m, s = "0"] = value.split(":");
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
};
export const sameBulkSlot = (
  a: Pick<ReplacementSlot, "date" | "start_time" | "end_time">,
  b: Pick<ReplacementSlot, "date" | "start_time" | "end_time">,
) =>
  a.date === b.date &&
  clock(a.start_time) === clock(b.start_time) &&
  clock(a.end_time) === clock(b.end_time);
export const bulkIdentity = (schedule: CoverageSchedule) =>
  JSON.stringify([
    schedule.id,
    schedule.learner_id,
    schedule.instructor_id,
    schedule.date,
    schedule.start_time,
    schedule.end_time,
    schedule.status,
    schedule.started_at,
    schedule.ended_at,
    schedule.isTentative,
    schedule.payment_locked,
  ]);
export function bulkSources(
  contexts: AffectedResponse[],
  sourceId: string,
): BulkSource[] {
  const found = new Map<string, BulkSource>();
  for (const row of coverageQueueRows(
    contexts.filter((c) => c.instructor.id_instructor === sourceId),
  )) {
    if (row.item.coverageStatus === "reallocated") continue;
    for (const schedule of row.allSchedules) {
      const key = `${sourceId}:${row.item.learner.id}:${schedule.id}`;
      const escalation =
        row.cases.find(
          (c) => c.schedule_id === schedule.id && isOpenNoReplacementCase(c),
        ) ?? null;
      found.set(key, {
        key,
        sourceId,
        trainerName: row.context.instructor.name,
        learnerId: row.item.learner.id,
        learnerName: row.item.learner.name,
        schedule,
        reallocationStatus: row.item.reallocationStatus,
        escalation,
        awaitingAcceptance:
          row.item.unconfirmedScheduleIds?.includes(schedule.id) === true,
      });
    }
  }
  return [...found.values()].sort((a, b) =>
    `${a.schedule.date}${a.schedule.start_time}${a.learnerName}`.localeCompare(
      `${b.schedule.date}${b.schedule.start_time}${b.learnerName}`,
    ),
  );
}
export const newBulkDraft = (source: BulkSource): BulkDraft => ({
  source,
  active: true,
  suggestion: null,
  choice: null,
  reason: "",
  reviewed: false,
  selected: false,
  overridden: false,
  outcome: "idle",
  error: null,
  notice: null,
  needsRefresh: false,
});
export function reconcileBulkDrafts(
  drafts: readonly BulkDraft[],
  contexts: AffectedResponse[],
  sourceId: string,
): BulkDraft[] {
  const sources = bulkSources(contexts, sourceId);
  const current = new Map(sources.map((s) => [s.key, s]));
  const next = drafts.map((draft) => {
    const source = current.get(draft.source.key);
    current.delete(draft.source.key);
    if (draft.outcome === "succeeded" || draft.outcome === "submitting")
      return draft;
    // Lost/ambiguous HTTP responses are reconciled ONLY against the existing
    // audited, confirmed Phase 1 class projection, never simple disappearance.
    const proof = contexts
      .filter((c) => c.instructor.id_instructor === sourceId)
      .flatMap((c) => c.learners)
      .filter((l) => l.learner.id === draft.source.learnerId)
      .flatMap((l) => l.reallocatedClasses ?? [])
      .find(
        (e) =>
          e.original_instructor_id === sourceId &&
          e.schedule_id === draft.source.schedule.id &&
          e.learner_id === draft.source.learnerId &&
          !e.awaiting_acceptance &&
          !!e.audit_id &&
          e.new_instructor_id === draft.choice?.instructorId &&
          e.schedule.instructor_id === e.new_instructor_id &&
          !!e.schedule.start_time &&
          !!e.schedule.end_time &&
          !!draft.choice &&
          sameBulkSlot(
            {
              ...e.schedule,
              start_time: e.schedule.start_time,
              end_time: e.schedule.end_time,
            },
            draft.choice.slot,
          ),
      );
    if (proof)
      return {
        ...draft,
        outcome: "succeeded" as const,
        selected: false,
        needsRefresh: false,
        error: null,
        savedStatus: "reallocated",
        notice:
          "Saved assignment verified from existing audited coverage progress.",
      };
    if (!source)
      return {
        ...draft,
        active: false,
        selected: false,
        reviewed: false,
        notice:
          "No longer in the affected cohort. Refresh or use the existing coverage workflow; disappearance alone is not proof of reassignment.",
      };
    const changed =
      bulkIdentity(source.schedule) !== bulkIdentity(draft.source.schedule);
    return {
      ...draft,
      source,
      active: true,
      ...(changed
        ? {
            selected: false,
            reviewed: false,
            notice:
              "Class identity changed. Review this row again before committing.",
          }
        : {}),
    };
  });
  return [...next, ...[...current.values()].map(newBulkDraft)];
}
export function bestBulkSuggestion(
  data: ReplacementResponse | undefined,
): BulkChoice | null {
  if (!data || data.marketSearchComplete === false) return null;
  // The first instructor, in ranked order, who can actually take the class. A
  // broad search also lists instructors with no slot; they are never suggested.
  const candidate = data.candidates.find((c) => c.slots.length > 0);
  const slot = candidate?.slots
    .slice()
    .sort((a, b) =>
      `${a.date}${a.start_time}${a.end_time}`.localeCompare(
        `${b.date}${b.start_time}${b.end_time}`,
      ),
    )[0];
  return candidate && slot
    ? { instructorId: candidate.id, instructorName: candidate.name, slot }
    : null;
}
export function bulkValidation(
  draft: BulkDraft,
  search: BulkSearch,
  discoveryReady: boolean,
): string | null {
  if (!discoveryReady)
    return "Affected-class discovery is incomplete. Refresh before committing.";
  if (draft.outcome === "succeeded")
    return "Already saved; this row will not be retried.";
  if (
    !draft.active ||
    !isActionableCoverageClass(draft.source.schedule, !!draft.source.escalation)
  )
    return "Class is no longer eligible for ordinary reallocation.";
  if (draft.source.awaitingAcceptance)
    return "Existing instructor confirmation is pending.";
  if (draft.source.escalation)
    return "Use this case's existing escalation resolution workflow.";
  if (draft.needsRefresh)
    return "Refresh/review this failed row before retrying.";
  if (search.fetching) return "Checking current replacement options…";
  if (search.error) return search.error.message;
  if (!search.data || search.data.marketSearchComplete === false)
    return "Replacement eligibility is not fully verified.";
  if (!draft.choice) return "Select a replacement trainer and exact slot.";
  const candidate = search.data.candidates.find(
    (c) => c.id === draft.choice!.instructorId,
  );
  if (!candidate?.slots.some((s) => sameBulkSlot(s, draft.choice!.slot)))
    return "Selected trainer/slot is no longer in the eligible options. Review this row.";
  if (!draft.reason.trim() || draft.reason.trim().length > 480)
    return "Enter a reassignment reason (1–480 characters).";
  return null;
}
export function bulkSummary(drafts: readonly BulkDraft[]) {
  return {
    total: drafts.length,
    learners: new Set(drafts.map((d) => d.source.learnerId)).size,
    completed: drafts.filter((d) => d.outcome === "succeeded").length,
    failed: drafts.filter((d) => d.outcome === "failed").length,
    pending: drafts.filter(
      (d) => d.outcome !== "succeeded" && d.outcome !== "failed",
    ).length,
    selected: drafts.filter((d) => d.selected && d.outcome !== "succeeded")
      .length,
  };
}
export async function executeBulkAssignments(
  items: readonly BulkDraft[],
  callbacks: {
    commit: (row: BulkDraft) => Promise<{ status?: string }>;
    result: (
      key: string,
      outcome: BulkOutcome,
      error?: string,
      savedStatus?: string,
    ) => void;
    saved: () => void | Promise<void>;
    stop: () => boolean;
  },
) {
  // Immutable reviewed plan; never substitute a refreshed suggestion mid-run.
  const seen = new Set<number>();
  const plan = items
    .filter(
      (d) =>
        d.selected &&
        d.reviewed &&
        d.choice &&
        d.reason.trim() &&
        d.reason.trim().length <= 480 &&
        d.active &&
        !d.needsRefresh &&
        !d.source.escalation &&
        !d.source.awaitingAcceptance &&
        d.outcome !== "succeeded",
    )
    .filter((d) => {
      if (seen.has(d.source.schedule.id)) return false;
      seen.add(d.source.schedule.id);
      return true;
    })
    .map((d) => ({
      ...d,
      source: { ...d.source, schedule: { ...d.source.schedule } },
      choice: { ...d.choice!, slot: { ...d.choice!.slot } },
    }));
  for (const row of plan) {
    if (callbacks.stop()) break;
    callbacks.result(row.source.key, "submitting");
    let saved;
    try {
      saved = await callbacks.commit(row);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Assignment failed. Refresh and review this row.";
      callbacks.result(row.source.key, "failed", message);
      if (/permission|sign in|Admin\/Support access/i.test(message)) break;
      continue;
    }
    callbacks.result(row.source.key, "succeeded", undefined, saved.status);
    // A refresh/log/notification issue cannot reclassify a committed success.
    try {
      await callbacks.saved();
    } catch {
      /* Keep the saved outcome. */
    }
  }
}
