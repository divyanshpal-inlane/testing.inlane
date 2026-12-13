import { useQuery } from "@tanstack/react-query";

import { supabase } from "@/lib/supabaseClient";

export function ScheduleOperationsHealth() {
  const { data, error } = useQuery({
    queryKey: ["phase0-scheduling-health"],
    refetchInterval: 60000,
    queryFn: async () => {
      const r = await supabase.rpc("get_phase0_scheduling_health");
      if (r.error) throw r.error;
      return r.data as {
        closeout_enabled: boolean;
        integrity_issues: Record<string, number>;
        alerts: {
          id: number;
          kind: string;
          severity: string;
          summary: unknown;
        }[];
        runs: { id: number; status: string; counts: unknown }[];
      };
    },
  });
  if (error)
    return (
      <p
        role="alert"
        className="rounded border border-amber-400 bg-amber-50 p-2 text-sm"
      >
        Scheduling integrity/close-out monitoring unavailable. Check the local
        Phase 0 schema and permissions.
      </p>
    );
  if (!data) return null;
  const issues = Object.values(data.integrity_issues).reduce(
    (n, v) => n + v,
    0,
  );
  if (!issues && !data.alerts.length && data.closeout_enabled) return null;
  return (
    <details className="rounded border border-amber-400 bg-amber-50 p-3 text-sm">
      <summary>
        Operations review: {issues} legacy integrity issues ·{" "}
        {data.alerts.length} recent open alerts · daily close-out{" "}
        {data.closeout_enabled ? "enabled" : "disabled"}
      </summary>
      <pre className="mt-2 overflow-auto whitespace-pre-wrap">
        {JSON.stringify(
          {
            issues: data.integrity_issues,
            alerts: data.alerts,
            runs: data.runs,
          },
          null,
          2,
        )}
      </pre>
    </details>
  );
}
