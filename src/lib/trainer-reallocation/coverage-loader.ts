import { trainerRequest } from "./client";
import type { AffectedResponse } from "./types";

// Preserve per-instructor Query cache keys, but share auth/HTTP overhead. These
// are independent discovery reads; no eligibility results are cached here.
const BATCH_SIZE = 12;
const MAX_BATCHES = 2;
// Poll timers fire as separate tasks. A microtask-only batch would collapse
// startup requests but regress to one HTTP call per instructor on every poll.
const BATCH_WINDOW_MS = 8;
type Pending = {
  id: string;
  signal?: AbortSignal;
  resolve: (data: AffectedResponse) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
};
const waiting: Pending[] = [];
let active = 0;
let scheduled = false;
const aborted = () => new DOMException("View closed", "AbortError");

function schedule() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    while (active < MAX_BATCHES && waiting.length) {
      const batch = waiting.splice(0, BATCH_SIZE);
      active++;
      void load(batch).finally(() => {
        active--;
        schedule();
      });
    }
  }, BATCH_WINDOW_MS);
}

async function load(batch: Pending[]) {
  const controller = new AbortController();
  const cancelIfUnused = () => {
    if (batch.every((item) => item.signal?.aborted)) controller.abort();
  };
  for (const item of batch)
    item.signal?.addEventListener("abort", cancelIfUnused, { once: true });
  try {
    cancelIfUnused();
    const response = await trainerRequest<{
      results: {
        instructorId: string;
        data?: AffectedResponse;
        error?: string;
      }[];
    }>(
      {
        action: "affectedBatch",
        instructorIds: [...new Set(batch.map((item) => item.id))],
      },
      controller.signal,
    );
    // Match by identity, never array position. A missing/failed member must not
    // masquerade as an empty instructor or poison successful batch members.
    const results = new Map(
      response.results.map((item) => [item.instructorId, item]),
    );
    for (const item of batch) {
      const result = results.get(item.id);
      if (item.signal?.aborted) item.reject(aborted());
      else if (result?.data?.instructor?.id_instructor === item.id)
        item.resolve(result.data);
      else
        item.reject(
          new Error(
            result?.error ??
              "Instructor coverage could not be loaded. Click Retry.",
          ),
        );
    }
  } catch (error) {
    for (const item of batch) item.reject(error);
  } finally {
    for (const item of batch) {
      item.signal?.removeEventListener("abort", cancelIfUnused);
      item.cleanup();
    }
  }
}

export function fetchCoverage(instructorId: string, signal?: AbortSignal) {
  return new Promise<AffectedResponse>((resolve, reject) => {
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    const onAbort = () => {
      const index = waiting.indexOf(item);
      if (index >= 0) waiting.splice(index, 1);
      item.cleanup();
      reject(aborted());
    };
    const item: Pending = {
      id: instructorId,
      signal,
      resolve,
      reject,
      cleanup: () => signal?.removeEventListener("abort", onAbort),
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    waiting.push(item);
    schedule();
  });
}
