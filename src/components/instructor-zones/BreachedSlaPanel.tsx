import { AlertTriangle, Loader2, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { CoverageSlaCase } from "@/lib/trainer-reallocation/types";

import { caseClassLabel, caseStatusLabel } from "./TrainerReallocationPanel";

// Phase 1 Support report: open trainer reallocation cases whose configured
// `reallocation_sla_hours` has already elapsed. Reuses the exact same case
// records/timestamps as the Stuck queue (`trainer_coverage_stuck()`); this
// component only presents them, it never computes SLA itself. No manual
// "mark breached" exists - membership and order are entirely time-derived.
function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}
const formatClock = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? "Unknown"
    : date.toLocaleString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
};

export default function BreachedSlaPanel({
  cases,
  isLoading,
  error,
  onRetry,
  onClose,
}: {
  cases: readonly CoverageSlaCase[];
  isLoading: boolean;
  error: Error | null;
  onRetry: () => void;
  onClose: () => void;
}) {
  const [searchDraft, setSearchDraft] = useState("");
  const learnerSearch = searchDraft.trim().toLowerCase();
  const matchingCases = useMemo(
    () =>
      cases.filter((c) =>
        (c.learner_name ?? "").toLowerCase().includes(learnerSearch),
      ),
    [cases, learnerSearch],
  );
  const contentRef = useRef<HTMLDivElement>(null);
  const resetScroll = () => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  };

  return (
    <section
      aria-label="Breached SLA"
      data-testid="breached-sla-panel"
      className="absolute bottom-3 right-14 top-14 z-20 flex w-96 max-w-[calc(100%-4.5rem)] flex-col rounded-md border bg-background shadow-lg"
    >
      <div className="flex items-center justify-between border-b p-3">
        <div>
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <AlertTriangle
              className="h-4 w-4 text-destructive"
              aria-hidden="true"
            />
            Breached SLA{" "}
            <span className="tabular-nums">
              ({isLoading || error ? "—" : cases.length})
            </span>
          </h2>
          <p className="text-xs text-muted-foreground">
            Open reallocation cases past the configured SLA, most overdue first.
          </p>
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Close Breached SLA"
          onClick={onClose}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>
      <div
        role="search"
        aria-label="Search Breached SLA"
        className="relative border-b p-3"
      >
        <Input
          type="search"
          aria-label="Search learner name"
          placeholder="Search learner name"
          className="h-9 w-full py-2 pr-10 text-sm [&::-webkit-search-cancel-button]:appearance-none"
          value={searchDraft}
          onChange={(e) => {
            setSearchDraft(e.target.value);
            resetScroll();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              resetScroll();
            }
          }}
        />
        {searchDraft && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="absolute right-3 top-3 h-9 w-9"
            aria-label="Clear learner search"
            onClick={() => {
              setSearchDraft("");
              resetScroll();
            }}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        )}
      </div>
      <div
        ref={contentRef}
        aria-busy={isLoading}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 text-sm"
      >
        {isLoading && (
          <p role="status" className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading breached SLA cases…
          </p>
        )}
        {error && (
          <p role="alert">
            {error.message}{" "}
            <Button size="sm" variant="outline" onClick={onRetry}>
              Retry
            </Button>
          </p>
        )}
        {!isLoading && !error && cases.length === 0 && (
          <p role="status">No open reallocation case is past its SLA.</p>
        )}
        {learnerSearch && !isLoading && !error && cases.length > 0 && (
          <p role="status" className="text-xs text-muted-foreground">
            {matchingCases.length > 0
              ? `Showing ${matchingCases.length} of ${cases.length} cases`
              : "No learners match your search."}
          </p>
        )}
        {!isLoading &&
          !error &&
          matchingCases.map((c) => (
            <div
              key={c.id}
              data-testid="breached-sla-case"
              className="space-y-1 rounded border border-destructive/40 p-3"
            >
              <p>
                <span
                  data-testid="breached-sla-learner"
                  className="inline-block rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-foreground"
                >
                  {c.learner_name}
                </span>
              </p>
              <p className="text-xs text-muted-foreground">
                Original trainer:{" "}
                <span className="font-medium text-foreground">
                  {c.original_instructor_name}
                </span>
              </p>
              <p className="text-xs text-muted-foreground">
                Current trainer:{" "}
                <span className="font-medium text-foreground">
                  {c.current_instructor_name}
                </span>
              </p>
              <p className="text-xs text-muted-foreground">
                Class:{" "}
                {c.schedule_id != null && c.date && c.start_time && c.end_time
                  ? caseClassLabel({
                      date: c.date,
                      start_time: c.start_time,
                      end_time: c.end_time,
                    })
                  : "Not yet scheduled"}
              </p>
              <p className="text-xs text-muted-foreground">
                Status:{" "}
                <span className="font-medium text-foreground">
                  {caseStatusLabel(c.status)}
                </span>
              </p>
              <p className="text-xs text-muted-foreground">
                Open since {formatClock(c.opened_at)} (
                {formatDuration(c.open_seconds)})
              </p>
              <p className="text-xs text-muted-foreground">
                SLA deadline: {formatClock(c.sla_deadline)}
              </p>
              <p
                data-testid="breached-sla-overdue"
                className="text-xs font-semibold text-destructive"
              >
                {formatDuration(c.overdue_seconds)} overdue
              </p>
            </div>
          ))}
      </div>
    </section>
  );
}
