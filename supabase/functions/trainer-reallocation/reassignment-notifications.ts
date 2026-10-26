// Post-commit delivery only. Reuse the existing event's atomic claim and the
// shared Heltar service/logger; never write Schedule, cases, or notification_log.
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10?target=denonext&bundle";

interface Assignment {
  result: { id?: string; status?: string; schedule_id?: number } | null;
  resultKind: "case" | "event";
  scheduleId: number;
  learnerId: string;
  previousInstructorId: string;
  instructorId: string;
  actorId: string;
  slot: { date: string; start_time: string | null; end_time: string | null };
}
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const time = (value: string) => value.split(".")[0].padEnd(8, ":00");

export async function notifyCommittedReassignment(
  service: SupabaseClient,
  assignment: Assignment,
): Promise<void> {
  try {
    if (
      Deno.env.get("TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS") === "true" ||
      assignment.result?.status !== "reallocated" ||
      !uuid(assignment.result.id) ||
      assignment.previousInstructorId === assignment.instructorId ||
      !assignment.slot.start_time ||
      !assignment.slot.end_time ||
      (assignment.result.schedule_id !== undefined &&
        assignment.result.schedule_id !== assignment.scheduleId)
    )
      return;
    // assign_trainer_slot returns an EVENT id; manual override returns a CASE
    // id. Never confuse them or select unrelated/the whole case's history.
    let query = service
      .from("trainer_reallocation_event")
      .select(
        "id,reallocation_id,learner_id,previous_instructor_id,new_instructor_id,new_slot,status,actor_id,notifications,notification_errors,notification_claimed_at",
      )
      .eq("status", "reallocated")
      .eq("actor_id", assignment.actorId)
      .eq("learner_id", assignment.learnerId)
      .eq("previous_instructor_id", assignment.previousInstructorId)
      .eq("new_instructor_id", assignment.instructorId);
    query =
      assignment.resultKind === "event"
        ? query.eq("id", assignment.result.id)
        : query
            .eq("reallocation_id", assignment.result.id)
            .order("created_at", { ascending: false })
            .limit(1);
    const { data: event, error: eventError } = await query.maybeSingle();
    if (eventError) throw eventError;
    if (
      !event ||
      event.notification_claimed_at !== null ||
      !["pending", "skipped"].includes(event.notifications?.learner) ||
      !["pending", "skipped"].includes(event.notifications?.instructor)
    )
      return;
    const { data: coverageCase, error: caseError } = await service
      .from("trainer_reallocation")
      .select("schedule_id,learner_id,status")
      .eq("id", event.reallocation_id)
      .single();
    if (caseError) throw caseError;
    const { data: schedule, error: scheduleError } = await service
      .from("Schedule")
      .select("id,learner_id,instructor_id,date,start_time,end_time,status")
      .eq("id", assignment.scheduleId)
      .single();
    if (scheduleError) throw scheduleError;
    if (
      coverageCase.schedule_id !== assignment.scheduleId ||
      coverageCase.learner_id !== assignment.learnerId ||
      coverageCase.status !== "reallocated" ||
      schedule.learner_id !== assignment.learnerId ||
      schedule.instructor_id !== assignment.instructorId ||
      schedule.status !== "booked" ||
      schedule.date !== assignment.slot.date ||
      time(schedule.start_time) !== time(assignment.slot.start_time) ||
      time(schedule.end_time) !== time(assignment.slot.end_time) ||
      event.new_slot?.date !== schedule.date ||
      time(event.new_slot?.start_time ?? "") !== time(schedule.start_time) ||
      time(event.new_slot?.end_time ?? "") !== time(schedule.end_time)
    )
      return;
    // Lazy import: read-only/search workers never initialize a sender.
    const { heltarMessageService } = await import("../heltar-service.ts");
    const claimedAt = new Date().toISOString();
    const notifications = {
      ...event.notifications,
      learner: "sending",
      instructor: "sending",
    };
    const { data: claim, error: claimError } = await service
      .from("trainer_reallocation_event")
      .update({
        notification_claimed_at: claimedAt,
        notifications,
      })
      .eq("id", event.id)
      .eq("status", "reallocated")
      .is("notification_claimed_at", null)
      .eq("notifications", JSON.stringify(event.notifications))
      .select("id")
      .maybeSingle();
    if (claimError) throw claimError;
    if (!claim) return; // Another request/worker won; no second log or send.
    const errors = { ...event.notification_errors };
    for (const recipient of ["learner", "instructor"] as const) {
      try {
        // Exactly one recipient, plus IDs only: names/phones/date/pickup are
        // fetched from the committed records by the existing Heltar service.
        await heltarMessageService.processMessageRequest(
          recipient === "learner"
            ? "REASSIGNMENT_CUSTOMER"
            : "REASSIGNMENT_TRAINER",
          {
            ...(recipient === "learner"
              ? { learner_id: assignment.learnerId }
              : { instructor_id: assignment.instructorId }),
            schedule_id: assignment.scheduleId,
            reassignment_event_id: event.id,
          },
        );
        notifications[recipient] = "sent";
      } catch {
        // processMessageRequest already records the provider failure using
        // Phase 2.2. Never let this prevent the OTHER recipient's attempt.
        notifications[recipient] = "failed";
        errors[recipient] = "WhatsApp delivery failed; see notification_log";
      }
    }
    const { error: updateError } = await service
      .from("trainer_reallocation_event")
      .update({ notifications, notification_errors: errors })
      .eq("id", event.id)
      .eq("notification_claimed_at", claimedAt);
    if (updateError) throw updateError;
    // The claim is deliberately never cleared, even on failure. No automatic
    // retries, leases, or resend endpoint: an ambiguous delivery is not resent.
  } catch {
    console.error(
      "Post-commit reassignment notification tracking failed; assignment remains committed",
    );
  }
}

export async function afterCommittedReassignment(
  service: SupabaseClient,
  assignment: Assignment,
): Promise<void> {
  const work = notifyCommittedReassignment(service, assignment);
  // Request-scoped Edge completion, not a queue/job. Return the successful RPC
  // response without waiting on WhatsApp latency; tests/non-Edge callers await.
  const runtime = (
    globalThis as typeof globalThis & {
      EdgeRuntime?: { waitUntil(work: Promise<void>): void };
    }
  ).EdgeRuntime;
  try {
    if (runtime?.waitUntil) runtime.waitUntil(work);
    else await work;
  } catch {
    // A runtime registration problem must not change the successful response.
    // Await the SAME work, never create another attempt.
    await work;
  }
}
