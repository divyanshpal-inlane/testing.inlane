import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, X } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/context/auth-context";
import {
  ESCALATION_FILTERS,
  type EscalationFilter,
  type EscalationQueueRow,
  fetchEscalationCase,
  fetchEscalationQueue,
} from "@/queries/trainerEscalations";

import EscalationResolution from "./EscalationResolution";
import TrainerCoveragePermissionGate from "./TrainerCoveragePermissionGate";
import { caseClassLabel, caseStatusLabel } from "./TrainerReallocationPanel";

const levelLabel = (level: EscalationQueueRow["level"]) =>
  level == null ? "General Queue" : `L${level}`;
const levelStyle = (level: EscalationQueueRow["level"]) =>
  level === 3
    ? "border-red-400 bg-red-50 text-red-950"
    : level === 2
      ? "border-orange-400 bg-orange-50 text-orange-950"
      : level === 1
        ? "border-amber-300 bg-amber-50 text-amber-950"
        : "border-slate-300 bg-slate-50 text-slate-900";
const clock = (value: string | null) =>
  value
    ? new Date(value).toLocaleString("en-GB", { timeZone: "Asia/Kolkata" })
    : "—";
const duration = (seconds: number) => {
  const minutes = Math.floor(Math.abs(seconds) / 60);
  return minutes >= 1440
    ? `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};
function CaseSummary({ row }: { row: EscalationQueueRow }) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">
          {row.learner_name || "Learner name not recorded"}
        </h3>
        <span
          className={`rounded border px-2 py-1 text-xs font-semibold ${levelStyle(row.level)}`}
          data-testid="escalation-level"
        >
          {levelLabel(row.level)}
          {row.level === 3
            ? " · Highest escalation"
            : row.level === 2
              ? " · High priority"
              : row.level == null
                ? " · Not yet escalated"
                : ""}
        </span>
      </div>
      <dl className="grid gap-1 text-xs">
        <div>
          <dt className="inline font-medium">Current owner: </dt>
          <dd className="inline">
            {row.owner.name
              ? `${row.owner.name} · ${row.owner.role}`
              : row.level == null
                ? row.owner.role
                : `Owner not configured · ${row.owner.role}`}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Class: </dt>
          <dd className="inline">
            {row.class_date
              ? caseClassLabel({
                  date: row.class_date,
                  start_time: row.start_time,
                  end_time: row.end_time,
                }) + " IST"
              : "Not yet scheduled"}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Previous/affected trainer: </dt>
          <dd className="inline">
            {row.previous_trainer_name || "Not recorded"}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Reallocation status: </dt>
          <dd className="inline">{caseStatusLabel(row.status)} · Unresolved</dd>
        </div>
        <div>
          <dt className="inline font-medium">Class status: </dt>
          <dd className="inline">
            {row.class_status
              ? caseStatusLabel(row.class_status)
              : "Not scheduled"}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Reason: </dt>
          <dd className="inline whitespace-pre-wrap">
            {row.reason || "Not recorded"}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Opened: </dt>
          <dd className="inline">
            {clock(row.created_at)} IST · {duration(row.age_seconds)} open
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Current level entered: </dt>
          <dd className="inline">
            {row.escalated_to_level_at
              ? `${clock(row.escalated_to_level_at)} IST`
              : "Not escalated"}
          </dd>
        </div>
      </dl>
      <p className="text-xs font-medium" data-testid="escalation-next">
        {row.next_level == null
          ? "L3 is the highest escalation level."
          : row.next_due_seconds != null && row.next_due_seconds <= 0
            ? `L${row.next_level} threshold reached · awaiting automatic job. Current level remains ${levelLabel(row.level)}.`
            : `Next: L${row.next_level} in ${duration(row.next_due_seconds ?? 0)} · ${clock(row.next_due_at)} IST`}
      </p>
    </>
  );
}

export default function EscalationQueuePanel(props: {
  onClose: () => void;
  onOpenCoverage: (row: EscalationQueueRow) => void;
}) {
  return (
    <TrainerCoveragePermissionGate permission="trainer_coverage_view">
      <TrainerCoveragePermissionGate permission="trainer_coverage_escalations">
        <EscalationQueueContent {...props} />
      </TrainerCoveragePermissionGate>
    </TrainerCoveragePermissionGate>
  );
}
function EscalationQueueContent({
  onClose,
  onOpenCoverage,
}: {
  onClose: () => void;
  onOpenCoverage: (row: EscalationQueueRow) => void;
}) {
  const { user } = useAuth();
  const client = useQueryClient();
  const [filter, setFilter] = useState<EscalationFilter>("all");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["trainer-escalation-queue", user?.id, filter, page],
    queryFn: ({ signal }) => fetchEscalationQueue(filter, page, signal),
    enabled: !!user?.id,
    retry: false,
    staleTime: 0,
    refetchInterval: 30000,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.state.status === "success" &&
      previousQuery.queryKey[1] === user?.id
        ? previous
        : undefined,
  });
  const detail = useQuery({
    queryKey: ["trainer-escalation-case", user?.id, selected],
    queryFn: ({ signal }) => fetchEscalationCase(selected!, signal),
    enabled: !!user?.id && !!selected,
    retry: false,
    staleTime: 0,
    refetchInterval: 30000,
  });
  const refresh = () => {
    void query.refetch();
    if (selected) void detail.refetch();
  };
  const valid = !!user?.id && !query.error;
  const rows = valid ? (query.data?.rows ?? []) : [];
  const loading = query.isPending && !!user?.id;
  return (
    <section
      aria-label="Escalation Queue"
      data-testid="escalation-queue-panel"
      className="absolute bottom-3 right-14 top-14 z-20 flex w-[44rem] max-w-[calc(100%-4.5rem)] flex-col overflow-hidden rounded-md border bg-background shadow-lg"
    >
      <header className="shrink-0 space-y-2 border-b p-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Escalation Queue</h2>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close Escalation Queue"
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Current unresolved cases · highest persisted level, then oldest first.
          Times in IST.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs" htmlFor="escalation-level-filter">
            Escalation level
          </label>
          <select
            id="escalation-level-filter"
            className="h-8 rounded border bg-background px-2 text-xs"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value as EscalationFilter);
              setPage(0);
              setSelected(null);
            }}
          >
            {ESCALATION_FILTERS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={refresh}
            disabled={query.isFetching || detail.isFetching}
          >
            Refresh queue
          </Button>
        </div>
        <div
          role="status"
          className="h-5 truncate text-xs text-muted-foreground"
        >
          {query.isFetching && !loading
            ? "Updating queue…"
            : query.data && !query.error
              ? `Showing ${ESCALATION_FILTERS.find((f) => f.value === query.data.level)?.label} · evaluated ${clock(query.data.evaluated_at)} IST`
              : ""}
        </div>
      </header>
      <div
        aria-label="Escalation queue results"
        aria-busy={query.isFetching || detail.isFetching}
        className="min-h-0 flex-1 space-y-3 overflow-y-scroll overscroll-contain p-3 text-sm"
        style={{ scrollbarGutter: "stable" }}
      >
        {!user?.id ? (
          <p role="alert">Sign in required to view the escalation queue.</p>
        ) : (
          <>
            {loading && <p role="status">Loading escalation cases…</p>}
            {query.error && (
              <p role="alert">
                {query.error.message}{" "}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={refresh}
                >
                  Retry queue
                </Button>
              </p>
            )}
            {selected ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSelected(null)}
                >
                  <ArrowLeft className="mr-1 h-3 w-3" />
                  Back to queue
                </Button>
                {detail.isPending && <p role="status">Loading current case…</p>}
                {detail.error && (
                  <p role="alert">
                    {detail.error.message}{" "}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={refresh}
                    >
                      Retry case
                    </Button>
                  </p>
                )}
                {valid && !detail.error && detail.data && (
                  <div
                    className="space-y-3"
                    data-testid="escalation-case-review"
                  >
                    <CaseSummary row={detail.data.row} />
                    {detail.data.can_resolve && detail.data.schedule ? (
                      <EscalationResolution
                        schedule={detail.data.schedule}
                        caseId={detail.data.row.id}
                        onResolved={() => {
                          setSelected(null);
                          void client.invalidateQueries({
                            queryKey: ["trainer-escalation-queue"],
                          });
                          void client.removeQueries({
                            queryKey: ["trainer-escalation-case"],
                          });
                        }}
                      />
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        This case is available for review. Manual
                        override/reschedule here requires the existing open No
                        Replacement status and a scheduled class. Other existing
                        actions remain in the coverage workflow.
                      </p>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => onOpenCoverage(detail.data.row)}
                    >
                      Open existing coverage workflow
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <>
                {valid && !loading && query.data && rows.length === 0 && (
                  <p role="status">
                    {query.data.page > 0
                      ? "No active unresolved cases on this page. Try Previous."
                      : "No active unresolved cases for this escalation level."}
                  </p>
                )}
                {rows.map((row) => (
                  <article
                    key={row.id}
                    className="space-y-2 rounded-md border p-3"
                    data-testid="escalation-queue-case"
                  >
                    <CaseSummary row={row} />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={query.isFetching}
                      onClick={() => setSelected(row.id)}
                    >
                      Review case
                    </Button>
                  </article>
                ))}
              </>
            )}
          </>
        )}
      </div>
      <footer className="flex shrink-0 items-center justify-between gap-2 border-t p-3 text-xs">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={
            !valid || !query.data || query.data.page === 0 || query.isFetching
          }
          onClick={() => {
            setPage((query.data?.page ?? 0) - 1);
            setSelected(null);
          }}
        >
          Previous
        </Button>
        <span>Page {(query.data?.page ?? page) + 1}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={
            !valid ||
            !query.data?.has_next ||
            query.data.page >= 1000 ||
            query.isFetching
          }
          onClick={() => {
            setPage((query.data?.page ?? 0) + 1);
            setSelected(null);
          }}
        >
          Next
        </Button>
      </footer>
    </section>
  );
}
