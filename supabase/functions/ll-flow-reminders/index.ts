// Daily sweep over active LL applications (RTO-flow spec):
//   * LL form not filled       -> day-1 / day-2 nudges, then help offer +
//                                 Ops follow-up queue entry (escalation)
//   * appointment not booked   -> 24h / 48h nudges; 48h flags Action Required
//   * LL test not taken        -> day-3 office-slot offer, day-5 home-visit
//                                 offer + escalation (day-7 expiry itself is
//                                 handled by the ll_process_expiries pg_cron)
//   * scrutiny expired         -> one-time "pay fresh govt fee & reapply"
//   * LL expiring in <=30 days -> one-time DL-test warning
//
// Each nudge is recorded in ll_applications.reminders_sent so re-runs never
// double-send. Schedule daily (e.g. 04:30 UTC / 10:00 IST) via the Supabase
// dashboard cron, like send-signup-reminders.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

import { heltarMessageService } from "../heltar-service.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const DAY_MS = 24 * 60 * 60 * 1000;

function daysSince(iso: string | null): number {
  if (!iso) return 0;
  return Math.floor((Date.now() - new Date(iso).getTime()) / DAY_MS);
}

function hoursSince(iso: string | null): number {
  if (!iso) return 0;
  return (Date.now() - new Date(iso).getTime()) / 36e5;
}

function daysUntil(isoDate: string | null): number | null {
  if (!isoDate) return null;
  return Math.ceil((new Date(isoDate).getTime() - Date.now()) / DAY_MS);
}

interface DueReminder {
  /** reminders_sent key — one send ever per key per application. */
  key: string;
  /** heltar-service message type. */
  messageType: string;
  /**
   * Earlier rungs of the same ladder, stamped as sent without messaging.
   * Prevents a catch-up run (e.g. first deploy) from firing day-1 AND
   * day-2 AND the help offer at the same moment.
   */
  supersedes?: string[];
  /** When set, also flag the application into the Ops follow-up queue. */
  escalateReason?: string;
}

function emailCopy(messageType: string, app: any, learner: any) {
  const appUrl = Deno.env.get("APP_URL") ?? "https://inlane.in";
  const name = learner?.name ?? "there";
  const docs = app.ll_documents ?? [];
  const rejected = docs.filter((d: any) => d.status === "rejected");
  const required = ["photo", "signature", "age_proof", "address_proof", "id_proof"];
  const missing = required.filter((type) => !docs.some((d: any) => d.doc_type === type && d.status !== "rejected"));
  const pendingList = missing.length ? missing.join(", ") : "Please check the Lane App for any remaining document requests.";
  const list = rejected.map((d: any) => `${d.doc_type}: ${d.rejection_reason ?? "please upload a corrected file"}`).join("; ");
  const content: Record<string, { subject: string; body: string }> = {
    LL_FORM_REMINDER_DAY1: { subject: "Reminder: documents pending for your LL application", body: `Hi ${name}, we have received your payment, but your LL documents are still missing. Please upload only these items: ${pendingList}. Upload here: ${appUrl}. If you have already uploaded them, you do not need to upload them again.` },
    LL_DOCS_REJECTED: { subject: "Action needed: your documents were rejected", body: `Hi ${name}, the files you uploaded need correction: ${list || "Please check the Lane App for the rejected documents and reasons."} Please open the Lane App to upload the correct documents: ${appUrl}.` },
    LL_TEST_ENABLED_REMINDER: { subject: "Complete your LL test within 7 days", body: `Hi ${name}, we have enabled your LL test. It is valid for only 7 days, so please complete it on time: ${appUrl}. If you miss the test, you may have to pay the approved re-test fee again and restart the process. Please complete your test now.` },
    LL_TEST_ENABLED_FINAL_DAYS: { subject: "Your LL test window is ending", body: `Hi ${name}, your LL test expires soon. Please complete it today to avoid the approved re-test fee and process delay. Open the Lane App: ${appUrl}.` },
    LL_MATURED_SELECT_DL_DATE: { subject: "Your LL is matured: choose a DL test date", body: `Hi ${name}, your Learner's Licence is matured. Please choose a DL test date in the Lane App: ${appUrl}.` },
    LL_NUMBER_ISSUED: { subject: "Your LL is approved: next steps", body: `Hi ${name}, your LL is approved. Please fill the OB form and update your tentative schedule in the Lane App so classes can start: ${appUrl}.` },
    CLASSES_COMPLETED_SELECT_DL_DATE: { subject: "Choose your DL test date", body: `Hi ${name}, DL test date options are available. Please choose your preferred date and RTO in the Lane App: ${appUrl}.` },
    DL_TEST_REMINDER_1DAY: { subject: "Your DL test is tomorrow", body: `Hi ${name}, your DL test is scheduled for tomorrow. Please check the Lane App for the time, RTO office and documents to carry: ${appUrl}.` },
    DL_TEST_CONFIRMED: { subject: "Your DL test is confirmed", body: `Hi ${name}, your DL test booking is confirmed. Please check the Lane App for the date, time, RTO office and documents to carry: ${appUrl}.` },
    DL_TEST_DAY_MORNING: { subject: "Your DL test is today", body: `Hi ${name}, your DL test is today. Please check the Lane App for directions and the documents checklist: ${appUrl}.` },
  };
  return content[messageType] ?? { subject: "Update on your LL/DL application", body: `Hi ${name}, there is an update on your LL/DL application. Please open the Lane App for details: ${appUrl}.` };
}

