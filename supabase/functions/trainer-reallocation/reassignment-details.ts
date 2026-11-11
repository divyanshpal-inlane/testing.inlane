// Read-only: the audit facts behind each reallocated class (reason, responsible
// party, context, previous slot, per-class notification status). Failures
// degrade to "details unavailable"; they never change the queue or any status.
import {
  describeReassignmentAudit,
  normalizeNotificationStates,
} from "./rules.generated.mjs";
import type {
  ReassignedClass,
  ReassignmentDetails,
} from "./types.generated.ts";

// deno-lint-ignore no-explicit-any
type Service = {
  from: (table: string) => any;
  rpc?: (
    name: string,
    args: Record<string, unknown>,
  ) => PromiseLike<{ data?: unknown; error?: unknown }>;
};

type StoredState = "pending" | "sending" | "sent" | "failed";
const stored = (value: unknown): StoredState =>
  value === "sent" || value === "sending" || value === "failed"
    ? value
    : "pending";

export async function loadReassignmentDetails(
  service: Service,
  classes: readonly ReassignedClass[],
): Promise<Map<number, ReassignmentDetails>> {
  const out = new Map<number, ReassignmentDetails>();
  if (!classes.length) return out;
  try {
    const auditIds = [...new Set(classes.map((c) => c.audit_id))];
    const scheduleIds = [...new Set(classes.map((c) => c.schedule_id))];
    const [audits, catalog, cases] = await Promise.all([
      service
        .from("schedule_change_event")
        .select(
          "id,schedule_id,responsible_party,reason_note,actor_id,occurred_at,previous_schedule,reason:cancel_reasons(code,display_name)",
        )
        .in("id", auditIds),
      service.from("cancel_reasons").select("code,display_name"),
      service
        .from("trainer_reallocation")
        .select("id,schedule_id")
        .in("schedule_id", scheduleIds),
    ]);
    for (const result of [audits, catalog, cases])
      if (result.error) throw result.error;
    const labels = new Map<string, string>(
      (catalog.data ?? []).map((r: { code: string; display_name: string }) => [
        r.code,
        r.display_name,
      ]),
    );
    const caseIds = (cases.data ?? []).map((c: { id: string }) => c.id);
    const caseSchedule = new Map<string, number>(
      (cases.data ?? []).map((c: { id: string; schedule_id: number }) => [
        c.id,
        c.schedule_id,
      ]),
    );
    let events: {
      id: string;
      reallocation_id: string;
      new_instructor_id: string | null;
      created_at: string;
      notifications: Record<string, string> | null;
      notification_errors: Record<string, string> | null;
    }[] = [];
    if (caseIds.length) {
      const result = await service
        .from("trainer_reallocation_event")
        .select(
          "id,reallocation_id,new_instructor_id,created_at,notifications,notification_errors",
        )
        .in("reallocation_id", caseIds);
      if (result.error) throw result.error;
      events = result.data ?? [];
    }
    // Per-recipient state from the database. It also tells which 'sending'
    // claims are STALLED (older than the lease, i.e. a crashed or hung worker)
    // so the list can offer a retry. An older database without the reader falls
    // back to the event summary below, where nothing is ever shown as stalled.
    const states = new Map<
      string,
      Map<
        string,
        {
          status: StoredState;
          stale: boolean;
          claimed_at: string | null;
          last_error: string | null;
        }
      >
    >();
    if (events.length && service.rpc) {
      try {
        const result = await service.rpc("reassignment_notification_states", {
          p_event_ids: events.map((e) => e.id),
        });
        if (!result?.error && Array.isArray(result?.data))
          for (const row of result.data as {
            event_id: string;
            recipient: string;
            status: string;
            stale: boolean;
            claimed_at: string | null;
            last_error: string | null;
          }[]) {
            const byRecipient = states.get(row.event_id) ?? new Map();
            byRecipient.set(row.recipient, {
              status: stored(row.status),
              stale: row.stale === true,
              claimed_at: row.claimed_at ?? null,
              last_error: row.last_error ?? null,
            });
            states.set(row.event_id, byRecipient);
          }
      } catch {
        // Fall back to the event summary.
      }
    }
    const auditById = new Map<string, Record<string, unknown>>(
      (audits.data ?? []).map((a: { id: string }) => [a.id, a]),
    );
    for (const item of classes) {
      const audit = auditById.get(item.audit_id) as
        | {
            schedule_id: number;
            responsible_party: string | null;
            reason_note: string | null;
            actor_id: string | null;
            occurred_at: string | null;
            previous_schedule: ReassignmentDetails["previous_schedule"];
            reason: { code: string; display_name: string } | null;
          }
        | undefined;
      // Never attach another class's audit row to this class.
      if (!audit || audit.schedule_id !== item.schedule_id) continue;
      const described = describeReassignmentAudit(audit, labels);
      const event = events
        .filter(
          (e) =>
            caseSchedule.get(e.reallocation_id) === item.schedule_id &&
            e.new_instructor_id === item.new_instructor_id,
        )
        .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      const prev = audit.previous_schedule;
      const live = event ? states.get(event.id) : undefined;
      let notifications: Record<string, string> | null = null;
      let notificationErrors: Record<string, string> | null = null;
      let claimedAt: Record<string, string> | null = null;
      if (event && live?.size) {
        notifications = {};
        notificationErrors = {};
        claimedAt = {};
        for (const recipient of ["learner", "instructor"]) {
          const row = live.get(recipient);
          const status = row?.status ?? "pending";
          notifications[recipient] =
            status === "sending" && row?.stale ? "stalled" : status;
          if (status === "failed" && row?.last_error)
            notificationErrors[recipient] = row.last_error;
          if (status === "sending" && row?.claimed_at)
            claimedAt[recipient] = row.claimed_at;
        }
      } else if (event) {
        notifications = { ...normalizeNotificationStates(event.notifications) };
        notificationErrors = event.notification_errors ?? null;
      }
      out.set(item.schedule_id, {
        ...described,
        actor_id: audit.actor_id ?? null,
        occurred_at: audit.occurred_at ?? null,
        previous_schedule:
          prev && prev.date && prev.start_time && prev.end_time
            ? {
                date: prev.date,
                start_time: prev.start_time,
                end_time: prev.end_time,
              }
            : null,
        notification_event_id: event?.id ?? null,
        // pending | sending | stalled | sent | failed per recipient (legacy
        // "skipped" is reported as pending); never invented when the event is
        // unreadable. "stalled" = still sending after the lease: retryable.
        notifications,
        notification_errors: notificationErrors,
        notification_claimed_at: claimedAt,
      });
    }
  } catch (error) {
    console.error("Reassignment details unavailable", error);
    out.clear();
  }
  return out;
}
