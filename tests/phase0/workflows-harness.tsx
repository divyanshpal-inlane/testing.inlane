import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Toaster } from "sonner";
import LeaveManagement from "@/routes/admin/LeaveManagement";
import { LearnerSchedulesManager } from "@/routes/admin/schedules";

declare global {
  interface Window {
    __workflow: {
      mode: "manager" | "leave";
      learnerId: string;
      instructors: { id_instructor: string; name: string; enabled: boolean }[];
    };
  }
}
const state = window.__workflow;
createRoot(document.getElementById("root")!).render(
  <MemoryRouter>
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
      {state.mode === "leave" ? (
        <LeaveManagement />
      ) : (
        <LearnerSchedulesManager
          learnerId={state.learnerId}
          instructorData={state.instructors}
        />
      )}
      <Toaster />
    </QueryClientProvider>
  </MemoryRouter>,
);
