import { format, formatDistanceToNow } from "date-fns";
import { Loader2, UserRound } from "lucide-react";

import {
  actorRoleLabel,
  describeHistoryEntry,
  HISTORY_ACTION_BADGE,
  HISTORY_ACTION_LABEL,
  type ZoneHistoryEntry,
} from "@/lib/sales-dashboard/zone-history-format";
import { cn } from "@/lib/utils";

interface Props {
  entries: ZoneHistoryEntry[];
  isLoading?: boolean;
  available?: boolean;
  emptyHint?: string;
}

/**
 * Compact, per-instructor timeline used inside the Zone Map info card.
 *
 * The combined, filterable view lives in ZoneHistoryPanel; both share the same
 * formatting helpers so a change reads identically in either place.
 */
export function ZoneHistoryTimeline({
  entries,
  isLoading,
  available = true,
  emptyHint = "No changes recorded for this instructor yet.",
}: Props) {
  if (!available) {
    return (
      <p className="rounded border border-amber-500/40 bg-amber-500/5 p-2 text-[11px] text-amber-700">
        Change history is not enabled on this database yet. Apply migration{" "}
        <span className="font-mono">20261125_100000</span> to start recording
        polygon edits.
      </p>
    );
  }

  if (isLoading) {
    return (
      <p className="flex items-center gap-1.5 py-3 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Loading history…
      </p>
    );
  }

  if (entries.length === 0) {
    return <p className="py-3 text-xs text-muted-foreground">{emptyHint}</p>;
  }

  return (
    <ul className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
      {entries.map((entry) => (
        <li
          key={entry.id}
          className="rounded border bg-muted/20 p-1.5 text-[11px] leading-snug"
        >
          <div className="flex items-center justify-between gap-2">
            <span
              className={cn(
                "shrink-0 rounded border px-1 text-[10px] font-medium",
                HISTORY_ACTION_BADGE[entry.action],
              )}
            >
              {HISTORY_ACTION_LABEL[entry.action]}
            </span>
            <span
              className="shrink-0 text-muted-foreground"
              title={format(new Date(entry.changedAt), "PPpp")}
            >
              {formatDistanceToNow(new Date(entry.changedAt), {
                addSuffix: true,
              })}
            </span>
          </div>
          <p className="mt-1 flex items-center gap-1 truncate">
            <UserRound className="h-3 w-3 shrink-0 text-muted-foreground" />
            <span className="truncate font-medium">{entry.actorName}</span>
            <span className="shrink-0 text-muted-foreground">
              · {actorRoleLabel(entry.actorRole)}
            </span>
          </p>
          <p className="mt-0.5 text-muted-foreground">
            {describeHistoryEntry(entry)}
          </p>
          {entry.note ? (
            <p
              className="mt-0.5 truncate text-muted-foreground"
              title={entry.note}
            >
              “{entry.note}”
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
