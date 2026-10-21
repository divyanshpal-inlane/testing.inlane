import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { AuthProvider, useAuth } from "@/context/auth-context";
import { applyScheduleChanges } from "@/lib/scheduling/operations";

function Probe() {
  const { user, login } = useAuth();
  const [result, setResult] = useState("ready");
  return (
    <>
      <output aria-label="Actor">{user?.id ?? "none"}</output>
      <output aria-label="Result">{result}</output>
      <button
        onClick={async () => {
          try {
            await login("910000000001", "synthetic-password", "admin");
            setResult("logged in");
          } catch (e) {
            setResult(e instanceof Error ? e.message : "login failed");
          }
        }}
      >
        Login
      </button>
      <button
        onClick={async () => {
          try {
            await applyScheduleChanges(
              [
                {
                  id: 42,
                  expected: {
                    id: 42,
                    instructor_id: "original",
                    date: "2035-06-01",
                    start_time: "09:00:00",
                    end_time: "10:00:00",
                    status: "booked",
                  },
                  instructor_id: "replacement",
                },
              ],
              {
                reasonCode: "trainer_unavailable",
                responsibleParty: "unknown",
              },
            );
            setResult("committed");
          } catch {
            setResult("permission rejected");
          }
        }}
      >
        Apply audited change
      </button>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <MemoryRouter>
    <AuthProvider>
      <Probe />
    </AuthProvider>
  </MemoryRouter>,
);
