import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";

import {
  FUNNEL_LICENCE_ROUTE,
  nextFunnelOnboardingRoute,
  useCurrentFunnelLearnerStatus,
} from "@/lib/funnelLearnerFlow";
import { FUNNEL_REJECTED_ROUTE } from "@/lib/funnelRejection";
import { useLearner } from "@/queries/learner";

function OnboardingUnavailable() {
  return (
    <section className="mx-auto max-w-md p-6 text-center" role="alert">
      <h1 className="text-lg font-semibold">We couldn’t load your onboarding</h1>
      <p className="mt-2 text-sm">Reload to continue with the right setup for your booking.</p>
      <button type="button" className="mt-4 rounded-md border px-4 py-2" onClick={() => window.location.reload()}>
        Reload
      </button>
    </section>
  );
}

/**
 * Sends a funnel-origin learner who has not finished the funnel's own 3-step
 * mini-flow (car commerce -> signature -> licence upload) there, instead of
 * into the normal (Sales-origin) onboarding chain or /home. A non-funnel
 * learner is unaffected — this component never touches their routing.
 *
 * Deliberately separate from `ProtectedLearnerRoute` (auth-context.tsx, kept
 * byte-identical to origin/main) so the normal learner webapp needs no
 * changes at all; this is purely additive.
 */
export function FunnelLearnerGate({ children, forScheduling = false }: { children: ReactNode; forScheduling?: boolean }) {
  const { data: learner, isLoading } = useLearner();
  const status = useCurrentFunnelLearnerStatus(learner?.id ?? null);

  if (isLoading || status.loading) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        Loading...
      </div>
    );
  }

  if (status.unavailable) return <OnboardingUnavailable />;
  const target = nextFunnelOnboardingRoute(status);
  if (target) {
    return <Navigate to={target} replace />;
  }
  if (forScheduling && status.rtoFirst && learner?.LL_received !== true) {
    return <Navigate to="/home" replace />;
  }

  return <>{children}</>;
}

/**
 * Wraps the OLD onboarding chain (/onboard/*, /createSchedule/*) only. A
 * funnel-origin learner must never use these pages — finished or not — so
 * unlike `FunnelLearnerGate` this redirects on `isFunnelLearner` alone, not
 * only on an incomplete mini-flow. A non-funnel learner is unaffected.
 */
export function FunnelExcludedRoute({ children }: { children: ReactNode }) {
  const { data: learner, isLoading } = useLearner();
  const status = useCurrentFunnelLearnerStatus(learner?.id ?? null);

  if (isLoading || status.loading) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        Loading...
      </div>
    );
  }
  if (status.unavailable) return <OnboardingUnavailable />;
  if (status.isFunnelLearner) {
    const target = nextFunnelOnboardingRoute(status) ?? "/home";
    return <Navigate to={target} replace />;
  }

  return <>{children}</>;
}

/**
 * Used on the three funnel-onboarding pages themselves, so a non-funnel
 * learner (or a direct URL visit) can never land on them, and a funnel
 * learner who already finished all three steps is sent home instead of back
 * through them.
 */
export function FunnelOnboardingGate({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { data: learner, isLoading } = useLearner();
  const status = useCurrentFunnelLearnerStatus(learner?.id ?? null);

  if (isLoading || status.loading) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        Loading...
      </div>
    );
  }
  if (status.unavailable) return <OnboardingUnavailable />;
  if (!status.isFunnelLearner) {
    return <Navigate to="/home" replace />;
  }
  const target = nextFunnelOnboardingRoute(status);
  if (!target) {
    return <Navigate to="/home" replace />;
  }
  // A rejected request stays on its own page and nowhere else; with no rejection that page is not available.
  // The licence step is also allowed: it is how a rejected learner uploads their licence again (that upload clears the
  // rejection and puts the request back in front of Ops).
  const onRejectedPage = pathname === FUNNEL_REJECTED_ROUTE;
  const onLicenceStep = pathname === FUNNEL_LICENCE_ROUTE;
  if (status.requestRejected && !onRejectedPage && !onLicenceStep) {
    return <Navigate to={FUNNEL_REJECTED_ROUTE} replace />;
  }
  if (status.rtoFirst && !onRejectedPage && !onLicenceStep) return <Navigate to={target} replace />;
  if (!status.requestRejected && onRejectedPage) {
    return <Navigate to={target} replace />;
  }

  return <>{children}</>;
}
