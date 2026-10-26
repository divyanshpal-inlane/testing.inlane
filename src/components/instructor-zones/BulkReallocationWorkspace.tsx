import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAuth } from "@/context/auth-context";
import type { BulkDraft } from "@/lib/trainer-reallocation/bulk";

import EscalationResolution from "./EscalationResolution";
import ReplacementSlots, { orderSlots, slotLabel } from "./ReplacementSlots";
import TrainerCoveragePermissionGate, {
  useTrainerCoveragePermissions,
} from "./TrainerCoveragePermissionGate";
import { caseStatusLabel } from "./TrainerReallocationPanel";
import { useBulkReallocation } from "./useBulkReallocation";

type BulkController = ReturnType<typeof useBulkReallocation>;
function BulkRow({ row, bulk }: { row: BulkDraft; bulk: BulkController }) {
  const access = useTrainerCoveragePermissions();
  const [slotsOpen, setSlotsOpen] = useState(false);
  const [escalationOpen, setEscalationOpen] = useState(false);
  const search = bulk.searchFor(row.source.key);
  const candidate = search.data?.candidates.find(
    (c) => c.id === row.choice?.instructorId,
  );
  const problem = bulk.validate(row);
  const saved = row.outcome === "succeeded";
  const context = bulk.coverage.contexts.find(
    (c) => c.instructor.id_instructor === row.source.sourceId,
  );
  const learnerProgress = context?.learners.find(
    (l) => l.learner.id === row.source.learnerId,
  )?.coverageStatus;
  return (
    <article
      data-testid="bulk-row"
      data-schedule-id={row.source.schedule.id}
      className="space-y-3 rounded-md border p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-semibold">{row.source.learnerName}</h3>
          <p className="text-xs">Class: {slotLabel(row.source.schedule)}</p>
        </div>
        <span
          className="rounded bg-muted px-2 py-1 text-xs font-semibold"
          data-testid="bulk-result"
        >
          {saved
            ? row.savedStatus === "awaiting_acceptance"
              ? "Saved · awaiting existing instructor confirmation"
              : "Assignment completed"
            : row.outcome === "submitting"
              ? "Committing…"
              : row.outcome === "failed"
                ? "Failed · needs attention"
                : row.selected && row.reviewed
                  ? "Reviewed · selected"
                  : "Needs review"}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        Affected trainer: {row.source.trainerName} · Class status:{" "}
        {caseStatusLabel(row.source.schedule.status ?? "unknown")} ·
        Reallocation: {row.source.reallocationStatus}
      </p>
      <p className="text-xs" data-testid="bulk-learner-progress">
        Canonical learner progress:{" "}
        {learnerProgress === "reallocated"
          ? "Reallocated"
          : learnerProgress === "pending"
            ? "Pending"
            : "Refresh to verify"}
        . Saving one class does not complete the other classes for this learner.
      </p>
      {row.notice && (
        <p role="status" className="text-xs">
          {row.notice}
        </p>
      )}
      {row.error && (
        <p role="alert" className="text-sm text-destructive">
          {row.error}
        </p>
      )}
      {!saved && (
        <fieldset disabled={bulk.running} className="min-w-0 space-y-3">
          {row.source.awaitingAcceptance ? (
            <p role="status">
              Existing instructor confirmation is pending. Do not assign this
              class again.
            </p>
          ) : row.source.escalation ? (
            <div className="space-y-2 rounded border border-amber-300 p-2">
              <p className="font-medium">
                No Replacement Found · existing escalation
              </p>
              <p className="text-xs">
                Ordinary bulk selection does not relax eligibility. Use the
                existing supported resolution workflow for this case.
              </p>
              {access.canEscalate ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setEscalationOpen((v) => !v)}
                  >
                    Existing escalation actions
                  </Button>
                  {escalationOpen && (
                    <EscalationResolution
                      schedule={row.source.schedule}
                      caseId={row.source.escalation.id}
                      onResolved={(status) =>
                        bulk.escalationSaved(row.source.key, status)
                      }
                    />
                  )}
                </>
              ) : (
                <p className="text-xs">
                  Trainer Coverage Escalations permission is required for those
                  actions.
                </p>
              )}
            </div>
          ) : (
            <>
              {search.fetching && (
                <p role="status">
                  {search.data
                    ? "Updating eligibility… Selections are retained."
                    : "Finding replacement…"}
                </p>
              )}
              {search.error && (
                <p role="alert">
                  Replacement search failed: {search.error.message}
                </p>
              )}
              {!search.fetching &&
                !search.error &&
                search.data?.marketSearchComplete === false && (
                  <p role="alert">
                    Replacement eligibility could not be fully checked. Refresh
                    or use existing coverage review.
                  </p>
                )}
              {!search.fetching &&
                !search.error &&
                search.data?.marketSearchComplete === true &&
                search.data.candidates.length === 0 && (
                  <p role="status" className="font-semibold">
                    No Replacement Found — no ordinary assignment will be
                    submitted.
                  </p>
                )}
              {row.suggestion && (
                <p className="text-xs" data-testid="bulk-suggestion">
                  {search.fetching ||
                  search.error ||
                  row.needsRefresh ||
                  search.data?.marketSearchComplete === false ||
                  !search.data?.candidates.some(
                    (c) => c.id === row.suggestion?.instructorId,
                  )
                    ? "Earlier suggestion — revalidation required: "
                    : "Suggested replacement: "}
                  {row.suggestion.instructorName} ·{" "}
                  {slotLabel(row.suggestion.slot)}. Suggestions use the existing
                  ranked search; they are not reservations.
                </p>
              )}
              <label className="grid gap-1 text-xs">
                Replacement trainer for {row.source.learnerName} ·{" "}
                {row.source.schedule.date}
                <select
                  aria-label={`Replacement trainer for class ${row.source.schedule.id}`}
                  className="h-9 max-w-full rounded border bg-background px-2"
                  value={row.choice?.instructorId ?? ""}
                  disabled={
                    search.fetching ||
                    !!search.error ||
                    !row.active ||
                    row.needsRefresh
                  }
                  onChange={(e) => {
                    const next = search.data?.candidates.find(
                      (c) => c.id === e.target.value,
                    );
                    const slot = next && orderSlots(next.slots)[0];
                    if (next && slot)
                      bulk.choose(row.source.key, {
                        instructorId: next.id,
                        instructorName: next.name,
                        slot,
                      });
                  }}
                >
                  <option value="" disabled>
                    Select an eligible replacement
                  </option>
                  {row.choice && !candidate && (
                    <option value={row.choice.instructorId}>
                      {row.choice.instructorName} (earlier choice — revalidate)
                    </option>
                  )}
                  {search.data?.candidates.map((c, index) => (
                    <option key={c.id} value={c.id}>
                      {index + 1}. {c.name} ·{" "}
                      {c.distanceKm == null
                        ? "Distance not recorded"
                        : `${c.distanceKm.toFixed(1)} km`}{" "}
                      · Workload {c.workload ?? "not recorded"}
                    </option>
                  ))}
                </select>
              </label>
              {row.choice && (
                <div className="space-y-2 text-xs">
                  <p data-testid="bulk-choice">
                    Selected: {row.choice.instructorName} ·{" "}
                    {slotLabel(row.choice.slot)}{" "}
                    {row.overridden
                      ? "· Alternative eligible choice"
                      : "· Suggested choice"}
                  </p>
                  {candidate && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={search.fetching || row.needsRefresh}
                      onClick={() => setSlotsOpen((v) => !v)}
                    >
                      Choose another eligible slot
                    </Button>
                  )}
                  {slotsOpen && candidate && (
                    <ReplacementSlots
                      candidate={candidate}
                      selectedSlot={row.choice.slot}
                      disabled={search.fetching || row.needsRefresh}
                      onClose={() => setSlotsOpen(false)}
                      onSelectSlot={(slot) =>
                        bulk.choose(row.source.key, {
                          instructorId: candidate.id,
                          instructorName: candidate.name,
                          slot,
                        })
                      }
                    />
                  )}
                </div>
              )}
              <label className="grid gap-1 text-xs">
                Reassignment reason (required)
                <textarea
                  aria-label={`Reason for class ${row.source.schedule.id}`}
                  className="min-h-16 rounded border bg-background p-2"
                  value={row.reason}
                  maxLength={480}
                  onChange={(e) =>
                    bulk.edit(row.source.key, {
                      reason: e.target.value,
                      reviewed: false,
                      selected: false,
                    })
                  }
                />
              </label>
              {problem && (
                <p
                  className="text-xs text-amber-800"
                  data-testid="bulk-validation"
                >
                  {problem}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!!problem}
                  onClick={() => bulk.accept(row.source.key)}
                >
                  {row.overridden
                    ? "Confirm chosen replacement"
                    : "Accept suggestion"}
                </Button>
                <label className="flex items-center gap-1 text-xs">
                  <input
                    type="checkbox"
                    aria-label={`Include class ${row.source.schedule.id}`}
                    checked={row.selected}
                    disabled={!row.selected && !!problem}
                    onChange={(e) =>
                      e.target.checked
                        ? bulk.accept(row.source.key)
                        : bulk.edit(row.source.key, { selected: false })
                    }
                  />
                  Include in review
                </label>
              </div>
            </>
          )}
          {(row.outcome === "failed" || search.error || !row.active) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={bulk.refreshing}
              onClick={() => void bulk.refresh(row.source.key)}
            >
              Refresh / review this row
            </Button>
          )}
        </fieldset>
      )}
      {saved && row.choice && (
        <p className="text-xs">
          Saved choice: {row.choice.instructorName} ·{" "}
          {slotLabel(row.choice.slot)} · {row.reason}
        </p>
      )}
    </article>
  );
}
export default function BulkReallocationWorkspace(props: {
  trainerId: string;
  trainerName: string;
  onClose: () => void;
}) {
  const { user } = useAuth();
  if (!user?.id)
    return <p role="alert">Sign in required to use bulk reallocation.</p>;
  return (
    <TrainerCoveragePermissionGate permission="trainer_coverage_view">
      <TrainerCoveragePermissionGate permission="trainer_coverage_reassign">
        <BulkContent key={`${user?.id}:${props.trainerId}`} {...props} />
      </TrainerCoveragePermissionGate>
    </TrainerCoveragePermissionGate>
  );
}
function BulkContent({
  trainerId,
  trainerName,
  onClose,
}: {
  trainerId: string;
  trainerName: string;
  onClose: () => void;
}) {
  const bulk = useBulkReallocation(trainerId);
  const [review, setReview] = useState(false);
  const [reason, setReason] = useState("");
  const [search, setSearch] = useState("");
  const dirty = bulk.drafts.some(
    (d) =>
      d.outcome !== "succeeded" &&
      (!!d.reason || d.reviewed || d.overridden || d.outcome === "failed"),
  );
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (bulk.running || dirty) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [bulk.running, dirty]);
  const selected = bulk.drafts.filter(
    (d) => d.selected && d.reviewed && d.outcome !== "succeeded",
  );
  const valid = selected.filter((d) => !bulk.validate(d));
  const noReplacement = bulk.drafts.filter((d) => {
    const search = bulk.searchFor(d.source.key);
    return (
      d.outcome !== "succeeded" &&
      (d.source.escalation ||
        (!search.fetching &&
          !search.error &&
          search.data?.marketSearchComplete === true &&
          search.data.candidates.length === 0))
    );
  }).length;
  const close = () => {
    if (bulk.running) return;
    if (
      !dirty ||
      window.confirm(
        "Discard unsubmitted bulk selections? Saved assignments will remain saved.",
      )
    )
      onClose();
  };
  if (bulk.accessDenied)
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent className="flex h-[90dvh] max-h-[90dvh] max-w-7xl flex-col overflow-hidden">
          <DialogHeader>
            <DialogTitle>Bulk Reallocate</DialogTitle>
            <DialogDescription>
              Access must be revalidated before showing affected classes.
            </DialogDescription>
          </DialogHeader>
          <p role="alert">
            Trainer Coverage access was denied. Sign in or check your
            permissions, then retry. Retained class rows are hidden.
          </p>
          <Button
            type="button"
            disabled={bulk.running || bulk.refreshing}
            onClick={() => void bulk.refresh()}
          >
            Retry access
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={bulk.running}
            onClick={close}
          >
            Close bulk workspace
          </Button>
        </DialogContent>
      </Dialog>
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className="flex h-[90dvh] max-h-[90dvh] w-[calc(100vw-2rem)] max-w-7xl flex-col overflow-hidden"
        onEscapeKeyDown={(e) => {
          if (bulk.running) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (bulk.running) e.preventDefault();
        }}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>Bulk Reallocate — {trainerName}</DialogTitle>
          <DialogDescription>
            One trainer · all affected class rows · existing ranked matching and
            authoritative assignment checks. Review every selected trainer,
            exact slot and reason before commit. All times IST.
          </DialogDescription>
        </DialogHeader>
        <div className="shrink-0 space-y-2 border-b pb-3 text-sm">
          <p role="status" data-testid="bulk-summary">
            {bulk.summary.learners} learners · {bulk.summary.total} class rows ·{" "}
            {bulk.summary.completed} completed · {bulk.summary.failed} need
            attention · {bulk.summary.pending} pending · {noReplacement} no
            replacement
          </p>
          <p className="text-xs">
            {selected.length} reviewed/selected · {valid.length} currently valid
            ·{" "}
            {
              bulk.drafts.filter(
                (d) => d.outcome !== "succeeded" && !d.reviewed,
              ).length
            }{" "}
            still need review. Learner completion is verified by existing
            Trainer Coverage progress, not this counter.
          </p>
          {bulk.coverage.discoveryError && (
            <p role="alert">
              Affected-class discovery failed:{" "}
              {bulk.coverage.discoveryError.message}. Existing drafts are
              retained; commit is disabled until revalidated.
            </p>
          )}
          {bulk.coverage.isDiscoveryLoading && (
            <p role="status">
              Loading affected classes… Existing drafts remain visible.
            </p>
          )}
          {bulk.message && <p role="status">{bulk.message}</p>}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={bulk.running || bulk.refreshing}
              onClick={() => void bulk.refresh()}
            >
              Refresh classes and failed rows
            </Button>
            <Button
              type="button"
              size="sm"
              variant={review ? "outline" : "default"}
              disabled={bulk.running || selected.length === 0}
              onClick={() => setReview(true)}
            >
              Review selected assignments ({selected.length})
            </Button>
            {review && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={bulk.running}
                onClick={() => setReview(false)}
              >
                Back to all rows
              </Button>
            )}
          </div>
        </div>
        <div
          aria-label="Bulk reallocation rows"
          aria-busy={bulk.running || bulk.refreshing}
          className="min-h-0 flex-1 space-y-3 overflow-y-scroll overscroll-contain pr-2"
          style={{ scrollbarGutter: "stable" }}
        >
          {!review && (
            <div className="space-y-2 rounded border p-3">
              <label className="grid gap-1 text-xs">
                Reason to copy to unfinished ordinary rows
                <textarea
                  aria-label="Shared reassignment reason"
                  className="rounded border p-2"
                  maxLength={480}
                  value={reason}
                  disabled={bulk.running}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={bulk.running || !reason.trim()}
                  onClick={() => bulk.applyReason(reason)}
                >
                  Apply reason to unfinished rows
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={bulk.running || !bulk.ready || bulk.refreshing}
                  onClick={bulk.acceptAll}
                >
                  Confirm all valid row choices
                </Button>
              </div>
              <label className="grid gap-1 text-xs">
                Find learner
                <input
                  aria-label="Find bulk learner"
                  className="h-8 rounded border px-2"
                  value={search}
                  disabled={bulk.running}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </label>
            </div>
          )}
          {review && (
            <div
              className="space-y-2 rounded border p-3"
              data-testid="bulk-review"
            >
              <h3 className="font-semibold">Review before commit</h3>
              <p className="text-xs">
                Only valid, explicitly reviewed rows will be sent. Each class
                commits independently. No trainer/slot substitutions or
                automatic retry; an earlier success cannot be undone by a later
                failure.
              </p>
              {selected.length > valid.length && (
                <p role="alert">
                  {selected.length - valid.length} selected rows are not valid
                  and will remain unsubmitted.
                </p>
              )}
              {bulk.drafts
                .filter((d) => d.selected || d.outcome !== "idle")
                .map((d) => (
                  <div
                    key={d.source.key}
                    className="rounded border p-2 text-xs"
                    data-testid="bulk-reviewed-row"
                  >
                    <p className="font-semibold">
                      {d.source.learnerName} · {slotLabel(d.source.schedule)}
                    </p>
                    <p>
                      {d.source.trainerName} →{" "}
                      {d.choice?.instructorName ?? "No trainer selected"} ·{" "}
                      {d.choice ? slotLabel(d.choice.slot) : "No slot"} ·{" "}
                      {d.overridden
                        ? "Alternative eligible choice"
                        : "Suggested choice"}
                    </p>
                    <p>Reason: {d.reason}</p>
                    <p>
                      {d.outcome === "succeeded"
                        ? "Assignment completed (will not be retried)"
                        : d.outcome === "submitting"
                          ? "Committing…"
                          : (d.error ??
                            bulk.validate(d) ??
                            "Reviewed — ready for fresh server validation")}
                    </p>
                  </div>
                ))}
            </div>
          )}
          {bulk.ready && bulk.drafts.length === 0 && (
            <p role="status">
              No currently affected reallocatable classes for this trainer.
            </p>
          )}
          {(!review
            ? bulk.drafts.filter((d) =>
                d.source.learnerName
                  .toLowerCase()
                  .includes(search.trim().toLowerCase()),
              )
            : bulk.drafts.filter((d) => d.outcome !== "idle")
          ).map((row) => (
            <BulkRow key={row.source.key} row={row} bulk={bulk} />
          ))}
        </div>
        <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t pt-3">
          {bulk.running ? (
            <Button type="button" variant="outline" onClick={bulk.stop}>
              Stop after current class
            </Button>
          ) : (
            <Button type="button" variant="outline" onClick={close}>
              Close bulk workspace
            </Button>
          )}
          {review && (
            <Button
              type="button"
              disabled={
                bulk.running ||
                !bulk.ready ||
                bulk.refreshing ||
                valid.length === 0
              }
              onClick={() => void bulk.commit()}
            >
              Commit {valid.length} valid reviewed assignments
            </Button>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  );
}
