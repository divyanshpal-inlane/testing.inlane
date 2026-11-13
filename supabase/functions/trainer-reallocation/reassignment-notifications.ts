// Manual WhatsApp notifications for a COMMITTED trainer reallocation.
//
// Assigning a class never calls this. Operations presses "Send Notification" in
// the Reallocated list. Idempotency lives in the database (see the
// "manual reassignment notifications" block in the trainer_reallocation
// migration): claim_reassignment_notifications() atomically claims only the
// recipients that still need a message, under the event row lock, and
// finish_reassignment_notification() records the outcome for the claim holder.
// A recipient is marked sent only after the existing Heltar service confirms
// delivery; a sent recipient is never claimed (or sent) again.
//
// Failure handling (a message that MAY have been delivered is never recorded
// as failed):
//  - The sender is imported and the provider key checked BEFORE anything is
//    claimed, so an import/configuration failure cannot strand a claim.
//  - A provider call that throws is a definite failure -> Failed (retryable).
//  - A provider call that does not answer within the timeout is UNCERTAIN: the
//    claim is settled from notification_log evidence, or left 'sending' (and
//    settled when the call finally answers). After the lease it shows as
//    stalled and can be retried from the UI; the next claim first looks for
//    proof the abandoned attempt delivered and, if found, closes it as sent.
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10?target=denonext&bundle";

export type RecipientState =
  | "pending"
  | "sending"
  | "stalled"
  | "sent"
  | "failed";
type Recipient = "learner" | "instructor";
export interface NotificationSnapshot {
  eventId: string;
  notifications: Record<Recipient, RecipientState>;
  errors: Record<string, string>;
  // When each still-open claim started (sending / stalled recipients only).
  claimedAt: Record<string, string>;
  // Recipients THIS request tried to deliver (empty when nothing was owed).
  attempted: Recipient[];
  // Recipients closed as sent because notification_log proves an earlier,
  // abandoned attempt delivered. Nothing was resent for these.
  reconciled: Recipient[];
  // Recipients whose delivery could not be confirmed yet (left 'sending').
  unconfirmed: Recipient[];
}
interface Sender {
  processMessageRequest(
    messageType: string,
    data: Record<string, unknown>,
  ): Promise<unknown>;
}
export interface SendOptions {
  /** Max wait for ONE provider call before its outcome is treated as uncertain. */
  timeoutMs?: number;
  /** Loads the existing WhatsApp sender. Called before any claim is made. */
  loadSender?: () => Promise<Sender>;
  /** Keeps late provider answers alive after the response (Edge waitUntil). */
  background?: (work: Promise<unknown>) => void;
}
export const SEND_TIMEOUT_MS = 25000;

export class NotificationRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const time = (value: string) => value.split(".")[0].padEnd(8, ":00");
const stored = (value: unknown): "pending" | "sending" | "sent" | "failed" =>
  value === "sent" || value === "sending" || value === "failed"
    ? value
    : "pending"; // legacy "skipped" and missing values are not yet sent
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const RECIPIENTS: Recipient[] = ["learner", "instructor"];

async function snapshot(
  service: SupabaseClient,
  eventId: string,
  extras: Pick<
    NotificationSnapshot,
    "attempted" | "reconciled" | "unconfirmed"
  >,
): Promise<NotificationSnapshot> {
  const result: NotificationSnapshot = {
    eventId,
    notifications: { learner: "pending", instructor: "pending" },
    errors: {},
    claimedAt: {},
    ...extras,
  };
  // Authoritative per-recipient state; the database derives "stalled" from its
  // own clock and lease (the same rule the claim uses).
  const states = await service.rpc("reassignment_notification_states", {
    p_event_ids: [eventId],
  });
  if (!states.error && Array.isArray(states.data) && states.data.length) {
    for (const row of states.data as {
      recipient: Recipient;
      status: string;
      stale: boolean;
      claimed_at: string | null;
      last_error: string | null;
    }[]) {
      if (!RECIPIENTS.includes(row.recipient)) continue;
      const status = stored(row.status);
      result.notifications[row.recipient] =
        status === "sending" && row.stale ? "stalled" : status;
      if (status === "sending" && row.claimed_at)
        result.claimedAt[row.recipient] = row.claimed_at;
      if (status === "failed" && row.last_error)
        result.errors[row.recipient] = row.last_error;
    }
    return result;
  }
  // Database without the state reader: fall back to the event summary.
  const { data, error } = await service
    .from("trainer_reallocation_event")
    .select("notifications,notification_errors")
    .eq("id", eventId)
    .single();
  if (error) throw error;
  result.notifications = {
    learner: stored(data.notifications?.learner),
    instructor: stored(data.notifications?.instructor),
  };
  result.errors = { ...(data.notification_errors ?? {}) };
  return result;
}

