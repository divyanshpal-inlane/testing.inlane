import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Toaster } from "sonner";
import { AuthProvider, useAuth } from "@/context/auth-context";
import LeaveManagement from "@/routes/admin/LeaveManagement";
import AdminSchedules, {
  LearnerSchedulesManager,
} from "@/routes/admin/schedules";

declare global {
  interface Window {
    __installedWorkflow: { mode: "manager" | "leave" | "requests" };
  }
}
function Workflow() {
  const { user, login } = useAuth();
  const [result, setResult] = useState("ready");
  if (!user)
    return (
      <>
        <output aria-label="Login result">{result}</output>
        <button
          onClick={async () => {
            try {
              await login("910000000001", "phase0-only-password", "admin");
              setResult("logged in");
            } catch {
              setResult("login rejected");
            }
          }}
        >
          Login local Ops
        </button>
      </>
    );
  return (
    <>
      <output aria-label="Authenticated actor">{user.id}</output>
      {window.__installedWorkflow.mode === "leave" ? (
        <LeaveManagement />
      ) : window.__installedWorkflow.mode === "requests" ? (
        <AdminSchedules />
      ) : (
        <LearnerSchedulesManager
          learnerId="00000000-0000-4000-8000-000000000020"
          instructorData={[
            {
              id_instructor: "00000000-0000-4000-8000-000000000040",
              name: "Phase0 source",
              enabled: true,
            },
            {
              id_instructor: "00000000-0000-4000-8000-000000000041",
              name: "Phase0 replacement",
              enabled: true,
            },
          ]}
        />
      )}
    </>
  );
}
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
      <AuthProvider>
        <Workflow />
      </AuthProvider>
      <Toaster />
    </QueryClientProvider>
  </MemoryRouter>,
);
