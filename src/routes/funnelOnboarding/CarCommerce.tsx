import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/context/auth-context";
import { cn } from "@/lib/utils";
import { useLearnerUpdate } from "@/queries/learner";

// Step 1 of 3 of the funnel learner's OWN, separate onboarding — same
// questions and same Learner fields as the normal flow's /onboard/aadhar step
// (so "Car Commerce Leads" needs no changes), on its own route so a funnel
// request is never mixed with a Sales request on the learner side.

const MOTIVATION_OPTIONS = [
  { emoji: "🚗", label: "Finally buy my own car" },
  { emoji: "👨‍👩‍👧", label: "Take my family out for a drive" },
  { emoji: "🙅", label: "No more autos & cabs" },
];

const TIMELINE_OPTIONS = [
  "Within 1 month",
  "1 month to 6 months",
  "Sometime later / still deciding",
];

const CAR_OPTION = "Finally buy my own car";

export default function FunnelCarCommerce() {
  const [motivation, setMotivation] = useState<string>("");
  const [timeline, setTimeline] = useState<string>("");
  const { mutate, isPending } = useLearnerUpdate();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { logout } = useAuth();
  const wantsCar = motivation === CAR_OPTION;

  // This is the FIRST step of the funnel's own onboarding — there is no
  // earlier step to go back to (same as the normal flow's own first step,
  // /onboard/birthday, which also has no back button). "Back" here can only
  // mean leaving this account's session, so it signs the learner out and
  // returns to login, with a confirmation so it is never accidental.
  const handleBack = useCallback(async () => {
    if (!window.confirm("Go back to login? You will be signed out.")) return;
    try {
      await logout();
    } finally {
      localStorage.clear();
      sessionStorage.clear();
      window.location.href = "/login";
    }
  }, [logout]);

  const handleContinueClick = useCallback(() => {
    if (!motivation) {
      alert("Please answer the question");
      return;
    }
    if (wantsCar && !timeline) {
      alert("Please tell us when you see yourself getting a car");
      return;
    }
    mutate(
      {
        driving_motivation: motivation,
        car_purchase_timeline: wantsCar ? timeline : "",
        ...(wantsCar
          ? {
              car_intent_source: "funnel_onboarding",
              car_onboarding_intent_at: new Date().toISOString(),
            }
          : {}),
      },
      {
        onSuccess: async () => {
          await queryClient.refetchQueries({ queryKey: ["learner"] });
          await queryClient.invalidateQueries({
            queryKey: ["funnel-learner-flow"],
          });
          navigate("/funnel-onboarding/signature");
        },
      },
    );
  }, [mutate, navigate, motivation, timeline, wantsCar, queryClient]);

  return (
    <div className="flex h-full w-full flex-col rounded-md">
      <div className="flex flex-col rounded-b-[40px] bg-primary">
        <div className="flex items-center justify-between p-4">
          <Button
            variant="ghost"
            size="icon"
            className="text-primary-foreground"
            onClick={() => void handleBack()}
          >
            <ArrowLeft className="h-6 w-6" />
          </Button>
          <span className="text-lg font-semibold text-primary-foreground">
            1/3
          </span>
        </div>
        <div className="relative z-10 rounded-b-[40px] bg-primary p-6 text-primary-foreground">
          <h1 className="mb-2 text-2xl font-semibold">
            After you learn to drive
          </h1>
          <p className="text">Tell us what you&apos;re most excited about</p>
        </div>
      </div>

      <div className="scrollbar-hide flex-1 space-y-8 overflow-y-auto bg-white p-6">
        <div className="space-y-3">
          <h3 className="text-lg font-medium">
            What&apos;s the first thing you&apos;ll do when you learn driving?
          </h3>
          <div className="flex flex-col gap-3">
            {MOTIVATION_OPTIONS.map((option) => (
              <button
                key={option.label}
                type="button"
                onClick={() => {
                  setMotivation(option.label);
                  if (option.label !== CAR_OPTION) setTimeline("");
                }}
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl border-2 p-4 text-left transition-colors",
                  motivation === option.label
                    ? "border-primary bg-primary/5"
                    : "border-gray-200 hover:bg-gray-50",
                )}
              >
                <span className="text-2xl">{option.emoji}</span>
                <span className="font-medium">{option.label}</span>
              </button>
            ))}
          </div>
        </div>

        {wantsCar && (
          <div className="space-y-3">
            <h3 className="text-lg font-medium">
              When do you see yourself getting one?
            </h3>
            <div className="flex flex-col gap-3">
              {TIMELINE_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setTimeline(option)}
                  className={cn(
                    "flex w-full items-center rounded-xl border-2 p-4 text-left font-medium transition-colors",
                    timeline === option
                      ? "border-primary bg-primary/5"
                      : "border-gray-200 hover:bg-gray-50",
                  )}
                >
                  {option}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="sticky bottom-0 border-t bg-white p-4">
        <Button
          onClick={handleContinueClick}
          className="w-full"
          disabled={isPending || !motivation || (wantsCar && !timeline)}
        >
          Continue
        </Button>
      </div>
    </div>
  );
}