// Resolves the ONE committed event this class's current assignment came from and
// proves it still describes the class as scheduled (not superseded).
async function resolveEvent(
  service: SupabaseClient,
  scheduleId: number,
  requestedEventId?: string,
) {
  const { data: schedule, error: scheduleError } = await service
    .from("Schedule")
    .select("id,learner_id,instructor_id,date,start_time,end_time,status")
    .eq("id", scheduleId)
    .maybeSingle();
  if (scheduleError) throw scheduleError;
  if (!schedule) throw new NotificationRequestError("Class not found.", 404);
  const { data: cases, error: caseError } = await service
    .from("trainer_reallocation")
    .select("id,schedule_id,learner_id,status")
    .eq("schedule_id", scheduleId);
  if (caseError) throw caseError;
  const caseById = new Map<string, { learner_id: string; status: string }>(
    (cases ?? []).map(
      (c: { id: string; learner_id: string; status: string }) => [c.id, c],
    ),
  );
  if (!caseById.size)
    throw new NotificationRequestError(
      "No reallocation record exists for this class.",
      404,
    );
  const { data: events, error: eventError } = await service
    .from("trainer_reallocation_event")
    .select(
      "id,reallocation_id,learner_id,previous_instructor_id,new_instructor_id,new_slot,status,created_at",
    )
    .in("reallocation_id", [...caseById.keys()])
    .eq("status", "reallocated")
    .order("created_at", { ascending: false });
  if (eventError) throw eventError;
  if (!(events ?? []).length)
    throw new NotificationRequestError(
      "This class has not been reallocated.",
      404,
    );
  const event = (events ?? []).find(
    (e: { id: string; new_instructor_id: string }) =>
      e.new_instructor_id === schedule.instructor_id &&
      (!requestedEventId || e.id === requestedEventId),
  );
  if (!event)
    throw new NotificationRequestError(
      "This reallocation record no longer matches the class. Refresh and try again.",
      409,
    );
  const coverageCase = caseById.get(event.reallocation_id)!;
  if (
    !["reallocated", "resolved"].includes(coverageCase.status) ||
    coverageCase.learner_id !== schedule.learner_id ||
    event.learner_id !== schedule.learner_id ||
    event.previous_instructor_id === event.new_instructor_id ||
    schedule.status !== "booked" ||
    event.new_slot?.date !== schedule.date ||
    time(event.new_slot?.start_time ?? "") !== time(schedule.start_time) ||
    time(event.new_slot?.end_time ?? "") !== time(schedule.end_time)
  )
    throw new NotificationRequestError(
      "The class changed after this reallocation. Notifications were not sent.",
      409,
    );
  return { event, schedule };
}

const defaultSender = async (): Promise<Sender> =>
  (await import("../heltar-service.ts")).heltarMessageService as Sender;
const defaultBackground = (work: Promise<unknown>) => {
  const runtime = (
    globalThis as typeof globalThis & {
      EdgeRuntime?: { waitUntil(work: Promise<unknown>): void };
    }
  ).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(work);
};

