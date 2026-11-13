import { useQuery } from "@tanstack/react-query";

import type {
  ChangeReason,
  ResponsibleParty,
} from "@/lib/scheduling/operations";
import { supabase } from "@/lib/supabaseClient";

export function ScheduleChangeReason({
  value,
  onChange,
  reassignment = false,
  noteMaxLength = 2000,
}: {
  value: ChangeReason;
  onChange: (value: ChangeReason) => void;
  reassignment?: boolean;
  noteMaxLength?: number;
}) {
  const { data, error, isLoading } = useQuery({
    queryKey: ["schedule-cancel-reasons"],
    staleTime: 300000,
    queryFn: async () => {
      const r = await supabase
        .from("cancel_reasons")
        .select("code,display_name,category")
        .eq("active", true)
        .order("display_name");
      if (r.error) throw r.error;
      return r.data;
    },
  });
  return (
    <fieldset className="space-y-2 border-t pt-3">
      <label className="block text-sm">
        Change reason (required)
        <select
          aria-label="Change reason"
          className="mt-1 w-full rounded border p-2"
          value={value.reasonCode}
          disabled={isLoading || !!error}
          onChange={(e) => onChange({ ...value, reasonCode: e.target.value })}
        >
          <option value="">Select reason</option>
          {(data ?? [])
            .filter((r) =>
              reassignment
                ? r.category === "reassignment"
                : ["reassignment", "reschedule"].includes(r.category),
            )
            // Keep the catalog order, except "Other" always comes last.
            .sort(
              (a, b) =>
                Number(a.code === "reschedule_other") -
                Number(b.code === "reschedule_other"),
            )
            .map((r) => (
              <option key={r.code} value={r.code}>
                {r.display_name}
              </option>
            ))}
        </select>
      </label>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          Reason catalog unavailable. Apply the local Phase 0 migrations before
          changing classes.
        </p>
      )}
      <label className="block text-sm">
        Responsible party (choose Unknown if unconfirmed)
        <select
          aria-label="Responsible party"
          className="mt-1 w-full rounded border p-2"
          value={value.responsibleParty}
          onChange={(e) =>
            onChange({
              ...value,
              responsibleParty: e.target.value as ResponsibleParty,
            })
          }
        >
          {["unknown", "instructor", "learner", "operations", "system"].map(
            (p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ),
          )}
        </select>
      </label>
      <label className="block text-sm">
        Additional context (optional)
        <textarea
          aria-label="Change context"
          className="mt-1 w-full rounded border p-2"
          maxLength={noteMaxLength}
          value={value.note ?? ""}
          onChange={(e) => onChange({ ...value, note: e.target.value })}
        />
      </label>
    </fieldset>
  );
}
