import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  CheckCircle2,
  Clock3,
  Loader2,
  MailCheck,
  MailX,
  RefreshCw,
  Send,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/components/ui/use-toast";
import { supabase } from "@/lib/supabaseClient";
import { useCurrentAdmin } from "@/queries/adminPermissions";

const ALERT_SCENARIOS = [
  {
    id: "lesson_reminder_15m",
    title: "15-minute lesson reminder",
    description: "Upcoming lesson details, instructor, pickup, and admin link.",
  },
  {
    id: "lesson_assignment_issue_15m",
    title: "Instructor assignment or contact missing",
    description: "No assigned instructor, email address, or phone number.",
  },
  {
    id: "lesson_start_missing_3m",
    title: "Start OTP missing at 3 minutes",
    description: "Booked lesson after the short start grace period.",
  },
  {
    id: "lesson_start_missing_5m",
    title: "Start OTP missing at 5 minutes",
    description: "Escalated late-start notification.",
  },
  {
    id: "lesson_start_missing_15m",
    title: "Start OTP missing at 15 minutes",
    description: "Booked lesson still has no start OTP 15 minutes after start.",
  },
  {
    id: "lesson_start_escalation_10m",
    title: "Start OTP missing at 10 minutes",
    description: "Includes whether a start GPS point is available.",
  },
  {
    id: "lesson_start_location_missing_10m",
    title: "No start GPS point at 10 minutes",
    description: "Booked lesson has no start location record.",
  },
  {
    id: "lesson_location_missing_10m",
    title: "Ongoing lesson location unavailable",
    description: "No start point or no pickup coordinates to compare.",
  },
  {
    id: "lesson_location_far_10m",
    title: "Start GPS point is far from pickup",
    description: "Includes approximate distance and capture time.",
  },
  {
    id: "lesson_start_late_5m",
    title: "Lesson started late",
    description: "Includes actual OTP start time and delay.",
  },
  {
    id: "lesson_tracking_stalled_5m",
    title: "GPS tracking stopped",
    description: "No recent tracking point for at least 5 minutes.",
  },
  {
    id: "lesson_end_missing_5m",
    title: "No end OTP after scheduled end",
    description: "Lesson remains ongoing 5 minutes past its end time.",
  },
  {
    id: "lesson_ended_early",
    title: "Lesson ended unusually early",
    description: "Recorded duration is at least 15 minutes short.",
  },
  {
    id: "lesson_completed_without_otp",
    title: "Completed without OTP timestamps",
    description: "Manual completion is flagged for review.",
  },
  {
    id: "lesson_still_not_started_end",
    title: "Still booked after scheduled end",
    description: "Lesson never received its start OTP.",
  },
  {
    id: "lesson_changed_after_reminder",
    title: "Cancelled or changed after reminder",
    description: "Shows the previous and current schedule details.",
  },
  {
    id: "email_delivery_retry_test",
    title: "Email delivery retry handling",
    description: "Simulates two transient failures, then sends on attempt 3.",
  },
] as const;

type ScenarioId = (typeof ALERT_SCENARIOS)[number]["id"];
type LiveAlertType = Exclude<ScenarioId, "email_delivery_retry_test">;

const DEFAULT_ENABLED_ALERT_TYPES: LiveAlertType[] = [
  "lesson_start_missing_15m",
  "lesson_ended_early",
  "lesson_completed_without_otp",
  "lesson_changed_after_reminder",
];

interface AlertTestRun {
  id: string;
  scenario: ScenarioId;
  recipient: string;
  status: "sending" | "sent" | "failed";
  attempts: number;
  note: string | null;
  error: string | null;
  subject: string | null;
  created_at: string;
  completed_at: string | null;
}

