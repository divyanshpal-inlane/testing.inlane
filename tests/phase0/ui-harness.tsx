import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ScheduleChangeReason } from "@/components/scheduling/ScheduleChangeReason";
import { ScheduleOperationsHealth } from "@/components/scheduling/ScheduleOperationsHealth";
import {
  applyScheduleChanges,
  type ChangeReason,
} from "@/lib/scheduling/operations";
function Harness() {
  const [reason, setReason] = useState<ChangeReason>({
    reasonCode: "",
    responsibleParty: "unknown",
  });
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState("");
  return (
    <>
      <ScheduleOperationsHealth />
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setSaving(true);
          setResult("");
          try {
            const committed = await applyScheduleChanges(
              [
                {
                  id: 42,
                  instructor_id: "replacement",
                  expected: {
                    id: 42,
                    instructor_id: "source",
                    date: "2035-06-01",
                    start_time: "09:00:00",
                    end_time: "10:00:00",
                    status: "booked",
                  },
                },
              ],
              reason,
              true,
            );
            setResult(JSON.stringify(committed));
          } catch (error) {
            setResult((error as Error).message);
          } finally {
            setSaving(false);
          }
        }}
      >
        <ScheduleChangeReason
          value={reason}
          onChange={setReason}
          reassignment
        />
        <button type="submit" disabled={!reason.reasonCode || saving}>
          Apply replacement
        </button>
        <output aria-label="Result">{result}</output>
      </form>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider
    client={
      new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      })
    }
  >
    <Harness />
  </QueryClientProvider>,
);
