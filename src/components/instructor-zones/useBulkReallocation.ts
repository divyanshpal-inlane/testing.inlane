import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { useAuth } from "@/context/auth-context";
import {
  scheduleIdentity,
  schedulingQueryKeys,
} from "@/lib/scheduling/operations";
import {
  bestBulkSuggestion,
  type BulkChoice,
  type BulkDraft,
  bulkIdentity,
  type BulkSearch,
  bulkSources,
  bulkSummary,
  bulkValidation,
  executeBulkAssignments,
  reconcileBulkDrafts,
  sameBulkSlot,
} from "@/lib/trainer-reallocation/bulk";
import { trainerRequest } from "@/lib/trainer-reallocation/client";
import type { AffectedResponse } from "@/lib/trainer-reallocation/types";

import {
  coverageQueryKey,
  fetchAffectedLearners,
  replacementQueryOptions,
  useTrainerCoverage,
} from "./useTrainerCoverage";

const isAccessDeniedMessage = (message?: string | null) =>
  !!message &&
  /permission|sign in|access.*(?:denied|required)|unauthorized|forbidden/i.test(
    message,
  );

export function useBulkReallocation(sourceId: string) {
  const client = useQueryClient();
  const { user } = useAuth();
  const accountId = user?.id;
  const ids = useMemo(() => [sourceId], [sourceId]);
  // Same query functions/prefixes and invalidation as individual coverage,
  // but never seed this account's drafts from a previous account's cache.
  const coverage = useTrainerCoverage(ids, !!accountId, accountId);
  const [drafts, setDrafts] = useState<BulkDraft[]>([]);
  const rowsRef = useRef(drafts);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [message, setMessage] = useState("");
  const [assignmentAccessDenied, setAssignmentAccessDenied] = useState(false);
  const stopRef = useRef(false);
  const observedEscalations = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      stopRef.current = true;
    };
  }, []);
  const change = (fn: (old: BulkDraft[]) => BulkDraft[]) => {
    if (!alive.current) return;
    setDrafts((old) => {
      const next = fn(old);
      rowsRef.current = next;
      return next;
    });
  };
  const ready =
    !assignmentAccessDenied &&
    !coverage.accessDenied &&
    !coverage.isDiscoveryLoading &&
    !coverage.discoveryError &&
    coverage.contexts.some((c) => c.instructor.id_instructor === sourceId);
  useEffect(() => {
    if (!ready || runningRef.current) return;
    const incoming = bulkSources(coverage.contexts, sourceId);
    for (const row of rowsRef.current) {
      const fresh = incoming.find((s) => s.key === row.source.key);
      if (
        fresh &&
        bulkIdentity(fresh.schedule) !== bulkIdentity(row.source.schedule)
      )
        void client.invalidateQueries({
          queryKey: ["trainer-replacements", fresh.schedule.id],
        });
    }
    change((old) => reconcileBulkDrafts(old, coverage.contexts, sourceId));
    // Canonical discovery, not the draft array, drives reconciliation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coverage.contexts, ready, sourceId, client, running]);
  const searchedRows = drafts.filter(
    (d) =>
      d.active && d.outcome !== "succeeded" && !d.source.awaitingAcceptance,
  );
  const searches = useQueries({
    queries: searchedRows.map((d) => ({
      ...replacementQueryOptions(d.source.schedule.id, accountId),
      enabled: false,
    })),
  });
  const lookup = new Map<string, BulkSearch>(
    searchedRows.map((d, i) => [
      d.source.key,
      {
        data: searches[i].error ? undefined : searches[i].data,
        error: searches[i].error,
        fetching: searches[i].isFetching,
      },
    ]),
  );
  useEffect(() => {
    for (const result of searches) {
      const id = result.data?.escalation?.id;
      if (id && !observedEscalations.current.has(id)) {
        observedEscalations.current.add(id);
        void client.invalidateQueries({
          queryKey: ["trainer-coverage", sourceId],
        });
      }
    }
    if (runningRef.current) return;
    change((old) => {
      let changed = false;
      const next = old.map((row) => {
        if (
          row.outcome === "succeeded" ||
          row.source.escalation ||
          row.needsRefresh ||
          !row.active
        )
          return row;
        const search = lookup.get(row.source.key);
        const suggestion =
          !search?.error && !search?.fetching
            ? bestBulkSuggestion(search?.data)
            : null;
        if (!suggestion) return row;
        if (
          JSON.stringify(suggestion) === JSON.stringify(row.suggestion) &&
          row.choice
        )
          return row;
        changed = true;
        return { ...row, suggestion, choice: row.choice ?? suggestion };
      });
      return changed ? next : old;
    });
  });
  const searchFor = (key: string): BulkSearch =>
    lookup.get(key) ?? { fetching: false };
  const validate = (row: BulkDraft) =>
    bulkValidation(row, searchFor(row.source.key), ready && !refreshing);
  const edit = (key: string, update: Partial<BulkDraft>) => {
    if (runningRef.current) return;
    change((old) =>
      old.map((row) =>
        row.source.key === key && row.outcome !== "succeeded"
          ? { ...row, ...update }
          : row,
      ),
    );
  };
  const choose = (key: string, choice: BulkChoice) => {
    const row = rowsRef.current.find((r) => r.source.key === key);
    const candidate = searchFor(key).data?.candidates.find(
      (c) => c.id === choice.instructorId,
    );
    if (!row || !candidate?.slots.some((s) => sameBulkSlot(s, choice.slot)))
      return;
    edit(key, {
      choice,
      reviewed: false,
      selected: false,
      overridden:
        !row.suggestion ||
        row.suggestion.instructorId !== choice.instructorId ||
        !sameBulkSlot(row.suggestion.slot, choice.slot),
    });
  };
  const accept = (key: string) => {
    const row = rowsRef.current.find((r) => r.source.key === key);
    if (row && !validate(row))
      edit(key, { reviewed: true, selected: true, notice: null });
  };
  const invalidate = () => {
    for (const key of schedulingQueryKeys)
      void client.invalidateQueries({ queryKey: [key] });
  };
  const refresh = async (onlyKey?: string) => {
    if (runningRef.current) return;
    setRefreshing(true);
    setMessage("");
    try {
      // Always re-read canonical progress, even when the shared hook would
      // otherwise retry only its failed candidate searches. This also resolves
      // an ambiguous HTTP failure after a real assignment already committed.
      const ctx = await client.fetchQuery<AffectedResponse>({
        queryKey: coverageQueryKey(sourceId, accountId),
        queryFn: ({ signal }) => fetchAffectedLearners(sourceId, signal),
        staleTime: 0,
        retry: false,
      });
      if (!alive.current) return;
      const activeKeys = new Set(
        bulkSources([ctx], sourceId).map((s) => s.key),
      );
      let searchDenied = false;
      const results = await Promise.all(
        rowsRef.current
          .filter(
            (d) =>
              activeKeys.has(d.source.key) &&
              d.outcome !== "succeeded" &&
              (!onlyKey || d.source.key === onlyKey),
          )
          .map(async (d) => {
            try {
              await client.fetchQuery({
                ...replacementQueryOptions(d.source.schedule.id, accountId),
                staleTime: 0,
              });
              return d.source.key;
            } catch (error) {
              searchDenied ||= isAccessDeniedMessage(
                error instanceof Error ? error.message : String(error),
              );
              return null;
            }
          }),
      );
      const refreshed = new Set(results.filter(Boolean));
      change((old) =>
        reconcileBulkDrafts(old, [ctx], sourceId).map((d) =>
          refreshed.has(d.source.key) &&
          d.needsRefresh &&
          d.outcome !== "succeeded"
            ? { ...d, needsRefresh: false, reviewed: false, selected: false }
            : d,
        ),
      );
      // Only an explicit, freshly authorized refresh can reveal retained rows.
      if (alive.current && !searchDenied) setAssignmentAccessDenied(false);
    } catch (error) {
      if (
        alive.current &&
        isAccessDeniedMessage(
          error instanceof Error ? error.message : String(error),
        )
      )
        setAssignmentAccessDenied(true);
      setMessage(
        error instanceof Error ? error.message : "Refresh failed. Try again.",
      );
    } finally {
      if (alive.current) setRefreshing(false);
    }
  };
  const commit = async () => {
    if (runningRef.current || !ready || refreshing) return;
    const plan = rowsRef.current.filter(
      (d) => d.selected && d.reviewed && !validate(d),
    );
    if (!plan.length) {
      setMessage("No valid reviewed rows selected.");
      return;
    }
    runningRef.current = true;
    stopRef.current = false;
    setRunning(true);
    setMessage("");
    try {
      await executeBulkAssignments(plan, {
        stop: () => stopRef.current || !alive.current,
        commit: (row) =>
          trainerRequest<{ status?: string }>({
            action: "reschedule",
            scheduleId: row.source.schedule.id,
            replacementId: row.choice!.instructorId,
            slot: row.choice!.slot,
            reason: row.reason.trim(),
            expected: {
              ...scheduleIdentity(row.source.schedule),
              learner_id: row.source.learnerId,
            },
          }),
        result: (key, outcome, error, savedStatus) => {
          if (!alive.current) return;
          if (isAccessDeniedMessage(error)) {
            // Do not wait for background discovery to hide cached class data
            // after an assignment request is refused by existing Operations auth.
            stopRef.current = true;
            setAssignmentAccessDenied(true);
          }
          change((old) =>
            old.map((row) =>
              row.source.key === key
                ? {
                    ...row,
                    outcome,
                    error: error ?? null,
                    savedStatus,
                    ...(outcome === "failed"
                      ? { needsRefresh: true, reviewed: false, selected: false }
                      : {}),
                    ...(outcome === "succeeded"
                      ? { selected: false, needsRefresh: false }
                      : {}),
                  }
                : row,
            ),
          );
        },
        // Each SERVER call already rereads authoritative availability. Do not
        // rescan every instructor/class after every row in a large pass; mark
        // cached options stale now and refresh active coverage once at the end.
        saved: () => {
          void client.invalidateQueries({
            queryKey: ["trainer-replacements"],
            refetchType: "none",
          });
        },
      });
    } finally {
      runningRef.current = false;
      if (alive.current) {
        setRunning(false);
        setMessage(
          stopRef.current
            ? "Stopped after the current class. Saved rows remain saved; unsubmitted rows retain their selections."
            : "Selected assignments processed. Saved rows are never retried; refresh/review rows needing attention.",
        );
      }
      invalidate();
      // Active shared queries revalidate through invalidate() above. Starting
      // a second refetch here would cancel/duplicate that work. Failed rows
      // still require explicit refresh/review before another attempt.
    }
  };
  return {
    drafts,
    coverage,
    accessDenied:
      assignmentAccessDenied ||
      coverage.accessDenied ||
      searches.some((search) => isAccessDeniedMessage(search.error?.message)),
    ready,
    running,
    refreshing,
    message,
    searchFor,
    validate,
    summary: bulkSummary(drafts),
    edit,
    choose,
    accept,
    refresh,
    commit,
    stop: () => {
      stopRef.current = true;
      setMessage("Stopping after the current class finishes…");
    },
    applyReason: (reason: string) => {
      if (!runningRef.current)
        change((old) =>
          old.map((d) =>
            d.outcome !== "succeeded" && d.active && !d.source.escalation
              ? { ...d, reason, reviewed: false, selected: false }
              : d,
          ),
        );
    },
    acceptAll: () => {
      if (!runningRef.current)
        change((old) =>
          old.map((d) =>
            !validate(d)
              ? { ...d, reviewed: true, selected: true, notice: null }
              : d,
          ),
        );
    },
    escalationSaved: (key: string, status?: string) => {
      edit(key, {
        outcome: "succeeded",
        savedStatus: status,
        selected: false,
        needsRefresh: false,
        error: null,
        notice:
          "Saved through the existing No Replacement resolution workflow.",
      });
      invalidate();
    },
  };
}
