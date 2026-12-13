import { useQuery } from "@tanstack/react-query";
import { format, formatDistanceToNow } from "date-fns";
import {
  ChevronLeft,
  ChevronRight,
  History as HistoryIcon,
  Loader2,
  RefreshCw,
  UserRound,
} from "lucide-react";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  fetchZoneHistoryPage,
  type ZoneHistoryFilters,
} from "@/lib/sales-dashboard/zone-history";
import {
  actorRoleLabel,
  entityTypeLabel,
  formatRoughChange,
  formatVertexChange,
  HISTORY_ACTION_BADGE,
  HISTORY_ACTION_LABEL,
  HISTORY_ACTIONS,
  ZONE_ENTITY_LABEL,
  ZONE_ENTITY_TYPES,
  type ZoneEntityType,
  type ZoneHistoryAction,
} from "@/lib/sales-dashboard/zone-history-format";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 20;

interface Props {
  instructors: { id: string; name: string }[];
  /** Jump back to the map with this instructor selected. */
  onOpenInstructor: (instructorId: string) => void;
}

function startOfDay(date: string): string {
  return new Date(`${date}T00:00:00`).toISOString();
}

function endOfDay(date: string): string {
  return new Date(`${date}T23:59:59.999`).toISOString();
}

/**
 * Combined, all-instructor audit trail shown in the page's "History" tab.
 *
 * Kept as its own component so the (already very large) Zone Map file does not
 * grow another 300 lines, and so the query/filter state is independent of the
 * map selection.
 */