export async function sendReassignmentNotifications(
  service: SupabaseClient,
  request: { scheduleId: number; eventId?: string; actorId: string },
  options: SendOptions = {},
): Promise<NotificationSnapshot> {
  if (!uuid(request.actorId))
    throw new NotificationRequestError("Sign in required.", 401);
  // Environments that must never message people (local development).
  if (Deno.env.get("TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS") === "true")
    throw new NotificationRequestError(
      "WhatsApp sending is disabled in this environment. Nothing was sent and the notification status is unchanged.",
      409,
    );
  const { event, schedule } = await resolveEvent(
    service,
    request.scheduleId,
    request.eventId,
  );
  // Prepare the sender BEFORE claiming anything. A failure here (missing
  // provider key, module import/initialisation error) leaves every recipient
  // exactly as it was: nothing is claimed, nothing can be stranded in Sending.
  let sender: Sender;
  try {
    if (!Deno.env.get("HELTAR_API_KEY"))
      throw new Error("The WhatsApp provider key is not configured");
    sender = await (options.loadSender ?? defaultSender)();
    if (typeof sender?.processMessageRequest !== "function")
      throw new Error("The WhatsApp sender did not initialise");
  } catch {
    throw new NotificationRequestError(
      "The WhatsApp sender is unavailable. Nothing was sent and no notification was claimed; try again later.",
      503,
    );
  }
  const timeoutMs = options.timeoutMs ?? SEND_TIMEOUT_MS;
  const background = options.background ?? defaultBackground;
  // Atomic, database-level claim. Concurrent/repeated requests receive only
  // the recipients that no other request owns and that are not already sent.
  const { data: claims, error: claimError } = await service.rpc(
    "claim_reassignment_notifications",
    { p_event_id: event.id, p_actor: request.actorId },
  );
  if (claimError) throw claimError;
  const decided = (claims ?? []) as {
    notify_recipient: Recipient;
    notify_token: string | null;
    notify_action?: "claimed" | "confirmed_sent";
  }[];
  const attempted: Recipient[] = [];
  const reconciled: Recipient[] = [];
  const unconfirmed: Recipient[] = [];
  for (const row of decided)
    if (row.notify_action === "confirmed_sent")
      reconciled.push(row.notify_recipient);
  const owned = decided.filter(
    (row) => row.notify_action !== "confirmed_sent" && row.notify_token,
  ) as { notify_recipient: Recipient; notify_token: string }[];

  // Records an outcome for THIS claim; brief retries, claim-token protected.
  const finish = async (
    claim: { notify_recipient: Recipient; notify_token: string },
    delivered: boolean,
  ): Promise<boolean> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { error } = await service.rpc(
          "finish_reassignment_notification",
          {
            p_event_id: event.id,
            p_recipient: claim.notify_recipient,
            p_claim_token: claim.notify_token,
            p_success: delivered,
            p_error: delivered
              ? null
              : "WhatsApp delivery failed; see Notification History.",
          },
        );
        if (!error) return true;
      } catch {
        // Treated like an RPC error: retry, then leave the claim for recovery.
      }
      if (attempt < 2) await wait(250 * (attempt + 1));
    }
    return false;
  };
  // Uncertain outcome: settle only from evidence; never guess "failed".
  const settle = async (claim: {
    notify_recipient: Recipient;
    notify_token: string;
  }): Promise<"sent" | "failed" | "unknown" | "superseded"> => {
    try {
      const { data, error } = await service.rpc(
        "reconcile_reassignment_notification",
        {
          p_event_id: event.id,
          p_recipient: claim.notify_recipient,
          p_claim_token: claim.notify_token,
        },
      );
      return error
        ? "unknown"
        : (data as "sent" | "failed" | "unknown" | "superseded");
    } catch {
      return "unknown";
    }
  };

  for (const claim of owned) {
    attempted.push(claim.notify_recipient);
    // Exactly one recipient, plus IDs only: names/phones/date/pickup are read
    // from the committed records by the existing Heltar service.
    const send: Promise<"delivered" | "failed"> = Promise.resolve()
      .then(() =>
        sender.processMessageRequest(
          claim.notify_recipient === "learner"
            ? "REASSIGNMENT_CUSTOMER"
            : "REASSIGNMENT_TRAINER",
          {
            ...(claim.notify_recipient === "learner"
              ? { learner_id: schedule.learner_id }
              : { instructor_id: schedule.instructor_id }),
            schedule_id: schedule.id,
            reassignment_event_id: event.id,
          },
        ),
      )
      .then(
        () => "delivered" as const,
        // processMessageRequest already logged the provider failure.
        () => "failed" as const,
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      send,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (outcome === "delivered" || outcome === "failed") {
      if (!(await finish(claim, outcome === "delivered"))) {
        // The outcome could not be saved. The sender's own log is the record;
        // settle from it, else leave the claim for stalled-claim recovery.
        if ((await settle(claim)) === "unknown")
          unconfirmed.push(claim.notify_recipient);
      }
      continue;
    }
    // Timed out: the provider may still deliver. Settle from evidence now,
    // otherwise leave 'sending' and settle when the call finally answers.
    const settled = await settle(claim);
    if (settled === "unknown") {
      unconfirmed.push(claim.notify_recipient);
      background(
        send.then(async (late) => {
          if (!(await finish(claim, late === "delivered"))) await settle(claim);
        }),
      );
    }
  }
  return snapshot(service, event.id, { attempted, reconciled, unconfirmed });
}
