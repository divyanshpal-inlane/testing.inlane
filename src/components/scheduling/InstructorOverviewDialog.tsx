import { Loader2, Search, Users } from "lucide-react";
import { useMemo, useState } from "react";

import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  INSTRUCTOR_STATUSES,
  type InstructorStatus,
} from "@/constants/instructorStatus";
import { matchesTrainerQuery } from "@/lib/trainer-reallocation/queue";

export interface OverviewRosterEntry {
  id: string;
  name: string;
  status: InstructorStatus;
  company?: boolean;
}

const initials = (name: string) =>
  name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
const statusMeta = (status: InstructorStatus) =>
  INSTRUCTOR_STATUSES.find((meta) => meta.value === status);

// Display only: names grouped by the roster's own status. Never changes a
// status, availability or any matching rule.
function Column({
  testId,
  title,
  status,
  entries,
}: {
  testId: string;
  title: string;
  status: InstructorStatus;
  entries: readonly OverviewRosterEntry[];
}) {
  const meta = statusMeta(status);
  const [query, setQuery] = useState("");
  const shown = useMemo(
    () =>
      entries
        .filter((entry) => !query.trim() || matchesTrainerQuery(entry, query))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [entries, query],
  );
  return (
    <section
      aria-label={title}
      data-testid={testId}
      className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border bg-background"
    >
      <h3 className="flex items-center gap-2 border-b px-4 py-3 text-base font-semibold">
        <span
          aria-hidden="true"
          className={`h-2.5 w-2.5 rounded-full ${meta?.dotClass ?? ""}`}
        />
        {title}
        <span data-testid={`${testId}-count`}>({entries.length})</span>
      </h3>
      <div className="relative px-4 pt-3">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute left-7 top-1/2 mt-1.5 h-4 w-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          aria-label={`Search ${title}`}
          placeholder="Search instructor (name / ID)"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="pl-9"
        />
      </div>
      {/* Fixed label row: the list scrolls underneath it, never through it. */}
      <div className="mt-3 border-y bg-muted px-4 py-2 text-xs font-medium text-muted-foreground">
        Instructor
      </div>
      <ul
        aria-label={`${title} list`}
        className="max-h-[calc(90vh-18rem)] min-h-[8rem] flex-1 overflow-y-auto overflow-x-hidden"
      >
        {shown.length === 0 ? (
          <li className="px-4 py-6 text-center text-sm text-muted-foreground">
            {query.trim() ? "No matching instructors." : "No instructors."}
          </li>
        ) : (
          shown.map((entry) => (
            <li
              key={entry.id}
              data-testid="overview-instructor-row"
              className="flex min-w-0 items-center gap-3 border-b px-4 py-2.5 text-sm last:border-b-0"
            >
              <Avatar className="h-8 w-8 shrink-0">
                <AvatarFallback className="bg-primary/10 text-xs font-semibold text-primary">
                  {initials(entry.name)}
                </AvatarFallback>
              </Avatar>
              <span className="min-w-0 flex-1 truncate font-medium">
                {entry.name}
              </span>
              {entry.company && (
                <Badge variant="secondary" className="shrink-0">
                  Company backup
                </Badge>
              )}
            </li>
          ))
        )}
      </ul>
    </section>
  );
}

export default function InstructorOverviewDialog({
  open,
  onOpenChange,
  roster,
  loading,
  error,
  onRetry,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roster: readonly OverviewRosterEntry[];
  loading: boolean;
  error: Error | null | undefined;
  onRetry: () => void;
}) {
  const by = (status: InstructorStatus) =>
    roster.filter((entry) => entry.status === status);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="instructor-overview-dialog"
        className="max-h-[90vh] max-w-[min(96vw,80rem)] gap-4 overflow-hidden p-6"
      >
        <DialogHeader className="pr-12">
          <DialogTitle className="flex items-center gap-2 text-xl font-bold text-primary">
            <Users aria-hidden="true" className="h-5 w-5" />
            Instructor Overview
          </DialogTitle>
        </DialogHeader>
        {loading ? (
          <p
            role="status"
            className="flex items-center gap-2 py-10 text-sm text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" /> Loading instructors…
          </p>
        ) : error ? (
          <div role="alert" className="space-y-2 py-6 text-sm text-destructive">
            <p>Instructors could not be loaded: {error.message}</p>
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="grid min-h-0 grid-cols-1 gap-4 lg:grid-cols-3">
            <Column
              testId="overview-column-active"
              title="Active Instructors"
              status="active"
              entries={by("active")}
            />
            <Column
              testId="overview-column-on_break"
              title="On Break"
              status="on_break"
              entries={by("on_break")}
            />
            <Column
              testId="overview-column-inactive"
              title="Inactive Instructors"
              status="inactive"
              entries={by("inactive")}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
