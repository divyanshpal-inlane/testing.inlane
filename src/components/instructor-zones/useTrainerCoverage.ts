import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";

import { trainerRequest } from "@/lib/trainer-reallocation/client";
import { fetchCoverage } from "@/lib/trainer-reallocation/coverage-loader";
import { coverageQueueRows } from "@/lib/trainer-reallocation/queue";
import type {
  AffectedResponse,
  ReplacementResponse,
} from "@/lib/trainer-reallocation/types";

// Keep the per-instructor cache identity in both views. HTTP discovery is
// batched without merging instructor ownership, classes or eligibility rules.
export const fetchAffectedLearners = fetchCoverage;

// Class searches have their own bounded queue: a selected/affected class must
// not wait behind every unrelated instructor's discovery request.
const MAX_IN_FLIGHT = 4;
let inFlight = 0;
const waiting: { run: () => void; scheduleId: number }[] = [];
export function prioritizeReplacementSearch(scheduleId: number) {
  const index = waiting.findIndex((job) => job.scheduleId === scheduleId);
  if (index > 0) waiting.unshift(...waiting.splice(index, 1));
}
function fetchQueued<T>(
  load: () => Promise<T>,
  signal: AbortSignal,
  scheduleId: number,
) {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const index = waiting.findIndex((job) => job.run === run);
      if (index >= 0) waiting.splice(index, 1);
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("View closed", "AbortError"));
    };
    const run = () => {
      inFlight++;
      signal.removeEventListener("abort", onAbort);
      Promise.resolve()
        .then(() => {
          if (signal.aborted)
            throw new DOMException("View closed", "AbortError");
          return load();
        })
        .then(resolve, reject)
        .finally(() => {
          inFlight--;
          waiting.shift()?.run();
        });
    };
    if (signal.aborted) onAbort();
    else if (inFlight < MAX_IN_FLIGHT) run();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      waiting.push({ run, scheduleId });
    }
  });
}

// Subscribe only to useful changes. Query's structurally shared combined data
// stays referentially stable on polling/fetch-status notifications and map edits.
function summarize<T>(results: UseQueryResult<T, Error>[]) {
  return {
    data: results.map((result) => result.data),
    pending: results.some((result) => result.isPending),
    failed: results.flatMap((result, index) =>
      result.error
        ? [{ index, error: result.error, refetch: result.refetch }]
        : [],
    ),
    refetchers: results.map((result) => result.refetch),
  };
}

// One query identity and request implementation for background classification
// and the selected class detail. No second search API or eligibility engine.
export const coverageQueryKey = (id: string, accountId?: string) => [
  "trainer-coverage",
  id,
  ...(accountId ? [accountId] : []),
];
export const replacementQueryOptions = (
  scheduleId: number,
  accountId?: string,
) => ({
  queryKey: [
    "trainer-replacements",
    scheduleId,
    ...(accountId ? [accountId] : []),
  ],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchQueued(
      () =>
        trainerRequest<ReplacementResponse>(
          { action: "search", scheduleId },
          signal,
        ),
      signal,
      scheduleId,
    ),
  staleTime: 30000,
  retry: false,
  refetchInterval: 30000,
});

export function useTrainerCoverage(
  instructorIds: readonly string[],
  enabled = true,
  accountId?: string,
) {
  const ids = useMemo(
    () => [...new Set(instructorIds)].sort(),
    [instructorIds],
  );
  const queries = useMemo(
    () =>
      ids.map((id) => ({
        queryKey: coverageQueryKey(id, accountId),
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          fetchAffectedLearners(id, signal),
        staleTime: 20000,
        retry: false,
        enabled,
        refetchInterval: 20000,
      })),
    [ids, enabled, accountId],
  );
  const results = useQueries({ queries, combine: summarize<AffectedResponse> });
  // Removing feature-specific permission keys must not expose retained data
  // after existing authentication/Operations authorization is revoked.
  const discoveryDenied = results.failed.some(({ error }) =>
    /permission|sign in|access.*(?:denied|required)|unauthorized|forbidden/i.test(
      error.message,
    ),
  );
  const contexts = useMemo(
    () =>
      discoveryDenied
        ? []
        : results.data.filter((data): data is AffectedResponse => !!data),
    [results.data, discoveryDenied],
  );
  const scheduleIds = useMemo(
    () =>
      [
        ...new Set(
          coverageQueueRows(contexts)
            .filter((row) => row.item.coverageStatus !== "reallocated")
            .flatMap((row) =>
              row.item.schedules
                .filter((s) => !row.item.unconfirmedScheduleIds?.includes(s.id))
                .map((s) => s.id),
            ),
        ),
      ].sort((a, b) => a - b),
    [contexts],
  );
  const searchQueries = useMemo(
    () =>
      scheduleIds.map((id) => ({
        ...replacementQueryOptions(id, accountId),
        enabled,
      })),
    [scheduleIds, enabled, accountId],
  );
  const searches = useQueries({
    queries: searchQueries,
    combine: summarize<ReplacementResponse>,
  });
  const accessDenied =
    discoveryDenied ||
    searches.failed.some(({ error }) =>
      /permission|sign in|access.*(?:denied|required)|unauthorized|forbidden/i.test(
        error.message,
      ),
    );
  const rows = useMemo(
    () =>
      accessDenied
        ? []
        : coverageQueueRows(
            contexts,
            new Map(
              searches.data.flatMap(
                (data, index): [number, ReplacementResponse | null][] =>
                  // Query retains old data after a failed refresh. Explicit failure
                  // overrides cached eligibility and historical no-match cases.
                  searches.failed.some((failure) => failure.index === index)
                    ? [[scheduleIds[index], null]]
                    : data
                      ? [[scheduleIds[index], data]]
                      : [],
              ),
            ),
          ),
    [contexts, scheduleIds, searches.data, searches.failed, accessDenied],
  );
  return {
    contexts: accessDenied ? [] : contexts,
    rows,
    accessDenied,
    hasUnverifiedClasses: rows.some(
      (row) => row.unverifiedSchedules.length > 0,
    ),
    isDiscoveryLoading: results.pending,
    discoveryError: results.failed[0]?.error ?? null,
    isLoading: results.pending || searches.pending,
    error: results.failed[0]?.error ?? searches.failed[0]?.error ?? null,
    failedCount: results.failed.length,
    loadedCount: contexts.length,
    totalCount: ids.length,
    refetch: () => {
      const failed = [...results.failed, ...searches.failed];
      return Promise.all(
        (failed.length
          ? failed.map((result) => result.refetch)
          : [...results.refetchers, ...searches.refetchers]
        ).map((refetch) => refetch()),
      );
    },
  };
}
