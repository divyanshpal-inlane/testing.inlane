import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";

import BulkReallocationWorkspace from "@/components/instructor-zones/BulkReallocationWorkspace";

declare global {
  interface Window {
    __bulkRerender: () => void;
    __bulkState: {
      sourceId: string;
      sourceName: string;
      user: { id: string } | null;
      permissions: string[];
      superAdmin: boolean;
      closed?: boolean;
    };
  }
}
const state = window.__bulkState;
const root = createRoot(document.getElementById("root")!);
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
window.__bulkRerender = () =>
  root.render(
    <QueryClientProvider client={client}>
      <BulkReallocationWorkspace
        trainerId={state.sourceId}
        trainerName={state.sourceName}
        onClose={() => {
          state.closed = true;
        }}
      />
    </QueryClientProvider>,
  );
window.__bulkRerender();
