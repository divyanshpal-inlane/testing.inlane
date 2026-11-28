import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-ll-cron-secret",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

async function sendMail(to: string, cc: string[], subject: string, html: string) {
  const client = new SMTPClient({ connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: Deno.env.get("SMTP_USERNAME"), password: Deno.env.get("SMTP_PASSWORD") } } });
  try {
    await client.send({ from: Deno.env.get("SMTP_FROM"), to, cc: cc.length ? cc : undefined, subject, html });
  } finally { await client.close(); }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const expected = Deno.env.get("LL_PIPELINE_CRON_SECRET");
    if (!expected || req.headers.get("x-ll-cron-secret") !== expected) return json({ error: "Unauthorized" }, 401);

    const url = Deno.env.get("MY_SUPABASE_URL") ?? "";
    const key = Deno.env.get("MY_SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const supabase = createClient(url, key);
    const { data: setting, error: settingError } = await supabase.from("app_settings").select("value").eq("key", "ll_pipeline_automation").maybeSingle();
    if (settingError) throw settingError;
    const config = setting?.value ?? {};
    const { data: apps, error } = await supabase.from("ll_applications").select("id, learner_id, status, status_changed_at, created_at, batch_code, escalated, escalation_reason, ll_expiry_date, lifecycle_state, do_not_contact, Learner(name, phone, email)").not("status", "in", "(dl_delivered,closed)").order("status_changed_at", { ascending: true });
    if (error) throw error;

    const now = new Date();
    const results: { kind: string; application_id: string; status: string }[] = [];
    const phases = new Map<string, any[]>();
    for (const app of apps ?? []) phases.set(app.status, [...(phases.get(app.status) ?? []), app]);
    const priority = new Set(["payment_received", "docs_link_sent", "docs_submitted", "docs_under_review", "ll_test_enabled", "ll_approval_pending"]);
    const to = (config.alert_recipients?.to ?? []).filter((x: unknown): x is string => typeof x === "string" && x.includes("@"));
    const cc = (config.alert_recipients?.cc ?? []).filter((x: unknown): x is string => typeof x === "string" && x.includes("@"));
    const reportTo = (config.daily_report_recipients ?? []).filter((x: unknown): x is string => typeof x === "string" && x.includes("@"));

    if (config.internal_alerts_enabled && to.length) {
      for (const app of apps ?? []) {
        const entered = new Date(app.status_changed_at);
        const days = Math.floor((now.getTime() - entered.getTime()) / 86400000);
        if (days < 4 || !priority.has(app.status) || app.lifecycle_state !== "active") continue;
        const eventKey = `stagnation:${app.id}:${app.status_changed_at}`;
        const { error: claimError } = await supabase.from("ll_notification_log").insert({ application_id: app.id, learner_id: app.learner_id, event_key: eventKey, stage: app.status, channel: "internal_email", recipient: to.join(","), status: "pending", template_key: "ll_stagnation_4d", metadata: { days_pending: days, cc } });
        if (claimError?.code === "23505") continue;
        if (claimError) throw claimError;
        const learner = Array.isArray(app.Learner) ? app.Learner[0] : app.Learner;
        const subject = `LL/DL pipeline stalled ${days} days: ${learner?.name ?? app.learner_id}`;
        const html = `<h2>4-day LL/DL phase stagnation</h2><p><b>Customer:</b> ${escapeHtml(learner?.name)}</p><p><b>CX ID:</b> ${escapeHtml(app.learner_id)}</p><p><b>Mobile:</b> ${escapeHtml(learner?.phone)}</p><p><b>Current stage / phase:</b> ${escapeHtml(app.status)}</p><p><b>Entered:</b> ${escapeHtml(entered.toISOString())}</p><p><b>Days pending:</b> ${days}</p><p>Open the LL/DL pipeline to record the next action.</p>`;
        try {
          for (const recipient of to) await sendMail(recipient, cc, subject, html);
          await supabase.from("ll_notification_log").update({ status: "sent", sent_at: now.toISOString(), updated_at: now.toISOString(), attempt_count: 1 }).eq("event_key", eventKey);
          await supabase.from("ll_followup_tasks").insert({ application_id: app.id, learner_id: app.learner_id, task_type: "stagnation_alert", title: `Follow up: ${app.status} pending ${days} days`, reason: app.escalation_reason ?? "No stage movement for four days", assigned_to: "Anirban" });
          results.push({ kind: "stagnation", application_id: app.id, status: "sent" });
        } catch (e) {
          await supabase.from("ll_notification_log").update({ status: "failed", error: (e as Error).message, attempt_count: 1, updated_at: now.toISOString() }).eq("event_key", eventKey);
          results.push({ kind: "stagnation", application_id: app.id, status: "failed" });
        }
      }
    }

    if (config.internal_alerts_enabled && to.length) {
      for (const app of apps ?? []) {
        if (!app.ll_expiry_date || app.lifecycle_state !== "active" || app.do_not_contact || new Date(`${app.ll_expiry_date}T23:59:59Z`) > now) continue;
        const eventKey = `ll-expired:${app.id}:${app.ll_expiry_date}:${now.toISOString().slice(0, 10)}`;
        const { error: claimError } = await supabase.from("ll_notification_log").insert({ application_id: app.id, learner_id: app.learner_id, event_key: eventKey, stage: app.status, channel: "internal_email", recipient: to.join(","), status: "pending", template_key: "ll_expired_daily", metadata: { expiry_date: app.ll_expiry_date, cc } });
        if (claimError?.code === "23505") continue;
        if (claimError) throw claimError;
        const learner = Array.isArray(app.Learner) ? app.Learner[0] : app.Learner;
        try {
          for (const recipient of to) await sendMail(recipient, cc, `Expired LL: ${learner?.name ?? app.learner_id}`, `<h2>LL expiry follow-up</h2><p>${escapeHtml(learner?.name)} (${escapeHtml(learner?.phone)})</p><p>LL expired: ${escapeHtml(app.ll_expiry_date)}</p><p>Current stage: ${escapeHtml(app.status)}</p>`);
          await supabase.from("ll_notification_log").update({ status: "sent", sent_at: now.toISOString(), updated_at: now.toISOString(), attempt_count: 1 }).eq("event_key", eventKey);
          results.push({ kind: "ll_expiry", application_id: app.id, status: "sent" });
        } catch (e) {
          await supabase.from("ll_notification_log").update({ status: "failed", error: (e as Error).message, attempt_count: 1, updated_at: now.toISOString() }).eq("event_key", eventKey);
          results.push({ kind: "ll_expiry", application_id: app.id, status: "failed" });
        }
      }
    }

    if (config.meeting_reminders_enabled) {
      const limit = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
      const { data: upcoming, error: meetingError } = await supabase
        .from("ll_meetings")
        .select("id, application_id, learner_id, scheduled_at, details, assigned_to, assigned_to_email, Learner(name,email), ll_applications(lifecycle_state,do_not_contact)")
        .eq("status", "scheduled")
        .gte("scheduled_at", now.toISOString())
        .lte("scheduled_at", limit);
      if (meetingError) throw meetingError;
      for (const meeting of upcoming ?? []) {
        const learner = Array.isArray(meeting.Learner) ? meeting.Learner[0] : meeting.Learner;
        const application = Array.isArray(meeting.ll_applications) ? meeting.ll_applications[0] : meeting.ll_applications;
        const customerContactAllowed = application?.lifecycle_state === "active" && !application?.do_not_contact;
        const recipients = [
          ...(customerContactAllowed && typeof learner?.email === "string" ? [{ email: learner.email, channel: "email" }] : []),
          ...(typeof meeting.assigned_to_email === "string" ? [{ email: meeting.assigned_to_email, channel: "internal_email" }] : []),
        ];
        for (const recipient of recipients) {
          const eventKey = `meeting-reminder:${meeting.id}:${recipient.channel}`;
          const { error: claimError } = await supabase.from("ll_notification_log").insert({ application_id: meeting.application_id, learner_id: meeting.learner_id, event_key: eventKey, stage: "meeting", channel: recipient.channel, recipient: recipient.email, status: "pending", template_key: "meeting_24h" });
          if (claimError?.code === "23505") continue;
          if (claimError) throw claimError;
          const who = recipient.channel === "email" ? `Hi ${learner?.name ?? "there"},` : `Hi ${meeting.assigned_to ?? "team"},`;
          const html = `<p>${escapeHtml(who)}</p><p>Reminder: LL/DL meeting scheduled for ${escapeHtml(new Date(meeting.scheduled_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }))}.</p><p>${escapeHtml(meeting.details ?? "")}</p><p>Open the admin LL/DL Operations page to review or update the meeting.</p>`;
          try {
            await sendMail(recipient.email, [], "LL/DL meeting reminder", html);
            await supabase.from("ll_notification_log").update({ status: "sent", sent_at: now.toISOString(), updated_at: now.toISOString(), attempt_count: 1 }).eq("event_key", eventKey);
          } catch (e) {
            await supabase.from("ll_notification_log").update({ status: "failed", error: (e as Error).message, updated_at: now.toISOString(), attempt_count: 1 }).eq("event_key", eventKey);
          }
        }
      }
    }

    if (config.daily_report_enabled && reportTo.length) {
      const reportKey = `daily-report:${now.toISOString().slice(0, 10)}`;
      const { error: runError } = await supabase.from("ll_automation_runs").insert({ run_key: reportKey, run_type: "daily_report", status: "pending" });
      if (runError?.code === "23505") return json({ success: true, scanned: apps?.length ?? 0, results, report: "already_sent_today" });
      if (runError) throw runError;
      const stageRows = [...phases.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([stage, items]) => `<tr><td>${escapeHtml(stage)}</td><td>${items.length}</td><td>${items.filter((x) => x.escalated).length}</td></tr>`).join("");
      const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
      const { data: events, error: eventsError } = await supabase.from("ll_pipeline_events").select("application_id, from_status, to_status, actor_name, note, created_at").gte("created_at", since).order("created_at", { ascending: false }).limit(1000);
      if (eventsError) throw eventsError;
      const movementRows = (events ?? []).map((event) => {
        const app = (apps ?? []).find((row) => row.id === event.application_id);
        const learner = Array.isArray(app?.Learner) ? app?.Learner[0] : app?.Learner;
        return `<tr><td>${escapeHtml(learner?.name ?? app?.learner_id)}</td><td>${escapeHtml(event.from_status ?? "—")} → ${escapeHtml(event.to_status ?? "—")}</td><td>${escapeHtml(event.actor_name ?? "System")}</td><td>${escapeHtml(event.note ?? "")}</td><td>${escapeHtml(event.created_at)}</td></tr>`;
      }).join("");
      const customerRows = (apps ?? []).map((app) => {
        const learner = Array.isArray(app.Learner) ? app.Learner[0] : app.Learner;
        return `<tr><td>${escapeHtml(learner?.name ?? app.learner_id)}</td><td>${escapeHtml(learner?.phone ?? "")}</td><td>${escapeHtml(app.status)}</td><td>${app.escalated ? escapeHtml(app.escalation_reason ?? "Yes") : "No"}</td><td>${escapeHtml(app.status_changed_at)}</td></tr>`;
      }).join("");
      const subject = `Daily LL/DL pipeline report — ${now.toISOString().slice(0, 10)}`;
      const html = `<h2>Daily LL/DL pipeline report</h2><p>Active applications: ${(apps ?? []).length}</p><h3>Stage totals</h3><table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>Stage</th><th>Customers</th><th>Escalated</th></tr></thead><tbody>${stageRows}</tbody></table><h3>Customer-wise progress</h3><table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>Customer</th><th>Mobile</th><th>Current stage</th><th>Escalation</th><th>Stage entered</th></tr></thead><tbody>${customerRows}</tbody></table><h3>Stage movement in the last 24 hours</h3><table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>Customer</th><th>Movement</th><th>Changed by</th><th>Note</th><th>Time</th></tr></thead><tbody>${movementRows || "<tr><td colspan='5'>No stage movements.</td></tr>"}</tbody></table><p>Generated ${escapeHtml(now.toISOString())}</p>`;
      try {
        for (const recipient of reportTo) await sendMail(recipient, [], subject, html);
        await supabase.from("ll_automation_runs").update({ status: "sent", completed_at: now.toISOString() }).eq("run_key", reportKey);
        results.push({ kind: "daily_report", application_id: "", status: "sent" });
      } catch (e) {
        await supabase.from("ll_automation_runs").update({ status: "failed", error: (e as Error).message, completed_at: now.toISOString() }).eq("run_key", reportKey);
        throw e;
      }
    }

    return json({ success: true, scanned: apps?.length ?? 0, results });
  } catch (e) {
    console.error("ll-pipeline-automation failed", e);
    return json({ error: (e as Error).message }, 500);
  }
});
