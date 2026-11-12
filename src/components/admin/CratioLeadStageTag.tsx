// Small badge showing a learner's Cratio "Lead Stage" (e.g. "Converted",
// "Demo Scheduled"). Looked up from the CRM by phone, falling back to e-mail
// when no phone matched anything. Renders nothing when the CRM isn't
// configured, no phone/e-mail is available, or no matching lead was found —
// it is a bonus hint, never a blocker.
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";

import { fetchCratioLeadStage } from "@/lib/cratioLeadStage";

// Presentation-only badge for a lead stage already resolved elsewhere (e.g.
// by a batch lookup for a page of rows). Use this instead of
// <CratioLeadStageTag> whenever a list has more than a handful of rows, so
// the page issues one paced batch call instead of one independent lookup per
// row (Cratio allows only 2 requests/sec per key).
export function LeadStageBadge({
  stage,
  className = "",
  showLabel = false,
}: {
  stage?: string | null;
  className?: string;
  // When true the badge reads "Lead Stage - <stage>" (used on Customer Details
  // so it's self-explanatory); dense lists leave it off to stay compact.
  showLabel?: boolean;
}) {
  if (!stage) return null;
  return (
    <span
      className={`inline-flex items-center rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-medium text-indigo-700 ${className}`}
      title="Lead Stage (Cratio CRM)"
    >
      {showLabel ? `Lead Stage - ${stage}` : stage}
    </span>
  );
}

// Placeholder for the tag's slot while a lookup is in flight, so the badge
// doesn't just pop in seconds later. Shown by both the single ("lookupStage")
// and batch ("lookupStagesBatch") paths so they look identical.
export function LeadStageLoadingBadge({
  className = "",
}: {
  className?: string;
}) {
  return (
    <span
      aria-label="Loading lead stage from Cratio CRM"
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-600 ${className}`}
      title="Fetching Lead Stage from Cratio CRM"
    >
      <Loader2 className="h-3 w-3 animate-spin" />
      Loading
    </span>
  );
}

export function CratioLeadStageTag({
  phone,
  email,
  className = "",
  showLabel = false,
}: {
  phone?: string | null;
  email?: string | null;
  className?: string;
  showLabel?: boolean;
}) {
  const p = (phone ?? "").trim();
  const e = (email ?? "").trim();
  const { data, isLoading } = useQuery({
    queryKey: ["cratio-lead-stage", p, e],
    queryFn: () => fetchCratioLeadStage(p, e),
    enabled: !!(p || e),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  if (!p && !e) return null;
  // The lookup hits the CRM through the edge function, which answers a couple
  // of seconds after the dialog paints: hold the slot instead of leaving it
  // empty and letting the badge appear late.
  if (isLoading) return <LeadStageLoadingBadge className={className} />;
  if (!data?.configured || !data.found || !data.stage) return null;

  return (
    <LeadStageBadge
      stage={data.stage}
      className={className}
      showLabel={showLabel}
    />
  );
}