export function ZoneHistoryPanel({ instructors, onOpenInstructor }: Props) {
  const [page, setPage] = useState(0);
  const [instructorId, setInstructorId] = useState("");
  const [entityType, setEntityType] = useState<"" | ZoneEntityType>("");
  const [action, setAction] = useState<"" | ZoneHistoryAction>("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const filters: ZoneHistoryFilters = {
    instructorId: instructorId || null,
    entityType: entityType || null,
    action: action || null,
    from: from ? startOfDay(from) : null,
    to: to ? endOfDay(to) : null,
  };

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: [
      "zone-history",
      "page",
      page,
      filters.instructorId,
      filters.entityType,
      filters.action,
      filters.from,
      filters.to,
    ],
    queryFn: () => fetchZoneHistoryPage(filters, page, PAGE_SIZE),
    staleTime: 15_000,
  });

  const nameById = useMemo(
    () => new Map(instructors.map((i) => [i.id, i.name])),
    [instructors],
  );

  const total = data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const rows = data?.entries ?? [];
  const available = data?.available ?? true;

  const resetPage = () => setPage(0);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b px-4 py-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <HistoryIcon className="h-4 w-4" />
            Service-area change history
          </h2>
          <p className="text-xs text-muted-foreground">
            Every change to instructor areas and company service areas, newest
            first.{" "}
            {available
              ? `${total.toLocaleString()} recorded change${total === 1 ? "" : "s"}.`
              : ""}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void refetch()}
          disabled={isFetching}
        >
          <RefreshCw
            className={cn("mr-1.5 h-3.5 w-3.5", isFetching && "animate-spin")}
          />
          Refresh
        </Button>
      </div>

      <div className="flex flex-wrap items-end gap-2 border-b bg-muted/20 px-4 py-2">
        <label className="flex min-w-[12rem] flex-col gap-1 text-[11px] font-medium text-muted-foreground">
          Instructor
          <select
            value={instructorId}
            onChange={(e) => {
              setInstructorId(e.target.value);
              resetPage();
            }}
            className="h-8 rounded-md border bg-background px-2 text-xs text-foreground"
            aria-label="Filter history by instructor"
          >
            <option value="">All instructors</option>
            {instructors.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
          Type
          <select
            value={entityType}
            onChange={(e) => {
              setEntityType(e.target.value as "" | ZoneEntityType);
              resetPage();
            }}
            className="h-8 rounded-md border bg-background px-2 text-xs text-foreground"
            aria-label="Filter history by area type"
          >
            <option value="">All types</option>
            {ZONE_ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {ZONE_ENTITY_LABEL[t]}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
          Change
          <select
            value={action}
            onChange={(e) => {
              setAction(e.target.value as "" | ZoneHistoryAction);
              resetPage();
            }}
            className="h-8 rounded-md border bg-background px-2 text-xs text-foreground"
            aria-label="Filter history by change type"
          >
            <option value="">All changes</option>
            {HISTORY_ACTIONS.map((a) => (
              <option key={a} value={a}>
                {HISTORY_ACTION_LABEL[a]}
              </option>
            ))}
          </select>
        </label>

        <label
          htmlFor="zone-history-from"
          className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground"
        >
          From
          <Input
            id="zone-history-from"
            type="date"
            value={from}
            max={to || undefined}
            onChange={(e) => {
              setFrom(e.target.value);
              resetPage();
            }}
            className="h-8 w-36 text-xs"
            aria-label="History from date"
          />
        </label>

        <label
          htmlFor="zone-history-to"
          className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground"
        >
          To
          <Input
            id="zone-history-to"
            type="date"
            value={to}
            min={from || undefined}
            onChange={(e) => {
              setTo(e.target.value);
              resetPage();
            }}
            className="h-8 w-36 text-xs"
            aria-label="History to date"
          />
        </label>

        {instructorId || entityType || action || from || to ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setInstructorId("");
              setEntityType("");
              setAction("");
              setFrom("");
              setTo("");
              resetPage();
            }}
          >
            Clear filters
          </Button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {!available ? (
          <div className="m-4 rounded-md border border-amber-500/40 bg-amber-500/5 p-4 text-sm text-amber-700">
            <p className="font-medium">Change history is not enabled yet.</p>
            <p className="mt-1 text-xs">
              Apply{" "}
              <span className="font-mono">
                supabase/migrations/20261125_100000_create_instructor_service_zone_history.sql
              </span>{" "}
              to start recording who edits which service area. Polygon saves
              keep working without it.
            </p>
          </div>
        ) : isLoading ? (
          <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading history…
          </p>
        ) : rows.length === 0 ? (
          <p className="p-6 text-sm text-muted-foreground">
            No changes match these filters.
          </p>
        ) : (
          <table className="w-full min-w-[54rem] border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 bg-background">
              <tr className="border-b text-[10px] uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-2 font-medium">When</th>
                <th className="px-3 py-2 font-medium">Area</th>
                <th className="px-3 py-2 font-medium">Change</th>
                <th className="px-3 py-2 font-medium">By</th>
                <th className="px-3 py-2 font-medium">Vertices</th>
                <th className="px-3 py-2 font-medium">Rough</th>
                <th className="px-3 py-2 font-medium">Type</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((entry) => (
                <tr
                  key={entry.id}
                  className="border-b align-top transition-colors hover:bg-accent/40"
                >
                  <td className="whitespace-nowrap px-4 py-2">
                    <div className="font-medium">
                      {formatDistanceToNow(new Date(entry.changedAt), {
                        addSuffix: true,
                      })}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {format(new Date(entry.changedAt), "dd MMM yyyy, HH:mm")}
                    </div>
                  </td>
                  <td className="max-w-[16rem] px-3 py-2">
                    {entry.entityType === "service_area" ? (
                      <>
                        <div className="truncate font-medium">
                          {entry.serviceAreaName ?? "Service area"}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {entry.serviceAreaKind === "excluded"
                            ? "Excluded pocket"
                            : "Serviceable area"}
                        </div>
                      </>
                    ) : entry.instructorId ? (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenInstructor(entry.instructorId as string)
                        }
                        className="truncate text-left font-medium text-primary hover:underline"
                        title="Show this instructor on the map"
                      >
                        {nameById.get(entry.instructorId) ??
                          "Unknown instructor"}
                      </button>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className={cn(
                        "inline-block rounded border px-1.5 py-0.5 text-[10px] font-medium",
                        HISTORY_ACTION_BADGE[entry.action],
                      )}
                    >
                      {HISTORY_ACTION_LABEL[entry.action]}
                    </span>
                    {entry.note ? (
                      <p
                        className="mt-1 max-w-[16rem] truncate text-[11px] text-muted-foreground"
                        title={entry.note}
                      >
                        {entry.note}
                      </p>
                    ) : null}
                  </td>
                  <td className="max-w-[12rem] px-3 py-2">
                    <div className="flex items-center gap-1">
                      <UserRound className="h-3 w-3 shrink-0 text-muted-foreground" />
                      <span className="truncate font-medium">
                        {entry.actorName}
                      </span>
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {actorRoleLabel(entry.actorRole)}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {formatVertexChange(entry)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {formatRoughChange(entry) || "—"}
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">
                    {entityTypeLabel(entry.entityType)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t px-4 py-2 text-xs">
        <span className="text-muted-foreground">
          {total === 0
            ? "No changes"
            : `Showing ${page * PAGE_SIZE + 1}–${Math.min(
                (page + 1) * PAGE_SIZE,
                total,
              )} of ${total.toLocaleString()}`}
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            disabled={page <= 0 || isFetching}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            Prev
          </Button>
          <span className="px-1 text-muted-foreground">
            Page {page + 1} / {pageCount}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page + 1 >= pageCount || isFetching}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}
