import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import EscalationQueuePanel from "@/components/instructor-zones/EscalationQueuePanel";
import type { EscalationQueueRow } from "@/queries/trainerEscalations";

declare global {
  interface Window {
    __queue: {
      user: { id: string } | null;
      permissions: string[];
      superAdmin: boolean;
      rows: EscalationQueueRow[];
      calls: Record<string, unknown>[];
      opened?: EscalationQueueRow;
      hold?: boolean;
      release?: () => void;
      error?: number;
      resolved?: boolean;
    };
    __queueRender: () => void;
  }
}
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
function Harness() {
  const [, update] = useState(0);
  window.__queueRender = () => update((n) => n + 1);
  return (
    <QueryClientProvider client={client}>
      <label>
        Unrelated map state
        <input defaultValue="Saved map search" />
      </label>
      <div data-testid="same-map" style={{ position: "relative", height: 740 }}>
        <EscalationQueuePanel
          onClose={() => {}}
          onOpenCoverage={(row) => {
            window.__queue.opened = row;
          }}
        />
      </div>
    </QueryClientProvider>
  );
}
createRoot(document.getElementById("root")!).render(<Harness />);
