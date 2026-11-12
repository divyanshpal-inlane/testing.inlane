// Shared hook for showing a Cratio "Lead Stage" tag next to each row of a
// (bounded, paginated) learner/enrollment list. Always goes through the
// batch edge-function action so a page of N rows issues one paced call
// instead of N independent ones -- Cratio allows only 2 requests/sec per key,
// so N simultaneous per-row lookups would throttle each other and often come
// back empty. Only use this for pages that are already paginated/limited
// (≈25 rows or fewer); an unbounded "all learners" list should not wire this
// up without pagination first.
import { useQuery } from "@tanstack/react-query";

import {
  fetchCratioLeadStagesBatch,
  LeadStageResult,
} from "@/lib/cratioLeadStage";

export type LeadStageRowInput = {
  key: string;
  phone?: string | null;
  email?: string | null;
};

export function useCratioLeadStages(
  rows: LeadStageRowInput[],
  enabled = true,
): Record<string, LeadStageResult> {
  const dedupedKey = rows.map((r) => r.key).join(",");
  const { data } = useQuery({
    queryKey: ["cratio-lead-stages-batch-rows", dedupedKey],
    queryFn: () => fetchCratioLeadStagesBatch(rows),
    enabled: enabled && rows.length > 0,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  return data ?? {};
}
