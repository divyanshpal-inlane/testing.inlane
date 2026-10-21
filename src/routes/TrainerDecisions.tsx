import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";

import { useTrainerDecisions } from "@/components/learner/TrainerDecisionNotice";
import { Button } from "@/components/ui/button";
import { trainerRequest } from "@/lib/trainer-reallocation/client";
import type {
  LearnerDecision,
  LearnerDecisionState,
} from "@/lib/trainer-reallocation/types";

export default function TrainerDecisions() {
  const queryClient = useQueryClient();
  const query = useTrainerDecisions();
  const [params] = useSearchParams();
  const respond = useMutation({
    mutationFn: ({ id, state }: { id: string; state: LearnerDecisionState }) =>
      trainerRequest<{ decision: LearnerDecision }>({
        action: "respondDecision",
        id,
        state,
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["my-trainer-decisions"] }),
  });
  const decisions =
    query.data?.decisions.filter(
      (d) => !params.get("decision") || d.id === params.get("decision"),
    ) ?? [];
  return (
    <main className="space-y-4 p-4">
      <Link to="/home" className="text-primary underline">
        Back to home
      </Link>
      <h1 className="text-xl font-semibold">Instructor preference</h1>
      <p>
        Your choice does not book a slot or assign a replacement instructor.
      </p>
      {query.isLoading && <p>Loading instructor updates…</p>}
      {query.error && (
        <p role="alert">
          {query.error.message}{" "}
          <Button onClick={() => void query.refetch()}>Retry</Button>
        </p>
      )}
      {respond.error && <p role="alert">{respond.error.message}</p>}
      {query.isSuccess && !decisions.length && (
        <p>No instructor preference requests found.</p>
      )}
      {decisions.map((d) => (
        <section
          key={d.id}
          className="space-y-2 rounded border bg-white p-4"
          aria-label={`Instructor preference for ${d.instructor_name}`}
        >
          <h2 className="font-semibold">{d.instructor_name}</h2>
          <p>{d.affected_schedule_ids.length} affected class(es)</p>
          {!d.currently_affected ? (
            <p>
              This request is no longer active. Your original instructor is
              available or these classes no longer need a decision.
            </p>
          ) : d.currently_permanent || d.availability_kind === "permanent" ? (
            <p>
              Your instructor is permanently unavailable. A new instructor will
              be arranged. No approval is required and no replacement has been
              assigned yet.
            </p>
          ) : (
            <>
              <p>{d.state}</p>
              {d.state === "PENDING_RESPONSE" && (
                <>
                  <p>
                    Your instructor is temporarily unavailable. Would you like
                    to keep the same instructor or request a new one?
                  </p>
                  <p>
                    Response deadline:{" "}
                    {new Date(d.response_deadline!).toLocaleString()}
                  </p>
                  {Date.now() > Date.parse(d.response_deadline!) && (
                    <p>
                      The response deadline has passed. Your request remains
                      pending; you may still choose.
                    </p>
                  )}
                  <Button
                    type="button"
                    disabled={respond.isPending}
                    onClick={() =>
                      respond.mutate({ id: d.id, state: "SAME_INSTRUCTOR" })
                    }
                  >
                    Keep Same Instructor
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={respond.isPending}
                    onClick={() =>
                      respond.mutate({ id: d.id, state: "NEW_INSTRUCTOR" })
                    }
                  >
                    Choose New Instructor
                  </Button>
                </>
              )}
              {d.state === "SAME_INSTRUCTOR" && (
                <p>
                  You will remain with your original instructor. Affected
                  classes are pending rescheduling when the instructor becomes
                  available.
                </p>
              )}
              {d.state === "NEW_INSTRUCTOR" && (
                <p>
                  Your request for a new instructor has been saved. Operations
                  can now check eligible instructors and slots. No replacement
                  has been assigned yet.
                </p>
              )}
            </>
          )}
          <p className="text-xs text-muted-foreground">
            {d.availability_kind === "permanent"
              ? "No WhatsApp decision message is required."
              : d.notification_status === "sent"
                ? "Your instructor preference request was sent through WhatsApp."
                : "You can save your preference here. WhatsApp replies require the verified Heltar webhook integration."}
          </p>
        </section>
      ))}
    </main>
  );
}
