import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import NotificationHistoryDialog from "@/components/admin/NotificationHistoryDialog";
import type { NotificationHistoryRow } from "@/queries/notificationHistory";
import AdminHome from "@/routes/admin/AdminHome";

declare global {
  interface Window {
    __renderHistory: () => void;
    __history: {
      mode?: "home";
      user: { id: string; user_metadata: { user_role: string } } | null;
      admin: {
        id: string;
        is_admin: boolean;
        is_super_admin: boolean;
        permissions: string[];
      } | null;
      member?: { id: string; name: string; permissions: string[] } | null;
      rows: NotificationHistoryRow[];
      calls: unknown[];
      hold?: boolean;
      error?: number;
    };
  }
}
const root = createRoot(document.getElementById("root")!);
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
window.__renderHistory = () =>
  root.render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        {window.__history.mode === "home" ? (
          <AdminHome />
        ) : (
          <NotificationHistoryDialog />
        )}
      </QueryClientProvider>
    </MemoryRouter>,
  );
window.__renderHistory();