async function sendCustomerEmail(to: string, subject: string, body: string) {
  const client = new SMTPClient({ connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: Deno.env.get("SMTP_USERNAME"), password: Deno.env.get("SMTP_PASSWORD") } } });
  try {
    await client.send({ from: Deno.env.get("SMTP_FROM"), to, subject, html: `<div style="font-family:Arial,sans-serif;line-height:1.6;white-space:pre-line">${body.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)}</div><p>Warm regards,<br/>Lane Team<br/>support@inlane.in | 080 40266972</p>` });
  } finally { await client.close(); }
}

// deno-lint-ignore no-explicit-any
function indiaNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return { date: `${part("year")}-${part("month")}-${part("day")}`, hour: Number(part("hour")), minute: Number(part("minute")) };
}

function dueReminders(app: any, config: Record<string, any>): DueReminder[] {
  const sent: Record<string, string> = app.reminders_sent ?? {};
  const due: DueReminder[] = [];
  if (app.do_not_contact || app.lifecycle_state !== "active") return due;
  const local = indiaNow();
  // Each ladder is ordered mildest-first; only the most severe unsent rung
  // fires today, and the rungs below it are marked as superseded.
  const ladder = (rungs: DueReminder[]) => {
    for (let i = rungs.length - 1; i >= 0; i--) {
      if (!sent[rungs[i].key]) {
        due.push({
          ...rungs[i],
          supersedes: rungs
            .slice(0, i)
            .map((r) => r.key)
            .filter((k) => !sent[k]),
        });
        return;
      }
    }
  };

  // 1. Payment done, LL form still not filled (day 1 / day 2 / help offer).
  if (app.status === "payment_received" || app.status === "docs_link_sent") {
    const docs = app.ll_documents ?? [];
    const required = ["photo", "signature", "age_proof", "address_proof", "id_proof"];
    const missing = required.filter((type) => !docs.some((d: any) => d.doc_type === type && d.status !== "rejected"));
    if (missing.length > 0) due.push({ key: `docs_pending_${local.date}`, messageType: "LL_FORM_REMINDER_DAY1" });
  }

  // Stage 2: daily 7 days; then twice weekly for 2 weeks; weekly for 2 weeks;
  // then three final reminders. Week lengths and final spacing are settings.
  if (app.status === "docs_rejected") {
    const days = daysSince(app.status_changed_at);
    const daily = Number(config.rejected_reminder_days ?? 7);
    const twiceWeeks = Number(config.rejected_twice_weekly_weeks ?? 2);
    const weeklyWeeks = Number(config.rejected_weekly_weeks ?? 2);
    const twiceEnd = daily + twiceWeeks * 7;
    const weeklyEnd = twiceEnd + weeklyWeeks * 7;
    let dueToday = days < daily || (days < twiceEnd && [0, 3].includes(new Date().getUTCDay())) || (days < weeklyEnd && days % 7 === 0);
    if (days >= weeklyEnd && days < weeklyEnd + 9 && days % 3 === 0) dueToday = true;
    if (dueToday) due.push({ key: `docs_rejected_${local.date}`, messageType: "LL_DOCS_REJECTED" });
  }

  // 2. Docs approved, appointment not booked (24h / 48h).
  if (app.status === "meet_booking_enabled") {
    const hours = hoursSince(app.status_changed_at);
    const rungs: DueReminder[] = [];
    if (hours >= 24)
      rungs.push({ key: "appt_24h", messageType: "LL_APPT_REMINDER_24H" });
    if (hours >= 48)
      rungs.push({
        key: "appt_48h",
        messageType: "LL_APPT_REMINDER_48H",
        escalateReason:
          "Action Required: appointment not booked 48h after documents were approved",
      });
    ladder(rungs);
  }

  // 3. Scrutiny passed, LL test not taken (day 3 office / day 5 home visit).
  if (app.status === "ll_test_enabled") {
    const days = daysSince(app.scrutiny_approved_date ?? app.status_changed_at);
    const finalDays = days >= 5;
    const count = finalDays ? Number(config.ll_test_final_phase_daily ?? 4) : Number(config.ll_test_first_phase_daily ?? 2);
    const defaultHours = finalDays ? [10, 12, 16, 18] : [10, 16];
    const sendHours = count >= 4 ? defaultHours : defaultHours.filter((_, i) => i % Math.max(1, Math.floor(defaultHours.length / count)) === 0).slice(0, count);
    if (sendHours.includes(local.hour) && local.minute < 30) {
      due.push({ key: `ll_test_${local.date}_${local.hour}`, messageType: finalDays ? "LL_TEST_ENABLED_FINAL_DAYS" : "LL_TEST_ENABLED_REMINDER", ...(days >= 5 && local.hour >= 16 ? { escalateReason: `LL test not taken ${days} days after scrutiny — agent follow-up required` } : {}) });
    }
  }

  // 4. DL test confirmed — countdown reminders (3 days / 1 day / test-day).
  if (app.status === "ll_matured" && daysSince(app.status_changed_at) >= 3) {
    due.push({ key: `ll_matured_day3_${local.date}`, messageType: "LL_MATURED_SELECT_DL_DATE" });
  }
  if (["ll_issued", "ll_matured", "dl_date_selection", "dl_test_scheduled"].includes(app.status)) {
    const initialKey = `stage_entry_${app.status}_${app.status_changed_at.slice(0, 10)}`;
    if (!sent[initialKey]) {
      const type = app.status === "ll_issued" ? "LL_NUMBER_ISSUED" : app.status === "dl_test_scheduled" ? "DL_TEST_CONFIRMED" : app.status === "ll_matured" ? "LL_MATURED_SELECT_DL_DATE" : "CLASSES_COMPLETED_SELECT_DL_DATE";
      due.push({ key: initialKey, messageType: type });
    }
  }
  if (app.status === "dl_date_selection" && local.hour === 10 && local.minute < 30) {
    const days = daysSince(app.status_changed_at);
    if (days <= Number(config.dl_date_reminders_after ?? 5)) due.push({ key: `dl_dates_${local.date}`, messageType: "CLASSES_COMPLETED_SELECT_DL_DATE", ...(days >= Number(config.dl_date_reminders_after ?? 5) ? { escalateReason: "No DL test date selected after five reminders — customer call required" } : {}) });
  }
  if (app.status === "dl_test_scheduled" && app.dl_test_date) {
    const until = daysUntil(app.dl_test_date);
    if (until === 1 && local.hour === 18 && local.minute < 30) due.push({ key: `dl_confirmation_eve_${local.date}`, messageType: "DL_TEST_REMINDER_1DAY" });
    if (until === 0 && local.hour === 8 && local.minute < 30) due.push({ key: `dl_confirmation_day_${local.date}`, messageType: "DL_TEST_DAY_MORNING" });
  }

  // 5. Scrutiny expired (status set by the combined expiry sweep).
  if (app.status === "scrutiny_expired" && !sent.scrutiny_expired) {
    due.push({
      key: "scrutiny_expired",
      messageType: "LL_SCRUTINY_EXPIRED_REAPPLY",
    });
  }

  // 6. LL expiring within 30 days (before DL test passed).
  const untilExpiry = daysUntil(app.ll_expiry_date);
  const dlTestPassed =
    app.dl_test_passed_achieved === true ||
    [
      "dl_test_passed",
      "dl_number_generated",
      "dl_delivery_pending",
      "dl_not_delivered",
      "dl_delivered",
    ].includes(app.status);
  if (
    !dlTestPassed &&
    untilExpiry !== null &&
    untilExpiry >= 0 &&
    untilExpiry <= 30 &&
    !sent.expiry_30d
  ) {
    due.push({ key: "expiry_30d", messageType: "LL_EXPIRY_WARNING_30DAYS" });
  }

  return due;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const expectedCronSecret = Deno.env.get("LL_PIPELINE_CRON_SECRET");
    if (!expectedCronSecret || req.headers.get("x-ll-cron-secret") !== expectedCronSecret) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const supabase = createClient(
      Deno.env.get("MY_SUPABASE_URL") ?? "",
      Deno.env.get("MY_SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    const { data: automationSetting, error: automationError } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", "ll_pipeline_automation")
      .maybeSingle();
    if (automationError) throw automationError;
    const automation = automationSetting?.value ?? {};
    const customerMessagesEnabled = automation.customer_messages_enabled === true;
    const customerEmailEnabled = automation.customer_email_enabled === true;

    // V1 item 9: promote matured / classes−1 learners before sending nudges,
    // and notify them to pick a DL test date.
    try {
      const { data: promoted, error: promoteError } =
        await supabase.rpc("ll_auto_promote_dl");
      if (promoteError) {
        console.error(
          "[ll-flow-reminders] ll_auto_promote_dl failed:",
          promoteError,
        );
      } else {
        for (const row of promoted ?? []) {
          if (!customerMessagesEnabled) continue;
          const messageType =
            row.to_status === "ll_matured"
              ? "LL_MATURED_SELECT_DL_DATE"
              : row.to_status === "dl_date_selection"
                ? "CLASSES_COMPLETED_SELECT_DL_DATE"
                : null;
          if (!messageType || !row.learner_id) continue;
          try {
            await heltarMessageService.processMessageRequest(messageType, {
              learner_id: row.learner_id,
            });
          } catch (e) {
            console.error(
              "[ll-flow-reminders] promote WhatsApp failed:",
              row.application_id,
              e,
            );
          }
        }
      }
    } catch (e) {
      console.error("[ll-flow-reminders] auto-promote sweep error:", e);
    }

    const { data: applications, error } = await supabase
      .from("ll_applications")
      .select("*, Learner(id, name, phone, email), ll_documents(doc_type,status,rejection_reason)")
      .not("status", "in", "(dl_delivered,closed)");
    if (error) throw error;

    const results: {
      application_id: string;
      key: string;
      success: boolean;
      error?: string;
    }[] = [];

    for (const app of applications ?? []) {
      const learnerForContact = Array.isArray(app.Learner) ? app.Learner[0] : app.Learner;
      if (!learnerForContact?.phone && !learnerForContact?.email) continue;
      if (app.do_not_contact || app.lifecycle_state !== "active") continue;
      const local = indiaNow();
      const callStage = ["payment_received", "docs_link_sent"].includes(app.status)
        ? { key: "ll_form", owner: "Suresh", title: "Call customer to complete LL form" }
        : app.status === "ll_test_enabled"
          ? { key: "ll_test", owner: "Anirban", title: "Call customer about LL test" }
          : null;
      const callAge = daysSince(app.status === "ll_test_enabled" ? (app.scrutiny_approved_date ?? app.status_changed_at) : app.created_at);
      if (automation.manual_call_tasks_enabled !== false && callStage && learnerForContact.phone && [10, 16].includes(local.hour) && local.minute < 30 && callAge >= 0 && callAge <= 2) {
        const taskKey = `manual-call:${app.id}:${callStage.key}:${local.date}:${local.hour}`;
        const { error: claimError } = await supabase.from("ll_notification_log").insert({ application_id: app.id, learner_id: app.learner_id, event_key: taskKey, stage: app.status, channel: "call_task", recipient: learnerForContact.phone ?? null, status: "sent", template_key: callStage.key, metadata: { task_created: true } });
        if (!claimError) {
          const dueAt = new Date(`${local.date}T${String(local.hour).padStart(2, "0")}:00:00+05:30`).toISOString();
          await supabase.from("ll_followup_tasks").insert({ application_id: app.id, learner_id: app.learner_id, task_type: "reminder_call", title: callStage.title, reason: `Reminder call attempt ${callAge + 1} in the ${local.hour === 10 ? "10 am–1 pm" : "4–7 pm"} call window. Record answered, no answer, promised, refused, or other.`, assigned_to: callStage.owner, due_at: dueAt });
        } else if (claimError.code !== "23505") {
          console.error("Could not schedule manual reminder call task", app.id, claimError);
        }
      }
      const due = dueReminders(app, automation);
      if (due.length === 0) continue;

      if (!customerMessagesEnabled && !customerEmailEnabled) {
        for (const reminder of due.filter((item) => item.escalateReason)) {
          const eventKey = `manual-follow-up:${app.id}:${app.status_changed_at}:${reminder.key}`;
          const { error: claimError } = await supabase.from("ll_notification_log").insert({
            application_id: app.id,
            learner_id: app.learner_id,
            event_key: eventKey,
            stage: app.status,
            channel: "internal_email",
            status: "suppressed",
            template_key: reminder.key,
            metadata: { reason: reminder.escalateReason, customer_send_disabled: true },
          });
          if (claimError?.code === "23505") continue;
          if (claimError) throw claimError;
          await supabase.from("ll_followup_tasks").insert({
            application_id: app.id,
            learner_id: app.learner_id,
            task_type: "manual_follow_up",
            title: `Customer follow-up: ${app.status}`,
            reason: reminder.escalateReason,
          });
        }
        continue;
      }

      const sent: Record<string, string> = { ...(app.reminders_sent ?? {}) };
      let escalateReason: string | null = null;

      for (const reminder of due) {
        try {
        const learner = Array.isArray(app.Learner) ? app.Learner[0] : app.Learner;
        const channels: string[] = [];
        const waKey = `${reminder.key}:whatsapp`;
        const emailKey = `${reminder.key}:email`;
        const whatsappRequired = customerMessagesEnabled && !reminder.key.startsWith("stage_entry_");
        if (whatsappRequired && !sent[waKey] && Number(sent[`${waKey}:attempts`] ?? 0) < 2) {
          try {
            await heltarMessageService.processMessageRequest(reminder.messageType, { learner_id: app.learner_id });
            sent[waKey] = new Date().toISOString();
            channels.push("whatsapp");
            await supabase.from("ll_notification_log").upsert({ application_id: app.id, learner_id: app.learner_id, event_key: `${app.id}:${waKey}`, stage: app.status, channel: "whatsapp", recipient: learner?.phone ?? null, status: "sent", template_key: reminder.messageType, sent_at: new Date().toISOString(), updated_at: new Date().toISOString(), attempt_count: Number(sent[`${waKey}:attempts`] ?? 0) + 1 }, { onConflict: "event_key" });
          } catch (sendErr) {
            const attempts = Number(sent[`${waKey}:attempts`] ?? 0) + 1;
            sent[`${waKey}:attempts`] = String(attempts);
            await supabase.from("ll_notification_log").upsert({ application_id: app.id, learner_id: app.learner_id, event_key: `${app.id}:${waKey}`, stage: app.status, channel: "whatsapp", recipient: learner?.phone ?? null, status: "failed", template_key: reminder.messageType, error: (sendErr as Error).message, updated_at: new Date().toISOString(), attempt_count: attempts }, { onConflict: "event_key" });
            throw sendErr;
          }
        }
        if (customerEmailEnabled && learner?.email && !sent[emailKey] && Number(sent[`${emailKey}:attempts`] ?? 0) < 2) {
          const copy = emailCopy(reminder.messageType, app, learner);
          try {
            await sendCustomerEmail(learner.email, copy.subject, copy.body);
            sent[emailKey] = new Date().toISOString();
            channels.push("email");
            await supabase.from("ll_notification_log").upsert({ application_id: app.id, learner_id: app.learner_id, event_key: `${app.id}:${emailKey}`, stage: app.status, channel: "email", recipient: learner.email, status: "sent", template_key: reminder.messageType, subject: copy.subject, sent_at: new Date().toISOString(), updated_at: new Date().toISOString(), attempt_count: Number(sent[`${emailKey}:attempts`] ?? 0) + 1 }, { onConflict: "event_key" });
          } catch (sendErr) {
            const attempts = Number(sent[`${emailKey}:attempts`] ?? 0) + 1;
            sent[`${emailKey}:attempts`] = String(attempts);
            await supabase.from("ll_notification_log").upsert({ application_id: app.id, learner_id: app.learner_id, event_key: `${app.id}:${emailKey}`, stage: app.status, channel: "email", recipient: learner.email, status: "failed", template_key: reminder.messageType, subject: copy.subject, error: (sendErr as Error).message, updated_at: new Date().toISOString(), attempt_count: attempts }, { onConflict: "event_key" });
            throw sendErr;
          }
        }
        if (channels.length) {
          if ((!whatsappRequired || sent[waKey]) && (!customerEmailEnabled || sent[emailKey] || !learner?.email)) sent[reminder.key] = new Date().toISOString();
          for (const k of reminder.supersedes ?? []) {
            sent[k] = `superseded:${new Date().toISOString()}`;
          }
          if (reminder.escalateReason) escalateReason = reminder.escalateReason;

          await supabase.from("ll_pipeline_events").insert({
            application_id: app.id,
            learner_id: app.learner_id,
            event_type: "note",
            actor_name: "System",
            note: `Reminder sent (${channels.join(" + ")}): ${reminder.messageType}`,
            changes: [],
          });

          results.push({
            application_id: app.id,
            key: reminder.key,
            success: true,
          });
        } else if (reminder.escalateReason) {
          escalateReason = reminder.escalateReason;
        }
        } catch (sendErr) {
          console.error(
            `Reminder ${reminder.key} failed for application ${app.id}:`,
            sendErr,
          );
          results.push({
            application_id: app.id,
            key: reminder.key,
            success: false,
            error: (sendErr as Error).message,
          });
        }
      }

      const update: Record<string, unknown> = { reminders_sent: sent };
      if (escalateReason && !app.escalated) {
        update.escalated = true;
        update.escalation_reason = escalateReason;
        await supabase.from("ll_followup_tasks").insert({
          application_id: app.id,
          learner_id: app.learner_id,
          task_type: "reminder_escalation",
          title: `Follow up: ${app.status}`,
          reason: escalateReason,
          assigned_to: app.status === "dl_date_selection" ? "Jaishab" : "Anirban",
        });
        await supabase.from("ll_pipeline_events").insert({
          application_id: app.id,
          learner_id: app.learner_id,
          event_type: "escalation",
          actor_name: "System",
          note: escalateReason,
          changes: [],
        });
      }
      const { error: updateError } = await supabase
        .from("ll_applications")
        .update(update)
        .eq("id", app.id);
      if (updateError) {
        console.error(
          `Failed to record reminders for application ${app.id}:`,
          updateError,
        );
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        scanned: applications?.length ?? 0,
        sent: results.filter((r) => r.success).length,
        failed: results.filter((r) => !r.success).length,
        results,
      }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      },
    );
  } catch (error) {
    console.error("ll-flow-reminders error:", error);
    return new Response(
      JSON.stringify({
        error: (error as Error).message,
        stack: (error as Error).stack,
      }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 500,
      },
    );
  }
});
