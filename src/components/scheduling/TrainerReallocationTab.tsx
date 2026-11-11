import { ChevronDown, Loader2, Maximize2, Users, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import NotificationHistoryDialog from "@/components/admin/NotificationHistoryDialog";
import BulkReallocationWorkspace from "@/components/instructor-zones/BulkReallocationWorkspace";
import TrainerReallocationPanel, {
  TRAINER_LEARNER_VIEWS,
  type TrainerLearnerView,
} from "@/components/instructor-zones/TrainerReallocationPanel";
import { useInstructorRoster } from "@/components/instructor-zones/useInstructorRoster";
import { useTrainerCoverage } from "@/components/instructor-zones/useTrainerCoverage";
import InstructorOverviewDialog from "@/components/scheduling/InstructorOverviewDialog";
import type { ReallocationDetailHostProps } from "@/components/scheduling/ReallocationDetailOutlet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type InstructorStatus } from "@/constants/instructorStatus";
import { useAuth } from "@/context/auth-context";
import {
  affectedInstructorOptions,
  groupInstructorsByStatus,
  pendingAffectedLearnerCounts,
} from "@/lib/trainer-reallocation/instructor-overview";
import {
  countCoverageLearners,
  countReallocatedRecords,
  matchesTrainerQuery,
} from "@/lib/trainer-reallocation/queue";

// Status groups in the order Operations reads them. Labels come from the
// application's own status metadata; only the group headings are phrased as
// "<Status> Instructors" (On Break reads naturally without it).
const GROUP_ORDER: InstructorStatus[] = [
  "active",
  "inactive",
  "on_break",
  "suspended",
  "offboarded",
];
const groupHeading = (status: InstructorStatus, label: string) =>
  status === "on_break" ? label : `${label} Instructors`;
// The map visualization is not part of this page; the panel still reports it.
const ignoreVisualization = () => undefined;

type OverviewGroup = ReturnType<typeof groupInstructorsByStatus>[number];

// Shared by the standalone page card and the Schedule Management sidebar.
// Display only: it never changes a status, availability or any matching rule.
function InstructorOverviewBody({
  allGroups,
  groups,
  instructorSearch,
  onSearch,
  visibleStatuses,
  onToggleStatus,
  rosterLoading,
  rosterError,
  onRetry,
  countsReady,
  pendingByInstructor,
  accessDenied,
  onShowLearners,
  onBulk,
}: {
  allGroups: OverviewGroup[];
  groups: OverviewGroup[];
  instructorSearch: string;
  onSearch: (value: string) => void;
  visibleStatuses: Record<InstructorStatus, boolean>;
  onToggleStatus: (status: InstructorStatus, on: boolean) => void;
  rosterLoading: boolean;
  rosterError: Error | null | undefined;
  onRetry: () => void;
  countsReady: boolean;
  pendingByInstructor: Map<string, number>;
  accessDenied: boolean | undefined;
  onShowLearners: (id: string, name: string) => void;
  onBulk: (instructor: { id: string; name: string }) => void;
}) {
  return (
    <>
      <Input
        type="search"
        aria-label="Filter instructors"
        placeholder="Search instructor name, ID or status"
        value={instructorSearch}
        onChange={(event) => onSearch(event.target.value)}
        className="max-w-md"
      />
      <fieldset
        className="space-y-1 rounded-md border p-2"
        data-testid="instructor-status-filters"
      >
        <legend className="px-1 text-xs font-medium text-muted-foreground">
          Show instructors by status
        </legend>
        {allGroups.map((group) => (
          <div
            key={group.value}
            className="flex items-center justify-between gap-2"
          >
            <span className="flex items-center gap-2 text-xs">
              <span
                className="tabular-nums text-muted-foreground"
                data-testid={`overview-status-count-${group.value}`}
              >
                {rosterLoading || rosterError ? "—" : group.instructors.length}
              </span>
              {group.label}
            </span>
            <Switch
              aria-label={`Show ${group.label} instructors`}
              checked={visibleStatuses[group.value]}
              onCheckedChange={(on) => onToggleStatus(group.value, on)}
            />
          </div>
        ))}
      </fieldset>
      {rosterLoading ? (
        <p
          role="status"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Loader2 className="h-4 w-4 animate-spin" /> Loading instructors…
        </p>
      ) : rosterError ? (
        <div role="alert" className="space-y-2 text-sm text-destructive">
          <p>Instructors could not be loaded: {rosterError.message}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void onRetry()}
          >
            Retry
          </Button>
        </div>
      ) : groups.length === 0 ? (
        <p
          role="status"
          className="rounded-md border border-dashed p-3 text-sm text-muted-foreground"
        >
          Turn on an instructor status to show instructors.
        </p>
      ) : (
        groups.map((group) => (
          <section
            key={group.value}
            aria-label={groupHeading(group.value, group.label)}
            data-testid={`instructor-group-${group.value}`}
          >
            <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
              <span
                aria-hidden
                className={`h-2.5 w-2.5 rounded-full ${group.dotClass}`}
              />
              {groupHeading(group.value, group.label)}
              <Badge
                variant="secondary"
                className="tabular-nums"
                data-testid={`instructor-group-count-${group.value}`}
              >
                {group.instructors.length}
              </Badge>
            </h3>
            {group.instructors.length === 0 ? (
              <p
                className="rounded-md border border-dashed p-3 text-xs text-muted-foreground"
                data-testid={`instructor-group-empty-${group.value}`}
              >
                No {instructorSearch.trim() ? "matching " : ""}
                {group.label.toLowerCase()} instructors.
              </p>
            ) : (
              <ul className="grid min-w-0 grid-cols-1 gap-2">
                {group.instructors.map((instructor) => {
                  const pending = pendingByInstructor.get(instructor.id) ?? 0;
                  return (
                    <li
                      key={instructor.id}
                      className="flex min-w-0 flex-col gap-2 rounded-md border p-2 text-sm"
                      data-testid="instructor-card"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-medium">
                            {instructor.name}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {!countsReady
                              ? "Affected learners not yet verified"
                              : pending > 0
                                ? `${pending} learner${pending === 1 ? "" : "s"} awaiting reallocation`
                                : "No learners awaiting reallocation"}
                          </p>
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-1">
                          <Badge
                            variant="outline"
                            data-testid="instructor-status"
                            className={`border-0 ${group.badgeClass}`}
                          >
                            {group.label}
                          </Badge>
                          {instructor.company && (
                            <Badge variant="secondary">Company backup</Badge>
                          )}
                        </div>
                      </div>
                      {(instructor.status !== "active" || pending > 0) && (
                        <div className="flex flex-wrap gap-2">
                          {instructor.status !== "active" && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() =>
                                onShowLearners(instructor.id, instructor.name)
                              }
                            >
                              Affected learners
                            </Button>
                          )}
                          {!accessDenied && (
                            <Button
                              type="button"
                              size="sm"
                              className="h-7 text-xs"
                              data-testid="instructor-bulk-reallocate"
                              onClick={() =>
                                onBulk({
                                  id: instructor.id,
                                  name: instructor.name,
                                })
                              }
                            >
                              Bulk Reallocate
                            </Button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ))
      )}
    </>
  );
}

export function TrainerReallocationSidebar(props: ReallocationDetailHostProps) {
  return <TrainerReallocationTab layout="sidebar" {...props} />;
}

export default function TrainerReallocationTab({
  layout = "page",
  ...detailHost
}: {
  layout?: "page" | "sidebar";
} & ReallocationDetailHostProps) {
  const { user } = useAuth();
  // Existing route authentication and the server's Operations authorization
  // remain authoritative; there are no feature-specific permissions.
  if (!user?.id)
    return (
      <p role="alert" className="p-4 text-sm text-destructive">
        Sign in required to view trainer reallocation.
      </p>
    );
  return (
    <TrainerReallocationContent
      key={user.id}
      userId={user.id}
      layout={layout}
      {...detailHost}
    />
  );
}

function TrainerReallocationContent({
  userId,
  layout,
  ...detailHost
}: {
  userId: string;
  layout: "page" | "sidebar";
} & ReallocationDetailHostProps) {
  const {
    data: roster = [],
    isLoading: rosterLoading,
    error: rosterError,
    refetch: refetchRoster,
  } = useInstructorRoster();
  const instructorIds = useMemo(() => roster.map((i) => i.id), [roster]);
  // One shared read/polling owner for the four counts and every learner list.
  // Never present a partial roster's total as a complete learner count.
  const coverage = useTrainerCoverage(instructorIds, true, userId);
  const [view, setView] = useState<TrainerLearnerView | "">("");
  const [instructorSearch, setInstructorSearch] = useState("");
  const [overviewOpen, setOverviewOpen] = useState(false);
  // Overview visibility only: never narrow discovery, learner queues or matching.
  const [visibleStatuses, setVisibleStatuses] = useState<
    Record<InstructorStatus, boolean>
  >({
    active: true,
    inactive: true,
    on_break: true,
    suspended: true,
    offboarded: true,
  });
  const [focus, setFocus] = useState<{ id: string; name: string } | null>(null);
  const [replacementId, setReplacementId] = useState<string | null>(null);
  const [bulkTrainer, setBulkTrainer] = useState<{
    id: string;
    name: string;
  } | null>(null);

  const countsReady =
    !rosterLoading &&
    !rosterError &&
    !coverage.isDiscoveryLoading &&
    !coverage.discoveryError;
  const counts = useMemo(
    () =>
      Object.fromEntries(
        TRAINER_LEARNER_VIEWS.map(({ value }) => [
          value,
          // Reallocated counts CLASS records; every other view counts learners.
          value === "reallocated"
            ? countReallocatedRecords(coverage.rows)
            : countCoverageLearners(coverage.rows, value),
        ]),
      ) as Record<TrainerLearnerView, number>,
    [coverage.rows],
  );
  const affectedInstructors = useMemo(
    () => affectedInstructorOptions(coverage.rows, roster),
    [coverage.rows, roster],
  );
  const pendingByInstructor = useMemo(
    () => pendingAffectedLearnerCounts(coverage.rows),
    [coverage.rows],
  );
  const allGroups = useMemo(() => {
    const grouped = groupInstructorsByStatus(roster);
    return GROUP_ORDER.map(
      (status) => grouped.find((group) => group.value === status)!,
    );
  }, [roster]);
  const groups = useMemo(
    () =>
      allGroups
        .filter((group) => visibleStatuses[group.value])
        .map((group) => ({
          ...group,
          instructors: group.instructors.filter((instructor) =>
            matchesTrainerQuery(instructor, instructorSearch),
          ),
        })),
    [allGroups, instructorSearch, visibleStatuses],
  );

  // Affected Learners and Reallocated are lists shown in the right-hand pane
  // (no dropdown in the sidebar). Pending / No Replacement keep their list in
  // the sidebar because they open a per-learner detail there.
  const showsInSidePane = (value: string) =>
    (value === "affected" || value === "reallocated") &&
    !!detailHost.detailTarget;
  // Selecting a Reschedule Request returns the right pane to that request, so a
  // list pane (which lives there) closes with it.
  const detailResetKey = detailHost.detailResetKey;
  useEffect(() => {
    setView((current) =>
      current === "reallocated" || current === "affected" ? "" : current,
    );
  }, [detailResetKey]);
  const changeView = useCallback((next: string) => {
    setView(next as TrainerLearnerView | "");
    // Entering Affected Learners starts with the complete cohort, just like
    // Active Learners. Support can then narrow it with the instructor filter.
    if (next === "affected") setFocus(null);
    setReplacementId(null);
  }, []);
  const showInstructorLearners = (id: string, name: string) => {
    setFocus({ id, name });
    setView("affected");
    setReplacementId(null);
  };
  const clearFocus = () => {
    setFocus(null);
    setReplacementId(null);
  };

  // Same statuses and order as the Instructor Zone Map list: Active, On Break,
  // Inactive. (Suspended/Offboarded are not listed there either.)
  const SIDEBAR_STATUSES: InstructorStatus[] = [
    "active",
    "on_break",
    "inactive",
  ];
  const sidebarAllGroups = allGroups
    .filter((group) => SIDEBAR_STATUSES.includes(group.value))
    .sort(
      (a, b) =>
        SIDEBAR_STATUSES.indexOf(a.value) - SIDEBAR_STATUSES.indexOf(b.value),
    );
  const sidebarGroups = groups
    .filter((group) => SIDEBAR_STATUSES.includes(group.value))
    .sort(
      (a, b) =>
        SIDEBAR_STATUSES.indexOf(a.value) - SIDEBAR_STATUSES.indexOf(b.value),
    );
  const sidebarTotal = sidebarAllGroups.reduce(
    (sum, group) => sum + group.instructors.length,
    0,
  );

  // The Affected instructor filter and the focus note. They stay with the list:
  // in the sidebar for Pending / No Replacement, in the right pane otherwise.
  const toolbar =
    view === "affected" || focus ? (
      <>
        {view === "affected" && (
          <div className="space-y-2">
            <span
              id="sidebar-affected-instructor-label"
              className="text-xs font-medium"
            >
              Filter by Instructor:
            </span>
            <Select
              value={focus?.id ?? "all"}
              onValueChange={(id) => {
                const instructor = affectedInstructors.find(
                  (item) => item.id === id,
                );
                setFocus(
                  instructor
                    ? { id: instructor.id, name: instructor.name }
                    : null,
                );
                setReplacementId(null);
              }}
              disabled={rosterLoading || !!rosterError || coverage.accessDenied}
            >
              <SelectTrigger
                aria-labelledby="sidebar-affected-instructor-label"
                className="w-full min-w-0 sm:max-w-sm"
              >
                <SelectValue placeholder="All Instructors">
                  {focus?.name ?? "All Instructors"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Instructors</SelectItem>
                {affectedInstructors.map((instructor) => (
                  <SelectItem key={instructor.id} value={instructor.id}>
                    {instructor.name} ({instructor.learnerCount})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {focus && (
          <div className="space-y-2 text-xs" data-testid="reallocation-focus">
            <p>
              Showing learners affected by <strong>{focus.name}</strong>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={clearFocus}
              >
                Show all instructors
              </Button>
            </div>
          </div>
        )}
      </>
    ) : null;

  if (layout === "sidebar") {
    return (
      <>
        <Card data-testid="trainer-reallocation-box">
          <CardContent className="p-3">
            <section
              className="min-w-0 space-y-3"
              data-testid="trainer-reallocation-sidebar"
              aria-label="Trainer Reallocation"
            >
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                  Trainer Reallocation
                  <Badge variant="secondary">
                    {countsReady ? counts.affected : "—"}
                  </Badge>
                </h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  Learners impacted by instructor availability changes
                </p>
              </div>
              <div
                className="space-y-2"
                data-testid="global-learner-actions"
                role="group"
                aria-label="Trainer reallocation learner views"
              >
                {TRAINER_LEARNER_VIEWS.map(({ value, label }) => (
                  <Button
                    key={value}
                    type="button"
                    variant="outline"
                    className="h-auto min-h-10 w-full justify-between gap-2 px-3 py-2 text-left text-xs"
                    data-testid={`global-${value}`}
                    aria-expanded={view === value}
                    aria-controls={
                      showsInSidePane(value)
                        ? undefined
                        : "trainer-reallocation-sidebar-content"
                    }
                    onClick={() => changeView(view === value ? "" : value)}
                  >
                    <span className="min-w-0 flex-1">{label}</span>{" "}
                    <span className="shrink-0 tabular-nums">
                      (
                      {countsReady &&
                      (!(value === "pending" || value === "no_replacement") ||
                        (!coverage.isLoading &&
                          !coverage.error &&
                          !coverage.hasUnverifiedClasses))
                        ? counts[value]
                        : "—"}
                      )
                    </span>
                    {/* Affected / Reallocated open on the right: no dropdown. */}
                    {!showsInSidePane(value) && (
                      <ChevronDown
                        aria-hidden="true"
                        className={`h-3 w-3 shrink-0 transition-transform ${view === value ? "rotate-180" : ""}`}
                      />
                    )}
                  </Button>
                ))}
              </div>
              {/* One shared content area AFTER all four controls, never interleaved. */}
              {view && (
                <div
                  id={
                    showsInSidePane(view)
                      ? undefined
                      : "trainer-reallocation-sidebar-content"
                  }
                  className="min-w-0 space-y-3"
                  data-testid={
                    showsInSidePane(view)
                      ? "side-pane-owner"
                      : "reallocation-sidebar-content"
                  }
                >
                  {!showsInSidePane(view) && toolbar}
                  <TrainerReallocationPanel
                    key={`${userId}:${focus?.id ?? "global"}:${view}`}
                    layout="sidebar"
                    {...detailHost}
                    instructorId={focus?.id}
                    instructorIds={focus ? undefined : instructorIds}
                    instructorRoster={roster}
                    rosterLoading={!focus && rosterLoading}
                    rosterError={focus ? undefined : rosterError}
                    onRetryRoster={() => void refetchRoster()}
                    view={view}
                    replacementId={replacementId}
                    onVisualization={ignoreVisualization}
                    onSelectReplacement={setReplacementId}
                    onClose={() => changeView("")}
                    toolbar={showsInSidePane(view) ? toolbar : undefined}
                  />
                </div>
              )}
              {bulkTrainer && (
                <BulkReallocationWorkspace
                  trainerId={bulkTrainer.id}
                  trainerName={bulkTrainer.name}
                  onClose={() => setBulkTrainer(null)}
                />
              )}
            </section>
          </CardContent>
        </Card>
        {/* Its own box under Trainer Reallocation. The full list opens in a wide dialog. */}
        <Card data-testid="sidebar-instructor-overview">
          <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0 p-3">
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2 text-sm">
                Instructor Overview
                {!rosterLoading && !rosterError && (
                  <Badge
                    variant="secondary"
                    className="tabular-nums"
                    data-testid="sidebar-instructor-total"
                  >
                    {sidebarTotal}
                  </Badge>
                )}
              </CardTitle>
              <p className="mt-1 text-xs text-muted-foreground">
                Active, On Break and Inactive instructors.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-8 w-8 shrink-0"
              aria-label="Open Instructor Overview"
              title="Open Instructor Overview"
              data-testid="open-instructor-overview"
              onClick={() => setOverviewOpen(true)}
            >
              <Maximize2 aria-hidden="true" className="h-4 w-4" />
            </Button>
          </CardHeader>
          <CardContent className="max-h-[32rem] space-y-4 overflow-y-auto p-3 pt-0">
            <InstructorOverviewBody
              allGroups={sidebarAllGroups}
              groups={sidebarGroups}
              instructorSearch={instructorSearch}
              onSearch={setInstructorSearch}
              visibleStatuses={visibleStatuses}
              onToggleStatus={(status, on) =>
                setVisibleStatuses((current) => ({ ...current, [status]: on }))
              }
              rosterLoading={rosterLoading}
              rosterError={rosterError}
              onRetry={() => void refetchRoster()}
              countsReady={countsReady}
              pendingByInstructor={pendingByInstructor}
              accessDenied={coverage.accessDenied}
              onShowLearners={showInstructorLearners}
              onBulk={(instructor) => setBulkTrainer(instructor)}
            />
          </CardContent>
        </Card>
        <InstructorOverviewDialog
          open={overviewOpen}
          onOpenChange={setOverviewOpen}
          roster={roster}
          loading={rosterLoading}
          error={rosterError}
          onRetry={() => void refetchRoster()}
        />
      </>
    );
  }

  return (
    <div className="space-y-4 p-4" data-testid="trainer-reallocation-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Trainer Reallocation</h2>
        <NotificationHistoryDialog />
      </div>
      <Tabs
        value={view}
        onValueChange={changeView}
        orientation="vertical"
        className="grid grid-cols-1 items-start gap-4 md:grid-cols-[20rem_minmax(0,1fr)] md:grid-rows-[auto_1fr] xl:grid-cols-[26rem_minmax(0,1fr)]"
      >
        <TabsList
          className="h-auto w-full flex-col gap-1 rounded-lg border bg-muted/60 p-2 md:col-start-1 md:row-start-1"
          data-testid="global-learner-actions"
        >
          {TRAINER_LEARNER_VIEWS.map(({ value, label }) => (
            <TabsTrigger
              key={value}
              value={value}
              className="h-auto min-h-10 w-full justify-between gap-3 px-3 py-2.5 text-left"
              data-testid={`global-${value}`}
            >
              {label}{" "}
              <span className="ml-1 tabular-nums">
                (
                {countsReady &&
                (!(value === "pending" || value === "no_replacement") ||
                  (!coverage.isLoading &&
                    !coverage.error &&
                    !coverage.hasUnverifiedClasses))
                  ? counts[value]
                  : "—"}
                )
              </span>
            </TabsTrigger>
          ))}
        </TabsList>
        <div className="min-w-0 space-y-3 md:col-start-2 md:row-span-2 md:row-start-1">
          {!view && (
            <div
              role="status"
              data-testid="reallocation-empty-state"
              className="flex h-[calc(100dvh-6rem)] min-h-[32rem] flex-col items-center justify-center gap-3 rounded-md border border-dashed bg-background/80 p-6 text-center text-muted-foreground"
            >
              <Users aria-hidden="true" className="h-10 w-10 opacity-40" />
              <p className="text-base font-medium text-foreground">
                Select a learner view
              </p>
              <p className="max-w-sm text-sm">
                Select a tab from the left to view and manage learners.
              </p>
            </div>
          )}
          {view === "affected" && (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-background p-3 shadow-sm">
              <span
                id="affected-instructor-label"
                className="flex items-center gap-2 text-sm font-medium"
              >
                <Users className="h-4 w-4 text-primary" />
                Filter by Instructor:
              </span>
              <Select
                value={focus?.id ?? "all"}
                onValueChange={(id) => {
                  const instructor = affectedInstructors.find(
                    (item) => item.id === id,
                  );
                  setFocus(
                    instructor
                      ? { id: instructor.id, name: instructor.name }
                      : null,
                  );
                  setReplacementId(null);
                }}
                disabled={
                  rosterLoading || !!rosterError || coverage.accessDenied
                }
              >
                <SelectTrigger
                  aria-labelledby="affected-instructor-label"
                  className="w-full sm:w-[280px]"
                >
                  <SelectValue placeholder="All Instructors">
                    {focus?.name ?? "All Instructors"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Instructors</SelectItem>
                  {affectedInstructors.map((instructor) => (
                    <SelectItem key={instructor.id} value={instructor.id}>
                      {instructor.name} ({instructor.learnerCount})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {focus && (
            <div
              className="mt-3 flex flex-wrap items-center gap-2 text-sm"
              data-testid="reallocation-focus"
            >
              <span className="text-muted-foreground">
                Showing learners affected by
              </span>
              <Badge variant="secondary">{focus.name}</Badge>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7"
                onClick={clearFocus}
              >
                <X className="mr-1 h-3 w-3" /> Show all instructors
              </Button>
            </div>
          )}
          {TRAINER_LEARNER_VIEWS.map(({ value }) => (
            <TabsContent key={value} value={value} className="mt-0">
              <TrainerReallocationPanel
                key={`${userId}:${focus?.id ?? "global"}:${value}`}
                layout="page"
                instructorId={focus?.id}
                instructorIds={focus ? undefined : instructorIds}
                instructorRoster={roster}
                rosterLoading={!focus && rosterLoading}
                rosterError={focus ? undefined : rosterError}
                onRetryRoster={() => void refetchRoster()}
                view={value}
                replacementId={replacementId}
                onVisualization={ignoreVisualization}
                onSelectReplacement={setReplacementId}
              />
            </TabsContent>
          ))}
        </div>

        <Card
          className="min-w-0 md:col-start-1 md:row-start-2"
          data-testid="instructor-overview"
        >
          <CardHeader className="p-3">
            <CardTitle className="flex items-center gap-2 text-sm">
              Instructor Overview
              {!rosterLoading && !rosterError && (
                <Badge variant="secondary" className="tabular-nums">
                  {roster.length}
                </Badge>
              )}
            </CardTitle>
            <p className="text-xs text-muted-foreground">
              Instructors grouped by their current status. Learners shown are
              those the coverage dashboard has already identified.
            </p>
          </CardHeader>
          <CardContent className="max-h-96 space-y-4 overflow-y-auto p-3 pt-0">
            <InstructorOverviewBody
              allGroups={allGroups}
              groups={groups}
              instructorSearch={instructorSearch}
              onSearch={setInstructorSearch}
              visibleStatuses={visibleStatuses}
              onToggleStatus={(status, on) =>
                setVisibleStatuses((current) => ({ ...current, [status]: on }))
              }
              rosterLoading={rosterLoading}
              rosterError={rosterError}
              onRetry={() => void refetchRoster()}
              countsReady={countsReady}
              pendingByInstructor={pendingByInstructor}
              accessDenied={coverage.accessDenied}
              onShowLearners={showInstructorLearners}
              onBulk={(instructor) => setBulkTrainer(instructor)}
            />
          </CardContent>
        </Card>
      </Tabs>

      {bulkTrainer && (
        <BulkReallocationWorkspace
          trainerId={bulkTrainer.id}
          trainerName={bulkTrainer.name}
          onClose={() => setBulkTrainer(null)}
        />
      )}
    </div>
  );
}
