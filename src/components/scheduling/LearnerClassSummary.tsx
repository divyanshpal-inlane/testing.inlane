import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import {
  INSTRUCTOR_STATUSES,
  type InstructorStatus,
} from "@/constants/instructorStatus";

export interface SummaryClassRow {
  id: number;
  /** Date and time, already formatted for display (IST). */
  when: string;
  statusLabel: string;
  tone: "pending" | "none" | "awaiting" | "unverified";
}

const TONE: Record<SummaryClassRow["tone"], string> = {
  pending: "border-amber-200 bg-amber-50 text-amber-800",
  none: "border-red-200 bg-red-50 text-red-700",
  awaiting: "border-blue-200 bg-blue-50 text-blue-700",
  unverified: "border-gray-200 bg-gray-50 text-gray-700",
};

function Tile({
  label,
  children,
  className = "",
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`rounded-lg border bg-muted/30 p-3 ${className}`}>
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="mt-1 break-words text-sm font-medium text-foreground">
        {children}
      </dd>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2">
      <h3 className="text-sm font-semibold text-primary">{title}</h3>
      {children}
    </section>
  );
}

// Structured, read-only summary. All values are supplied by the panel from
// data it already holds; nothing here fetches, changes or decides anything.
export default function LearnerClassSummary({
  address,
  area,
  remainingHours,
  trainerName,
  trainerStatus,
  vehicle,
  transmission,
  languages,
  twoHour,
  permanentlyUnavailable,
  classes,
  scopeNote,
  detection,
}: {
  address: string | null;
  area: string | null;
  remainingHours: number;
  trainerName: string;
  trainerStatus: string | null;
  vehicle: string | null;
  transmission: string | null;
  languages: readonly string[];
  twoHour: boolean | null;
  permanentlyUnavailable: boolean;
  classes: readonly SummaryClassRow[];
  scopeNote: string | null;
  detection: { reschedule_count: number; trainer_missed_count: number } | null;
}) {
  const meta = INSTRUCTOR_STATUSES.find(
    (item) => item.value === (trainerStatus as InstructorStatus),
  );
  return (
    <div className="space-y-5" data-testid="learner-class-summary">
      <Section title="Learner">
        <dl className="grid gap-3 sm:grid-cols-2">
          <Tile label="Pickup address" className="sm:col-span-2">
            <span data-testid="learner-pickup-address">
              {address || area || "Not recorded"}
            </span>
          </Tile>
          <Tile label="Area">{area || "Not recorded"}</Tile>
          <Tile label="Classes remaining">
            <span data-testid="learner-classes-remaining">
              {remainingHours} lesson hours
            </span>
          </Tile>
          {transmission && <Tile label="Transmission">{transmission}</Tile>}
          {languages.length > 0 && (
            <Tile label="Languages">{languages.join(", ")}</Tile>
          )}
          {twoHour !== null && (
            <Tile label="Two-hour classes">{twoHour ? "Yes" : "No"}</Tile>
          )}
        </dl>
      </Section>

      <Section title="Current trainer">
        <dl className="grid gap-3 sm:grid-cols-3">
          <Tile label="Trainer name">
            <span data-testid="trainer-current-name">{trainerName}</span>
          </Tile>
          <Tile label="Status">
            {trainerStatus ? (
              <Badge
                variant="outline"
                data-testid="trainer-current-status"
                className={`border-0 ${meta?.badgeClass ?? ""}`}
              >
                {meta?.label ?? trainerStatus}
              </Badge>
            ) : (
              <span className="text-muted-foreground">Not recorded</span>
            )}
          </Tile>
          <Tile label="Vehicle">{vehicle || "Not recorded"}</Tile>
        </dl>
        {permanentlyUnavailable && (
          <p className="text-xs text-muted-foreground">
            Current trainer is permanently unavailable.
          </p>
        )}
      </Section>

      {classes.length > 0 && (
        <Section title="Affected classes">
          <div
            data-testid="coverage-class-breakdown"
            className="space-y-2 rounded-lg border p-3"
          >
            <p className="text-xs text-muted-foreground">
              Total affected classes with this trainer:{" "}
              <span className="font-semibold text-foreground">
                {classes.length}
              </span>
            </p>
            {scopeNote && (
              <p className="text-xs text-muted-foreground">{scopeNote}</p>
            )}
            <ul className="divide-y">
              {classes.map((row) => (
                <li
                  key={row.id}
                  data-schedule-id={row.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
                >
                  <span className="font-medium">{row.when}</span>
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${TONE[row.tone]}`}
                  >
                    {row.statusLabel}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </Section>
      )}

      {detection && (
        <p
          className="text-xs text-muted-foreground"
          data-testid="coverage-detection"
        >
          Phase 0 history: {detection.reschedule_count} reschedule(s) ·{" "}
          {detection.trainer_missed_count} trainer-caused missed class(es)
        </p>
      )}
    </div>
  );
}
