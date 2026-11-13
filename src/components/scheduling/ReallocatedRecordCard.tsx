import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

import { slotLabel } from "@/components/instructor-zones/ReplacementSlots";
import { LearnerAvatar } from "@/components/scheduling/LearnerCustomerDetails";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  normalizeNotificationStates,
  notificationButtonState,
  type NotificationStates,
  OVERALL_NOTIFICATION_LABEL,
  type OverallNotificationStatus,
  overallNotificationStatus,
} from "@/lib/trainer-reallocation/notification-state";
import type { ReallocatedRecord } from "@/lib/trainer-reallocation/queue";

const PARTY: Record<string, string> = {
  instructor: "Instructor",
  learner: "Learner",
  operations: "Operations",
  system: "System",
  unknown: "Unknown",
};
const CHANNEL_LABEL: Record<"learner" | "instructor", string> = {
  learner: "Learner",
  instructor: "Replacement instructor",
};
const OVERALL_CLASS: Record<OverallNotificationStatus, string> = {
  pending: "border-amber-200 bg-amber-50 text-amber-800",
  partially_sent: "border-blue-200 bg-blue-50 text-blue-700",
  sent: "border-green-200 bg-green-50 text-green-700",
  failed: "border-red-200 bg-red-50 text-red-700",
};
const FEEDBACK_CLASS = {
  success: "text-green-700",
  error: "text-red-700",
  info: "text-muted-foreground",
};
const STATE: Record<string, { label: string; className: string }> = {
  sent: {
    label: "Sent",
    className: "border-green-200 bg-green-50 text-green-700",
  },
  failed: {
    label: "Failed",
    className: "border-red-200 bg-red-50 text-red-700",
  },
  pending: {
    label: "Pending",
    className: "border-amber-200 bg-amber-50 text-amber-800",
  },
  sending: {
    label: "Sending",
    className: "border-blue-200 bg-blue-50 text-blue-700",
  },
  stalled: {
    label: "Sending stalled — retry available",
    className: "border-orange-200 bg-orange-50 text-orange-800",
  },
};

const when = (iso: string | null | undefined) => {
  const time = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(time)
    ? `${new Date(time).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      })} IST`
    : "Not recorded";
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
      <dd className="mt-1 break-words text-sm font-medium">{children}</dd>
    </div>
  );
}

