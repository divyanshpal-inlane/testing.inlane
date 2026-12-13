import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, RefreshCw, Upload } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { FunnelSupportCard } from "@/components/learner/FunnelRequestStatus";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/context/auth-context";
import {
  FUNNEL_LICENCE_ROUTE,
  useCurrentFunnelLearnerStatus,
} from "@/lib/funnelLearnerFlow";
import { useLearner } from "@/queries/learner";

/**
 * Shown to a FUNNEL (website-purchase) learner whose request Ops rejected. It sits beside the three onboarding steps and
 * is reached only through FunnelOnboardingGate / FunnelLearnerGate (see lib/funnelLearnerFlow.ts), which key on the
 * funnel enrollment, so a Sales-origin learner never sees it. If Ops later approves the request the marker is cleared
 * and "Check again" (or the next visit) takes the learner on.
 */
export default function RequestRejected() {
  const { data: learner } = useLearner();
  const status = useCurrentFunnelLearnerStatus(learner?.id ?? null);
  const queryClient = useQueryClient();
  const { logout } = useAuth();
  const navigate = useNavigate();
  const [checking, setChecking] = useState(false);

  const checkAgain = async () => {
    setChecking(true);
    try {
      await queryClient.invalidateQueries({
        queryKey: ["funnel-learner-flow"],
      });
    } finally {
      setChecking(false);
    }
  };

  return (
    <div
      className="flex h-full w-full flex-col rounded-md"
      data-testid="funnel-request-rejected"
    >
      <div className="flex flex-col rounded-b-[40px] bg-primary p-6 pb-8 text-primary-foreground">
        <h1 className="text-xl font-semibold">Your request was rejected</h1>
        <p className="mt-1 text-sm opacity-90">
          {learner?.name ? `${learner.name}, we` : "We"} couldn&apos;t approve
          your request yet.
        </p>
      </div>
      <div className="mx-auto mt-8 flex w-full max-w-96 flex-1 flex-col gap-4 p-4">
        <div className="flex w-full items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-medium">Reason</p>
            <p className="mt-1" data-testid="funnel-rejection-reason">
              {status.rejectionReason ?? "No reason was given."}
            </p>
          </div>
        </div>
        <p
          className="text-sm text-gray-700"
          data-testid="funnel-rejection-contact"
        >
          Your payment is safe and your classes are still held for you. Upload
          your licence again and our team will check it right away, or talk to
          our support team.
        </p>
        <Button
          type="button"
          data-testid="funnel-reupload"
          onClick={() => navigate(FUNNEL_LICENCE_ROUTE)}
        >
          <Upload className="mr-2 h-4 w-4" />
          Upload your licence again
        </Button>
        <FunnelSupportCard context="my request was rejected" />
        <Button
          type="button"
          variant="outline"
          disabled={checking}
          onClick={() => void checkAgain()}
        >
          <RefreshCw
            className={`mr-2 h-4 w-4 ${checking ? "animate-spin" : ""}`}
          />
          Check again
        </Button>
        <Button type="button" variant="ghost" onClick={() => void logout()}>
          Log out
        </Button>
      </div>
    </div>
  );
}
