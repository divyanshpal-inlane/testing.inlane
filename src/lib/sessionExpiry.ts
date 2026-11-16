// A single, app-wide "your session expired" notification. Before this, a
// stale/invalid session (Supabase JWT expired, Go-auth token expired, a
// revoked password-reset session, ...) failed silently: Protected*Route in
// auth-context.tsx just <Navigate> 'd to the login page with zero
// explanation, and any query/mutation that hit a 401 showed either nothing
// or its own generic error toast. Staff and learners alike read this as
// "the webapp is broken" rather than "please log back in".
//
// Two call sites feed this:
//   1. auth-context.tsx's onAuthStateChange, for a genuine (not
//      user-initiated) SIGNED_OUT.
//   2. The global QueryCache/MutationCache onError in App.tsx, for any
//      TanStack Query request that fails with an auth-shaped error -- this
//      catches cases where Supabase's own client doesn't yet consider the
//      session dead (e.g. the separate Go-auth token expired) but the
//      backend already rejected the request.
import { toast } from "sonner";

let notifiedAt = 0;
// A session expiring usually fails MANY requests within the same tick (every
// query on the current page), so without this guard the user would see a
// stack of identical toasts instead of one. 10s is long enough to cover that
// burst but short enough that a LATER, separate expiry (they log back in,
// work for hours, it expires again) still gets its own notification.
const RENOTIFY_AFTER_MS = 10_000;

export function notifySessionExpired(): void {
  const now = Date.now();
  if (now - notifiedAt < RENOTIFY_AFTER_MS) return;
  notifiedAt = now;
  toast.error("Session expired", {
    description: "Please log in again to continue.",
    duration: 8000,
  });
}

// Heuristic: does this error mean the current session/token is no longer
// valid, as opposed to some other failure (network blip, validation error,
// a business-logic rejection, ...)? Deliberately broad -- a false positive
// here just shows one extra toast; a false negative is the original bug.
// Covers:
//  - PostgREST's own code for an expired JWT (PGRST301)
//  - A raw fetch response status of 401 (however the caller attached it)
//  - supabase-js's AuthApiError / AuthSessionMissingError
//  - Plain-text "unauthorized" / "jwt" / "session expired" wording already
//    thrown ad hoc elsewhere in this codebase (e.g. salesIssueTickets.ts)
export function isSessionExpiredError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as {
    code?: string;
    status?: number;
    statusCode?: number | string;
    name?: string;
    message?: string;
  };
  if (err.code === "PGRST301") return true;
  if (err.status === 401 || Number(err.statusCode) === 401) return true;
  if (err.name === "AuthApiError" || err.name === "AuthSessionMissingError") {
    return true;
  }
  const message = String(err.message ?? "").toLowerCase();
  return (
    message.includes("jwt expired") ||
    message.includes("invalid jwt") ||
    message.includes("session has expired") ||
    message.includes("session expired") ||
    message.includes("unauthorized") ||
    /\b401\b/.test(message)
  );
}

// Entry point for the global QueryCache/MutationCache onError (App.tsx) --
// a no-op for any error that isn't session-shaped.
export function handlePossibleSessionExpiry(error: unknown): void {
  if (isSessionExpiredError(error)) notifySessionExpired();
}