// One reassigned CLASS. A learner with several reallocated classes has one
// card per class, each with its own history, reason and notification status.
export default function ReallocatedRecordCard({
  entry,
  onOpenProfile,
  onSendNotification,
  sending = false,
  statesOverride,
  feedback,
}: {
  entry: ReallocatedRecord;
  onOpenProfile: (learnerId: string) => void;
  onSendNotification?: (entry: ReallocatedRecord) => void;
  /** This record's send request is in flight (also blocks repeated clicks). */
  sending?: boolean;
  /** Fresh per-recipient state from the last send response, until the list refreshes. */
  statesOverride?: NotificationStates;
  feedback?: { tone: "success" | "error" | "info"; message: string };
}) {
  const { record, learner, originalInstructor } = entry;
  const details = record.details ?? null;
  // The database state is authoritative. Without readable details the safe
  // default is "not yet sent": the backend never resends a delivered message.
  const states: NotificationStates =
    statesOverride ?? normalizeNotificationStates(details?.notifications);
  const known = !!statesOverride || !!details?.notifications;
  const overall = overallNotificationStatus(states);
  const button = notificationButtonState(states, sending);
  return (
    <article
      data-testid="reallocated-record"
      data-schedule-id={record.schedule_id}
      data-learner-id={learner.id}
      aria-label={`${learner.name} · ${slotLabel(record.schedule)}`}
      className="mb-3 space-y-3 rounded-lg border bg-background p-3"
    >
      <header className="flex items-center gap-3">
        <button
          type="button"
          data-testid="trainer-learner-profile"
          aria-label={`View customer details for ${learner.name}`}
          title="View customer details"
          className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          onClick={() => onOpenProfile(learner.id)}
        >
          <LearnerAvatar name={learner.name} />
        </button>
        <div className="min-w-0 flex-1">
          <p
            data-testid="trainer-learner-name"
            className="truncate font-medium"
          >
            {learner.name}
          </p>
          <p
            data-testid="trainer-learner-area"
            className="truncate text-sm text-muted-foreground"
          >
            {learner.area}
          </p>
        </div>
        <Badge
          variant="outline"
          className="shrink-0 border-green-200 bg-green-50 text-green-700"
        >
          Reallocated
        </Badge>
      </header>
      <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Current class" className="sm:col-span-2">
          <span data-testid="record-class">{slotLabel(record.schedule)}</span>
        </Tile>
        <Tile label="Reassigned on" className="sm:col-span-2">
          <span data-testid="record-reassigned-at">
            {when(details?.occurred_at ?? record.reassigned_at)}
          </span>
        </Tile>
        <Tile label="Previous instructor">
          <span data-testid="record-previous-instructor">
            {originalInstructor.name}
          </span>
        </Tile>
        <Tile label="New instructor">
          <span data-testid="reallocated-trainer-name">
            {record.new_instructor_name}
          </span>
        </Tile>
        <Tile label="Previous class time" className="sm:col-span-2">
          <span data-testid="record-previous-time">
            {details?.previous_schedule
              ? slotLabel(details.previous_schedule)
              : "Not recorded"}
          </span>
        </Tile>
        <Tile label="Reason for reallocation" className="sm:col-span-2">
          <span data-testid="record-reason">
            {details
              ? (details.reason_label ?? "Not recorded")
              : "Not available"}
          </span>
        </Tile>
        <Tile label="Responsible party" className="sm:col-span-1">
          <span data-testid="record-responsible-party">
            {details
              ? (PARTY[details.responsible_party] ?? details.responsible_party)
              : "Not available"}
          </span>
        </Tile>
        <Tile label="Class status" className="sm:col-span-1">
          <span data-testid="record-class-status">
            {record.schedule.status
              ? record.schedule.status.replaceAll("_", " ")
              : "Not recorded"}
          </span>
        </Tile>
        <Tile label="Pickup location" className="sm:col-span-2">
          <span data-testid="record-pickup">
            {learner.pick_up_location?.trim() || "Not recorded"}
          </span>
        </Tile>
        {details?.context && (
          <Tile label="Additional context" className="sm:col-span-2">
            <span data-testid="record-context">{details.context}</span>
          </Tile>
        )}
      </dl>
      <div
        data-testid="record-notifications"
        className="space-y-2 rounded-lg border bg-muted/20 p-3"
      >
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Notification status
          </span>
          <span
            data-testid="record-notification-overall"
            data-status={overall}
            className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${OVERALL_CLASS[overall]}`}
          >
            {known ? OVERALL_NOTIFICATION_LABEL[overall] : "Not available"}
          </span>
          {(["learner", "instructor"] as const).map((channel) => {
            const meta = STATE[states[channel]];
            return (
              <span
                key={channel}
                data-testid={`record-notification-${channel}`}
                data-status={states[channel]}
                title={
                  states[channel] === "stalled" || states[channel] === "sending"
                    ? details?.notification_claimed_at?.[channel]
                      ? `Started ${when(details.notification_claimed_at[channel])}${states[channel] === "stalled" ? ". No result after 10 minutes: Retry sends only this recipient and does not resend a confirmed delivery." : ""}`
                      : undefined
                    : (details?.notification_errors?.[channel] ?? undefined)
                }
                className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${known ? meta.className : "border-gray-200 bg-gray-50 text-gray-700"}`}
              >
                {CHANNEL_LABEL[channel]}: {known ? meta.label : "Not available"}
              </span>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {/* Always rendered for every record; Sent stays visible but disabled. */}
          <Button
            type="button"
            size="sm"
            data-testid="send-notification-button"
            data-state={button.kind}
            variant={button.kind === "sent" ? "outline" : "default"}
            disabled={!button.enabled || !onSendNotification}
            aria-busy={button.loading}
            onClick={() => {
              if (button.enabled) onSendNotification?.(entry);
            }}
          >
            {button.loading && (
              <Loader2
                aria-hidden="true"
                className="mr-2 h-4 w-4 animate-spin"
              />
            )}
            {button.label}
          </Button>
          {feedback && (
            <p
              role={feedback.tone === "error" ? "alert" : "status"}
              data-testid="record-notification-feedback"
              className={`text-xs font-medium ${FEEDBACK_CLASS[feedback.tone]}`}
            >
              {feedback.message}
            </p>
          )}
        </div>
      </div>
    </article>
  );
}
