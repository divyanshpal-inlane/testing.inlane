// Post-commit worker. Reuses Phase 2's event claim, logger and Heltar sender.
// No cases, accounts, permissions, schedules or provider clients are created here.
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10?target=denonext&bundle";

export async function dispatchEscalationNotifications(service: SupabaseClient) {
  const counts = { examined: 0, claimed: 0, sent: 0, failed: 0, skipped: 0 };
  const { data: events, error } = await service
    .from("trainer_reallocation_event")
    .select("id")
    .eq("status", "escalated")
    .is("notification_claimed_at", null)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(25);
  if (error) throw error;
  if (!events?.length) return counts;
  const { heltarMessageService } = await import("../heltar-service.ts");
  for (const candidate of events) {
    counts.examined++;
    const { data: event, error: claimError } = await service.rpc(
      "claim_trainer_escalation_notification",
      { p_event_id: candidate.id },
    );
    if (claimError) {
      counts.failed++;
      continue;
    }
    if (!event) {
      counts.skipped++;
      continue;
    }
    counts.claimed++;
    const notifications: Record<string, string> = { ...event.notifications };
    const errors: Record<string, string> = { ...event.notification_errors };
    const { data: context, error: contextError } = await service.rpc(
      "trainer_escalation_notification_context",
      { p_event_id: event.id },
    );
    const currentOwner =
      !contextError &&
      context &&
      context.event_id === event.id &&
      context.case_id === event.reallocation_id &&
      context.level === event.new_slot.escalation_level &&
      context.notification?.version === 1 &&
      context.notification.case_id === context.case_id &&
      context.notification.level === context.level;
    if (!currentOwner) {
      // Never notify the former owner after a routing change or closed case.
      notifications.in_app = contextError ? "failed" : "skipped";
      notifications.whatsapp = contextError ? "failed" : "skipped";
      errors.context = "Current escalation recipient could not be verified";
      if (contextError) counts.failed++;
      else counts.skipped++;
    }
    // Persist in-app first so a slow/unavailable provider cannot hold it up.
    for (const channel of currentOwner
      ? (["in_app", "whatsapp"] as const)
      : []) {
      try {
        await heltarMessageService.processMessageRequest(
          "TRAINER_COVERAGE_ESCALATION",
          {
            escalation_event_id: event.id,
            user_id: context.user_id,
            admin_id: context.admin_id,
            schedule_id: context.schedule_id,
            channel,
            // Structured in-app content; never a made-up WhatsApp template.
            case_id: context.case_id,
            level: context.level,
            queue_entered_at: context.queue_entered_at,
            level_entered_at: context.level_entered_at,
            notification: context.notification,
          },
        );
        notifications[channel] = "sent";
        counts.sent++;
      } catch {
        notifications[channel] = "failed";
        errors[channel] =
          "Notification failed or disabled; see notification_log";
        counts.failed++;
      }
    }
    // Do not clear a claim after a crash/failure: like reassignment delivery,
    // this is at-most-once attempts, not an automatic provider retry queue.
    const { error: trackingError } = await service
      .from("trainer_reallocation_event")
      .update({ notifications, notification_errors: errors })
      .eq("id", event.id)
      .eq("notification_claimed_at", event.notification_claimed_at);
    if (trackingError) counts.failed++;
  }
  return counts;
}

// Authenticate with the EXISTING service credential, not a decoded role claim,
// browser identity, new API secret, or a human permission-system bypass.
export async function escalationJobRequest(
  request: Request,
  serviceKey: string,
  service: SupabaseClient,
): Promise<Response> {
  const reply = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  const actual = request.headers.get("Authorization") ?? "";
  const expected = `Bearer ${serviceKey}`;
  let equal = serviceKey.length > 0 && actual.length === expected.length;
  let difference = 0;
  for (let i = 0; i < expected.length; i++)
    difference |= (actual.charCodeAt(i) || 0) ^ expected.charCodeAt(i);
  equal &&= difference === 0;
  if (!equal) return reply({ error: "Service authorization required" }, 401);
  try {
    const text = await request.text();
    const input = text.length <= 256 ? JSON.parse(text) : null;
    if (
      !input ||
      Object.keys(input).length !== 1 ||
      input.action !== "dispatchEscalationNotifications"
    )
      return reply({ error: "Invalid internal job request" }, 400);
    return reply(await dispatchEscalationNotifications(service));
  } catch {
    return reply(
      {
        error:
          "Escalation notification worker unavailable; transitions remain committed",
      },
      503,
    );
  }
}
