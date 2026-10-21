import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "react-router-dom";

import { useUser } from "@/context/auth-context";
import { trainerRequest } from "@/lib/trainer-reallocation/client";
import type { LearnerDecision } from "@/lib/trainer-reallocation/types";

export function useTrainerDecisions() {
  const { phone, role } = useUser();
  return useQuery({
    queryKey: ["my-trainer-decisions", phone],
    enabled: !!phone && role === "learner",
    queryFn: () =>
      trainerRequest<{ decisions: LearnerDecision[] }>({
        action: "myDecisions",
      }),
    retry: false,
    refetchInterval: 20000,
  });
}

export default function TrainerDecisionNotice() {
  const { data } = useTrainerDecisions();
  const { pathname } = useLocation();
  const active = data?.decisions.filter((d) => d.currently_affected) ?? [];
  const pending = active.filter((d) => d.state === "PENDING_RESPONSE").length;
  const keepSame = active.some((d) => d.state === "SAME_INSTRUCTOR");
  if (!active.length || pathname === "/trainer-decisions") return null;
  return (
    <aside
      className="m-3 rounded border bg-white p-3 text-sm"
      aria-label="Instructor preference requested"
    >
      <Link
        to="/trainer-decisions"
        className="font-medium text-primary underline"
      >
        {pending
          ? `Your instructor is temporarily unavailable. Choose your preference (${pending}).`
          : keepSame
            ? "Classes with your original instructor are pending rescheduling. View instructor updates."
            : "A new instructor has been requested. No replacement is assigned yet. View instructor updates."}
      </Link>
    </aside>
  );
}