export default function LessonAlertDashboard() {
  const { data: admin, isLoading: adminLoading } = useCurrentAdmin();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const alertSettingsQuery = useQuery({
    queryKey: ["lesson-alert-settings"],
    enabled: Boolean(admin?.is_admin || admin?.is_super_admin),
    queryFn: async (): Promise<LiveAlertType[]> => {
      const { data, error } = await supabase.functions.invoke("lesson-alerts", {
        body: { action: "get_settings" },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return (data?.enabledAlertTypes ??
        DEFAULT_ENABLED_ALERT_TYPES) as LiveAlertType[];
    },
  });

  const updateAlertSettingsMutation = useMutation({
    mutationFn: async (enabledAlertTypes: LiveAlertType[]) => {
      const { data, error } = await supabase.functions.invoke("lesson-alerts", {
        body: { action: "update_settings", enabledAlertTypes },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return data.enabledAlertTypes as LiveAlertType[];
    },
    onSuccess: (enabledAlertTypes) => {
      queryClient.setQueryData(["lesson-alert-settings"], enabledAlertTypes);
      toast({
        title: "Alert settings saved",
        description: "The new selection applies to the next alert run.",
      });
    },
    onError: (error) => {
      toast({
        title: "Could not save alert settings",
        description:
          error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
      queryClient.invalidateQueries({ queryKey: ["lesson-alert-settings"] });
    },
  });

  const historyQuery = useQuery({
    queryKey: ["lesson-alert-test-history"],
    enabled: Boolean(admin?.is_admin || admin?.is_super_admin),
    queryFn: async (): Promise<AlertTestRun[]> => {
      const { data, error } = await supabase.functions.invoke("lesson-alerts", {
        body: { action: "history" },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return (data?.runs ?? []) as AlertTestRun[];
    },
  });

  const testMutation = useMutation({
    mutationFn: async (scenario: ScenarioId) => {
      const { data, error } = await supabase.functions.invoke("lesson-alerts", {
        body: { action: "test", scenario },
      });
      if (error) throw error;
      if (!data?.ok) throw new Error(data?.error || "Test email failed");
      return data as {
        scenario: ScenarioId;
        recipient: string;
        attempts: number;
        note: string | null;
      };
    },
    onSuccess: (result) => {
      toast({
        title: "Test email sent",
        description: `${result.scenario} → ${result.recipient}${result.note ? ` · ${result.note}` : ""}`,
      });
      queryClient.invalidateQueries({
        queryKey: ["lesson-alert-test-history"],
      });
    },
    onError: (error) => {
      toast({
        title: "Alert test failed",
        description:
          error instanceof Error ? error.message : "Email send failed",
        variant: "destructive",
      });
      queryClient.invalidateQueries({
        queryKey: ["lesson-alert-test-history"],
      });
    },
  });

  if (adminLoading) {
    return (
      <div className="flex min-h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!admin?.is_admin && !admin?.is_super_admin) {
    return (
      <div className="mx-auto max-w-3xl p-6">
        <Card>
          <CardHeader>
            <CardTitle>Admin access required</CardTitle>
            <CardDescription>
              Sign in with an active InLane admin account to run alert tests.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild variant="outline">
              <Link to="/admin">Return to admin home</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const latestByScenario = new Map<ScenarioId, AlertTestRun>();
  for (const run of historyQuery.data ?? []) {
    if (!latestByScenario.has(run.scenario))
      latestByScenario.set(run.scenario, run);
  }
  const enabledAlertTypes =
    alertSettingsQuery.data ?? DEFAULT_ENABLED_ALERT_TYPES;

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-2">
          <Button asChild size="sm" variant="ghost" className="-ml-3">
            <Link to="/admin">
              <ArrowLeft className="mr-2 h-4 w-4" /> Admin home
            </Link>
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <MailCheck className="h-6 w-6 text-emerald-600" />
              <h1 className="text-2xl font-bold">
                Lesson Alert Test Dashboard
              </h1>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Exercise each alert template and delivery path using simulated
              lesson data.
            </p>
          </div>
        </div>
        <Button
          variant="outline"
          onClick={() => historyQuery.refetch()}
          disabled={historyQuery.isFetching}
        >
          {historyQuery.isFetching ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="mr-2 h-4 w-4" />
          )}
          Refresh results
        </Button>
      </div>

      <Card className="border-emerald-200 bg-emerald-50/50">
        <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div>
            <div className="text-sm font-semibold">Test recipient</div>
            <div className="text-sm text-muted-foreground">
              Laneschool@inlane.in
            </div>
          </div>
          <Badge
            variant="outline"
            className="border-amber-300 bg-amber-50 text-amber-800"
          >
            Test sends real email
          </Badge>
        </CardContent>
        <CardContent className="border-t border-emerald-200 px-4 py-3 text-sm text-muted-foreground">
          Each button sends one email marked <strong>[TEST]</strong>. The lesson
          and instructor data are synthetic; no real schedule is changed. The
          retry test simulates two failed attempts and then sends one email on
          attempt three.
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Live alert email settings</CardTitle>
          <CardDescription>
            Select which operational alerts are emailed. Changes save
            automatically and apply on the next scheduled alert run.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {alertSettingsQuery.error && (
            <p className="text-sm text-red-700">
              Could not load alert settings: {alertSettingsQuery.error.message}
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {ALERT_SCENARIOS.filter(
              (scenario) => scenario.id !== "email_delivery_retry_test",
            ).map((scenario) => {
              const alertType = scenario.id as LiveAlertType;
              return (
                <div
                  key={scenario.id}
                  className="flex cursor-pointer items-start gap-3 rounded-md border p-3"
                >
                  <Checkbox
                    id={`alert-setting-${scenario.id}`}
                    aria-label={scenario.title}
                    checked={enabledAlertTypes.includes(alertType)}
                    disabled={
                      alertSettingsQuery.isLoading ||
                      Boolean(alertSettingsQuery.error) ||
                      updateAlertSettingsMutation.isPending
                    }
                    onCheckedChange={(checked) => {
                      const next = new Set(enabledAlertTypes);
                      if (checked) next.add(alertType);
                      else next.delete(alertType);
                      updateAlertSettingsMutation.mutate([...next]);
                    }}
                  />
                  <span>
                    <span className="block text-sm font-medium">
                      {scenario.title}
                    </span>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      {scenario.description}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
          <p className="text-xs text-muted-foreground">
            Manual test emails below are sent only when you click a test button;
            they do not change the live alert selection.
          </p>
        </CardContent>
      </Card>

      {historyQuery.error && (
        <Card className="border-red-200">
          <CardContent className="p-4 text-sm text-red-700">
            Could not load test history: {historyQuery.error.message}
          </CardContent>
        </Card>
      )}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {ALERT_SCENARIOS.map((scenario) => {
          const latest = latestByScenario.get(scenario.id);
          const isSending =
            testMutation.isPending && testMutation.variables === scenario.id;
          return (
            <Card key={scenario.id} className="flex flex-col">
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <CardTitle className="text-base">
                      {scenario.title}
                    </CardTitle>
                    <CardDescription className="mt-1">
                      {scenario.description}
                    </CardDescription>
                  </div>
                  {latest?.status === "sent" ? (
                    <Badge className="shrink-0 bg-emerald-100 text-emerald-800">
                      <CheckCircle2 className="mr-1 h-3 w-3" /> Sent
                    </Badge>
                  ) : latest?.status === "failed" ? (
                    <Badge variant="destructive" className="shrink-0">
                      <MailX className="mr-1 h-3 w-3" /> Failed
                    </Badge>
                  ) : latest?.status === "sending" ? (
                    <Badge variant="outline" className="shrink-0">
                      <Clock3 className="mr-1 h-3 w-3" /> Sending
                    </Badge>
                  ) : null}
                </div>
              </CardHeader>
              <CardContent className="mt-auto space-y-3">
                {latest && (
                  <div className="text-xs text-muted-foreground">
                    Last run: {new Date(latest.created_at).toLocaleString()} ·{" "}
                    {latest.attempts} attempt(s)
                    {latest.note && <div className="mt-1">{latest.note}</div>}
                    {latest.error && (
                      <div className="mt-1 text-red-600">{latest.error}</div>
                    )}
                  </div>
                )}
                <Button
                  className="w-full"
                  variant={
                    scenario.id === "email_delivery_retry_test"
                      ? "secondary"
                      : "default"
                  }
                  disabled={testMutation.isPending}
                  onClick={() => testMutation.mutate(scenario.id)}
                >
                  {isSending ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="mr-2 h-4 w-4" />
                  )}
                  {scenario.id === "email_delivery_retry_test"
                    ? "Test retry handling"
                    : "Send test email"}
                </Button>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
