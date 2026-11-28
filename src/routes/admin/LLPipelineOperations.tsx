import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, differenceInCalendarDays } from "date-fns";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/use-toast";
import { LL_PHASES, LL_SEGREGATION_ROUTES, llStagePhase } from "@/constants/llPipeline";
import { supabase } from "@/lib/supabaseClient";

const sb = supabase as any;
const DEFAULT_CONFIG = {
  customer_messages_enabled: false,
  customer_email_enabled: false,
  auto_calling_enabled: false,
  internal_alerts_enabled: false,
  daily_report_enabled: false,
  meeting_reminders_enabled: false,
  manual_call_tasks_enabled: true,
  alert_recipients: { to: [], cc: [] },
  daily_report_recipients: [],
  rules_version: "2026-11-19",
  rejected_reminder_days: 7,
  rejected_twice_weekly_weeks: 2,
  rejected_weekly_weeks: 2,
  ll_test_first_phase_daily: 2,
  ll_test_final_phase_daily: 4,
  dl_date_reminders_after: 5,
};

export default function LLPipelineOperations() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [config, setConfig] = useState<any>(DEFAULT_CONFIG);
  const [taskApp, setTaskApp] = useState("");
  const [taskTitle, setTaskTitle] = useState("");
  const [taskReason, setTaskReason] = useState("");
  const [taskOutcomes, setTaskOutcomes] = useState<Record<string, string>>({});
  const [meetingApp, setMeetingApp] = useState("");
  const [meetingTime, setMeetingTime] = useState("");
  const [meetingAssigned, setMeetingAssigned] = useState("");
  const [meetingAssignedEmail, setMeetingAssignedEmail] = useState("");
  const [meetingConductedBy, setMeetingConductedBy] = useState("");
  const [meetingNextSteps, setMeetingNextSteps] = useState("");
  const [meetingDetails, setMeetingDetails] = useState("");

  const apps = useQuery({
    queryKey: ["ll-ops-applications"],
    queryFn: async () => {
      const all: any[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await sb.from("ll_applications")
          .select("id, learner_id, status, status_changed_at, batch_code, escalated, escalation_reason, ll_expiry_date, lifecycle_state, do_not_contact, Learner(id,name,phone,email)")
          .order("updated_at", { ascending: false }).range(from, from + 999);
        if (error) throw error;
        all.push(...(data ?? []));
        if (!data || data.length < 1000) break;
      }
      return all;
    },
  });
  const settings = useQuery({
    queryKey: ["app-setting", "ll_pipeline_automation"],
    queryFn: async () => {
      const { data, error } = await sb.from("app_settings").select("value").eq("key", "ll_pipeline_automation").maybeSingle();
      if (error) throw error;
      return data?.value ?? DEFAULT_CONFIG;
    },
  });
  useEffect(() => { if (settings.data) setConfig({ ...DEFAULT_CONFIG, ...settings.data, alert_recipients: { ...DEFAULT_CONFIG.alert_recipients, ...settings.data.alert_recipients } }); }, [settings.data]);

  const tasks = useQuery({
    queryKey: ["ll-followup-tasks"],
    queryFn: async () => {
      const { data, error } = await sb.from("ll_followup_tasks").select("*, Learner(name, phone)").in("status", ["open", "in_progress"]).order("due_at", { ascending: true, nullsFirst: false });
      if (error) throw error;
      return data ?? [];
    },
  });
  const meetings = useQuery({
    queryKey: ["ll-meetings"],
    queryFn: async () => {
      const { data, error } = await sb.from("ll_meetings").select("*, Learner(name, phone)").order("scheduled_at", { ascending: true }).limit(200);
      if (error) throw error;
      return data ?? [];
    },
  });
  const notifLog = useQuery({
    queryKey: ["ll-notification-log"],
    queryFn: async () => {
      const { data, error } = await sb.from("ll_notification_log").select("*, Learner(name)").order("created_at", { ascending: false }).limit(50);
      if (error) throw error;
      return data ?? [];
    },
  });

  const saveConfig = useMutation({
    mutationFn: async () => {
      const { error } = await sb.from("app_settings").upsert({ key: "ll_pipeline_automation", value: config, description: "LL/DL reminder and report settings" }, { onConflict: "key" });
      if (error) throw error;
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["app-setting", "ll_pipeline_automation"] }); toast({ title: "Automation settings saved" }); },
    onError: (e: Error) => toast({ title: "Could not save settings", description: e.message, variant: "destructive" }),
  });
  const createTask = useMutation({
    mutationFn: async () => {
      const app = apps.data?.find((a: any) => a.id === taskApp);
      if (!app || !taskTitle.trim()) throw new Error("Select an application and enter a task title.");
      const { error } = await sb.from("ll_followup_tasks").insert({ application_id: app.id, learner_id: app.learner_id, task_type: "manual_follow_up", title: taskTitle.trim(), reason: taskReason.trim() || null });
      if (error) throw error;
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["ll-followup-tasks"] }); setTaskTitle(""); setTaskReason(""); toast({ title: "Follow-up task created" }); },
    onError: (e: Error) => toast({ title: "Could not create task", description: e.message, variant: "destructive" }),
  });
  const updateTask = useMutation({
    mutationFn: async ({ id: taskId, status: nextStatus, outcome }: { id: string; status: string; outcome?: string }) => {
      const { error } = await sb.from("ll_followup_tasks").update({ status: nextStatus, outcome: outcome ?? null, completed_at: nextStatus === "done" ? new Date().toISOString() : null, updated_at: new Date().toISOString() }).eq("id", taskId);
      if (error) throw error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["ll-followup-tasks"] }),
  });
  const createMeeting = useMutation({
    mutationFn: async () => {
      const app = apps.data?.find((a: any) => a.id === meetingApp);
      if (!app || !meetingTime) throw new Error("Select an application and meeting time.");
      const { error } = await sb.from("ll_meetings").insert({ application_id: app.id, learner_id: app.learner_id, scheduled_at: new Date(meetingTime).toISOString(), assigned_to: meetingAssigned || null, assigned_to_email: meetingAssignedEmail || null, conducted_by: meetingConductedBy || null, details: meetingDetails || null, next_steps: meetingNextSteps || null });
      if (error) throw error;
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["ll-meetings"] }); setMeetingTime(""); setMeetingAssigned(""); setMeetingAssignedEmail(""); setMeetingConductedBy(""); setMeetingDetails(""); setMeetingNextSteps(""); toast({ title: "Meeting scheduled" }); },
    onError: (e: Error) => toast({ title: "Could not schedule meeting", description: e.message, variant: "destructive" }),
  });
  const updateMeeting = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: string }) => {
      const { error } = await sb.from("ll_meetings").update({ status, missed_at: status === "missed" ? new Date().toISOString() : null, updated_at: new Date().toISOString() }).eq("id", id);
      if (error) throw error;
      if (status === "missed") {
        const meeting = meetings.data?.find((m: any) => m.id === id);
        if (meeting) await sb.from("ll_followup_tasks").insert({ application_id: meeting.application_id, learner_id: meeting.learner_id, task_type: "missed_meeting", title: "Follow up after missed meeting", reason: `Meeting scheduled for ${meeting.scheduled_at} was missed. ${meeting.next_steps ?? "Reschedule and record the outcome."}`, assigned_to: meeting.assigned_to });
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["ll-meetings"] }),
  });

  const rows = apps.data ?? [];
  const stalled = rows.filter((a: any) => a.lifecycle_state === "active" && !a.do_not_contact && differenceInCalendarDays(new Date(), new Date(a.status_changed_at)) >= 4 && !["dl_delivered", "closed"].includes(a.status));
  const overdueLL = rows.filter((a: any) => a.lifecycle_state === "active" && !a.do_not_contact && a.ll_expiry_date && new Date(a.ll_expiry_date) < new Date() && !["dl_delivered", "closed"].includes(a.status));
  const phaseCounts = LL_PHASES.map((phase) => ({ ...phase, count: rows.filter((a: any) => llStagePhase(a.status) === phase.key).length }));
  const routeCounts = [...LL_SEGREGATION_ROUTES.map((route) => ({ label: `${route.code} — ${route.name}`, count: rows.filter((a: any) => a.batch_code === route.code).length })), { label: "Unassigned", count: rows.filter((a: any) => !a.batch_code).length }];
  const setFlag = (key: string, value: boolean) => setConfig((v: any) => ({ ...v, [key]: value }));
  const setEmailList = (key: string, value: string) => setConfig((v: any) => ({ ...v, [key]: value.split(",").map((s) => s.trim()).filter(Boolean) }));

  return <div className="mx-auto max-w-7xl space-y-5 p-4">
    <div className="flex items-center justify-between"><div><h1 className="text-2xl font-bold">LL/DL Operations</h1><p className="text-sm text-muted-foreground">Daily pipeline visibility, follow-ups, meetings, and automation controls.</p></div><Button variant="outline" onClick={() => navigate("/admin/ll-pipeline")}>Back to pipeline</Button></div>

    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {[["Active applications", rows.filter((a: any) => !["dl_delivered", "closed"].includes(a.status)).length], ["Escalated", rows.filter((a: any) => a.escalated).length], ["Stalled 4+ days", stalled.length], ["LL expired", overdueLL.length]].map(([label, count]) => <Card key={label}><CardHeader className="pb-2"><CardTitle className="text-sm font-medium">{label}</CardTitle></CardHeader><CardContent className="text-2xl font-semibold">{apps.isLoading ? "…" : count}</CardContent></Card>)}
    </div>

    <div className="grid gap-4 lg:grid-cols-2">
      <Card><CardHeader><CardTitle>Applications by pipeline phase</CardTitle></CardHeader><CardContent className="space-y-2">{phaseCounts.map((phase) => <div key={phase.key} className="flex justify-between border-b py-1 text-sm"><span>{phase.label}</span><b>{phase.count}</b></div>)}</CardContent></Card>
      <Card><CardHeader><CardTitle>Applications by RTO route</CardTitle></CardHeader><CardContent className="space-y-2">{routeCounts.map((route) => <div key={route.label} className="flex justify-between border-b py-1 text-sm"><span>{route.label}</span><b>{route.count}</b></div>)}</CardContent></Card>
    </div>

    <Card><CardHeader><CardTitle>4-day stagnation alerts</CardTitle></CardHeader><CardContent className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left"><th className="p-2">Customer</th><th>Phone</th><th>Stage</th><th>Entered</th><th>Days pending</th><th>Priority</th></tr></thead><tbody>{stalled.map((a: any) => <tr key={a.id} className="border-b"><td className="p-2">{a.Learner?.name ?? a.learner_id}</td><td>{a.Learner?.phone ?? "—"}</td><td>{a.status}</td><td>{format(new Date(a.status_changed_at), "dd MMM yyyy")}</td><td>{differenceInCalendarDays(new Date(), new Date(a.status_changed_at))}</td><td>{["payment_received", "docs_link_sent", "ll_test_enabled", "ll_approval_pending"].includes(a.status) ? "Critical" : "Monitor"}</td></tr>)}{!stalled.length && <tr><td colSpan={6} className="p-4 text-center text-muted-foreground">No applications have been in the same stage for four days.</td></tr>}</tbody></table></CardContent></Card>

    <div className="grid gap-4 lg:grid-cols-2">
      <Card><CardHeader><CardTitle>Create follow-up task</CardTitle></CardHeader><CardContent className="space-y-3"><div><Label>Customer application</Label><select className="mt-1 w-full rounded-md border bg-background p-2" value={taskApp} onChange={(e) => setTaskApp(e.target.value)}><option value="">Select customer</option>{rows.map((a: any) => <option key={a.id} value={a.id}>{a.Learner?.name ?? a.learner_id} · {a.status}</option>)}</select></div><div><Label>Task</Label><Input value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} placeholder="Call customer to help select a DL date" /></div><div><Label>Reason / next step</Label><Textarea value={taskReason} onChange={(e) => setTaskReason(e.target.value)} /></div><Button disabled={createTask.isPending} onClick={() => createTask.mutate()}>Create task</Button></CardContent></Card>
      <Card><CardHeader><CardTitle>Schedule a meeting</CardTitle></CardHeader><CardContent className="space-y-3"><div><Label>Customer application</Label><select className="mt-1 w-full rounded-md border bg-background p-2" value={meetingApp} onChange={(e) => setMeetingApp(e.target.value)}><option value="">Select customer</option>{rows.map((a: any) => <option key={a.id} value={a.id}>{a.Learner?.name ?? a.learner_id} · {a.status}</option>)}</select></div><div><Label>Date and time</Label><Input type="datetime-local" value={meetingTime} onChange={(e) => setMeetingTime(e.target.value)} /></div><div><Label>Assigned team member</Label><Input value={meetingAssigned} onChange={(e) => setMeetingAssigned(e.target.value)} /></div><div><Label>Assigned team email (for reminders)</Label><Input type="email" value={meetingAssignedEmail} onChange={(e) => setMeetingAssignedEmail(e.target.value)} /></div><div><Label>Meeting details</Label><Textarea value={meetingDetails} onChange={(e) => setMeetingDetails(e.target.value)} /></div><div><Label>Meeting conducted by (if known)</Label><Input value={meetingConductedBy} onChange={(e) => setMeetingConductedBy(e.target.value)} /></div><div><Label>Next steps</Label><Textarea value={meetingNextSteps} onChange={(e) => setMeetingNextSteps(e.target.value)} /></div><Button disabled={createMeeting.isPending} onClick={() => createMeeting.mutate()}>Schedule meeting</Button></CardContent></Card>
    </div>

    <div className="grid gap-4 lg:grid-cols-2">
      <Card><CardHeader><CardTitle>Open follow-up tasks</CardTitle></CardHeader><CardContent className="space-y-2">{tasks.data?.map((t: any) => <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-2 text-sm"><span><b>{t.Learner?.name ?? "Customer"}</b> · {t.title}<span className="block text-muted-foreground">{t.reason}</span></span><div className="flex gap-2"><select aria-label="Call outcome" className="rounded-md border bg-background px-2 text-xs" value={taskOutcomes[t.id] ?? ""} onChange={(e) => setTaskOutcomes((v) => ({ ...v, [t.id]: e.target.value }))}><option value="">Outcome</option>{["answered", "no_answer", "promised", "refused", "other"].map((o) => <option key={o} value={o}>{o.replaceAll("_", " ")}</option>)}</select><Button size="sm" variant="outline" onClick={() => updateTask.mutate({ id: t.id, status: "done", outcome: taskOutcomes[t.id] })}>Mark done</Button></div></div>)}{!tasks.data?.length && <p className="text-sm text-muted-foreground">No open tasks.</p>}</CardContent></Card>
      <Card><CardHeader><CardTitle>Meetings</CardTitle></CardHeader><CardContent className="space-y-2">{meetings.data?.map((m: any) => <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-2 text-sm"><span><b>{m.Learner?.name ?? "Customer"}</b> · {format(new Date(m.scheduled_at), "dd MMM yyyy, HH:mm")} · {m.status}<span className="block text-muted-foreground">Assigned: {m.assigned_to ?? "Unassigned"} · Conducted by: {m.conducted_by ?? "—"}<br />{m.details ?? "No details"} · Next: {m.next_steps ?? "—"}{m.missed_at ? ` · Missed at ${format(new Date(m.missed_at), "dd MMM HH:mm")}` : ""}</span></span>{m.status === "scheduled" && <div className="flex gap-1"><Button size="sm" variant="outline" onClick={() => updateMeeting.mutate({ id: m.id, status: "completed" })}>Complete</Button><Button size="sm" variant="outline" onClick={() => updateMeeting.mutate({ id: m.id, status: "missed" })}>Missed</Button></div>}</div>)}{!meetings.data?.length && <p className="text-sm text-muted-foreground">No meetings scheduled.</p>}</CardContent></Card>
    </div>

    <Card><CardHeader><CardTitle>Automation and recipient settings</CardTitle></CardHeader><CardContent className="space-y-4"><p className="rounded bg-amber-50 p-3 text-sm text-amber-900">Customer messages, emails, and dialing default to off. Manual call tasks are internal work items. Only enable external contact after message rules, recipient details, and call scripts are approved.</p><div className="grid gap-3 sm:grid-cols-2">{[["customer_messages_enabled", "Customer WhatsApp/SMS reminders"], ["customer_email_enabled", "Customer reminder emails"], ["meeting_reminders_enabled", "Meeting reminder emails"], ["manual_call_tasks_enabled", "Create manual LL reminder call tasks"], ["internal_alerts_enabled", "Internal 4-day alert emails"], ["daily_report_enabled", "Daily email report"], ["auto_calling_enabled", "Automated dialing (requires approved script/provider)"]].map(([key, label]) => <label key={key} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!config[key]} disabled={key === "auto_calling_enabled"} onChange={(e) => setFlag(key, e.target.checked)} />{label}</label>)}</div><div className="grid gap-3 sm:grid-cols-2"><div><Label>Internal alert To (comma-separated)</Label><Input value={config.alert_recipients?.to?.join(", ") ?? ""} onChange={(e) => setConfig((v: any) => ({ ...v, alert_recipients: { ...v.alert_recipients, to: e.target.value.split(",").map((x: string) => x.trim()).filter(Boolean) } }))} placeholder="Add approved email addresses" /></div><div><Label>Internal alert CC</Label><Input value={config.alert_recipients?.cc?.join(", ") ?? ""} onChange={(e) => setConfig((v: any) => ({ ...v, alert_recipients: { ...v.alert_recipients, cc: e.target.value.split(",").map((x: string) => x.trim()).filter(Boolean) } }))} placeholder="Add approved email addresses" /></div><div className="sm:col-span-2"><Label>Daily report recipients</Label><Input value={config.daily_report_recipients?.join(", ") ?? ""} onChange={(e) => setEmailList("daily_report_recipients", e.target.value)} placeholder="Add approved email addresses" /></div></div><Button disabled={saveConfig.isPending} onClick={() => saveConfig.mutate()}>Save settings</Button></CardContent></Card>

    <Card><CardHeader><CardTitle>Recent notification delivery log</CardTitle></CardHeader><CardContent className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left"><th className="p-2">Customer</th><th>Stage</th><th>Channel</th><th>Template</th><th>Status</th><th>When</th></tr></thead><tbody>{notifLog.data?.map((n: any) => <tr key={n.id} className="border-b"><td className="p-2">{n.Learner?.name ?? n.learner_id}</td><td>{n.stage}</td><td>{n.channel}</td><td>{n.template_key ?? "—"}</td><td>{n.status}{n.error ? ` · ${n.error}` : ""}</td><td>{format(new Date(n.created_at), "dd MMM HH:mm")}</td></tr>)}{!notifLog.data?.length && <tr><td colSpan={6} className="p-4 text-center text-muted-foreground">No notification attempts recorded yet.</td></tr>}</tbody></table></CardContent></Card>
  </div>;
}
