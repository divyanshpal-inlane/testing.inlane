// Display rules for the manual WhatsApp notification of a reallocated class.
// The database is authoritative; this only interprets its per-recipient state.
// "stalled" is a claim still 'sending' after the 10-minute lease (a worker that
// crashed or hung). The database decides this; it is retryable, never final.
export type RecipientNotificationState =
  | "pending"
  | "sending"
  | "stalled"
  | "sent"
  | "failed";
export type OverallNotificationStatus =
  | "pending"
  | "partially_sent"
  | "sent"
  | "failed";
export interface NotificationStates {
  learner: RecipientNotificationState;
  instructor: RecipientNotificationState;
}

export const normalizeNotificationState = (
  value: unknown,
): RecipientNotificationState =>
  value === "sent" ||
  value === "sending" ||
  value === "stalled" ||
  value === "failed"
    ? value
    : "pending"; // missing and legacy "skipped" values have not been sent

export const normalizeNotificationStates = (
  notifications: Record<string, string> | null | undefined,
): NotificationStates => ({
  learner: normalizeNotificationState(notifications?.learner),
  instructor: normalizeNotificationState(notifications?.instructor),
});

// Pending: neither recipient received it (and not both failed).
// Partially Sent: exactly one recipient succeeded. Sent: both. Failed: both failed.
export function overallNotificationStatus(
  states: NotificationStates,
): OverallNotificationStatus {
  const { learner, instructor } = states;
  if (learner === "sent" && instructor === "sent") return "sent";
  if (learner === "sent" || instructor === "sent") return "partially_sent";
  if (learner === "failed" && instructor === "failed") return "failed";
  return "pending";
}

export const OVERALL_NOTIFICATION_LABEL: Record<
  OverallNotificationStatus,
  string
> = {
  pending: "Pending",
  partially_sent: "Partially Sent",
  sent: "Sent",
  failed: "Failed",
};

export interface NotificationButtonState {
  kind: "send" | "retry" | "sent" | "sending";
  label: string;
  enabled: boolean;
  loading: boolean;
}

// The button is ALWAYS present; only its label/enabled state changes. Sent
// stays visible but disabled. This is presentation only - the backend refuses
// to resend a delivered recipient regardless of what the browser does.
export function notificationButtonState(
  states: NotificationStates,
  requestInFlight: boolean,
): NotificationButtonState {
  if (
    requestInFlight ||
    states.learner === "sending" ||
    states.instructor === "sending"
  )
    return {
      kind: "sending",
      label: "Sending…",
      enabled: false,
      loading: true,
    };
  if (states.learner === "sent" && states.instructor === "sent")
    return { kind: "sent", label: "Sent", enabled: false, loading: false };
  // A stalled claim (no result after the lease) is recoverable from here. Only
  // that recipient (and any other unsent one) is retried; Sent is never resent.
  if (states.learner === "stalled" || states.instructor === "stalled")
    return {
      kind: "retry",
      label: "Retry stalled notification",
      enabled: true,
      loading: false,
    };
  if (states.learner === "sent" || states.instructor === "sent")
    return {
      kind: "retry",
      label: "Retry pending/failed notification",
      enabled: true,
      loading: false,
    };
  if (states.learner === "failed" || states.instructor === "failed")
    return {
      kind: "retry",
      label: "Retry failed notifications",
      enabled: true,
      loading: false,
    };
  return {
    kind: "send",
    label: "Send Notification",
    enabled: true,
    loading: false,
  };
}

// Operator-facing result of one Send/Retry request. `attempted` lists the
// recipients THIS request delivered or tried; an empty list means nothing was
// owed (already sent) or another user's request is in progress.
export function describeNotificationOutcome(
  states: NotificationStates,
  attempted: readonly string[],
  // reconciled: closed as sent from the notification log (nothing resent).
  // unconfirmed: the provider has not answered; the claim stays Sending.
  extras: {
    reconciled?: readonly string[];
    unconfirmed?: readonly string[];
  } = {},
): { tone: "success" | "error" | "info"; message: string } {
  const { learner, instructor } = states;
  const label = (recipient: string) =>
    recipient === "learner" ? "Learner" : "Replacement instructor";
  if (extras.unconfirmed?.length)
    return {
      tone: "info",
      message: `${extras.unconfirmed.map(label).join(" and ")}: delivery is not confirmed yet. It stays Sending; if there is no result after 10 minutes it can be retried, and a delivery that is confirmed by then will not be resent.`,
    };
  if (
    extras.reconciled?.length &&
    learner !== "failed" &&
    instructor !== "failed"
  )
    return {
      tone: learner === "sent" && instructor === "sent" ? "success" : "info",
      message: `${extras.reconciled.map(label).join(" and ")}: delivery was already confirmed in the notification log, so it was not sent again.`,
    };
  if (learner === "sent" && instructor === "sent")
    return attempted.length
      ? {
          tone: "success",
          message:
            "Notifications sent to the learner and the replacement instructor.",
        }
      : { tone: "info", message: "Already sent. Nothing was sent again." };
  if (learner === "sending" || instructor === "sending")
    return {
      tone: "info",
      message:
        "Another request is sending this notification. The status will update.",
    };
  if (learner === "stalled" || instructor === "stalled")
    return {
      tone: "error",
      message:
        "The notification is still stalled. Try again; a delivery that was already confirmed will not be resent.",
    };
  const failed = (["learner", "instructor"] as const).filter(
    (recipient) => states[recipient] === "failed",
  );
  const sent = (["learner", "instructor"] as const).filter(
    (recipient) => states[recipient] === "sent",
  );
  if (failed.length)
    return {
      tone: "error",
      message: `${failed.map(label).join(" and ")}: delivery failed${
        sent.length ? `. ${sent.map(label).join(" and ")}: sent` : ""
      }. Retry sends only the failed notification${failed.length > 1 ? "s" : ""}.`,
    };
  return { tone: "info", message: "Nothing was sent." };
}
