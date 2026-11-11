import { supabase } from "@/lib/supabaseClient";

// Identify the actual data endpoint, not the page host: localhost may also be
// configured against a remote project. Local copies do not sync production edits.
export const usesLocalTrainerData =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(
    import.meta.env.VITE_SUPABASE_URL ?? "",
  );

export async function trainerRequest<T>(
  body: Record<string, unknown>,
  signal?: AbortSignal,
  // Most requests are quick reads. A WhatsApp send makes provider calls and
  // needs a longer wait with its own wording.
  options: { timeoutMs?: number; timeoutMessage?: string } = {},
): Promise<T> {
  if (signal?.aborted) throw new DOMException("View closed", "AbortError");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      controller.abort();
      reject(new DOMException("View closed", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new Error(
          options.timeoutMessage ??
            "Loading trainer data timed out. Click Retry to load the list again.",
        ),
      );
    }, options.timeoutMs ?? 20000);
  });
  try {
    // New SDKs forward signal; older installed SDKs may ignore it. The race
    // still releases the list queue when SDK/auth work hangs or a view closes.
    const options = { body, signal: controller.signal };
    const { data, error } = await Promise.race([
      supabase.functions.invoke("trainer-reallocation", options),
      cancelled,
    ]);
    if (error) {
      let payload:
        | { code?: string; error?: string; message?: string }
        | undefined;
      try {
        payload = await error.context?.clone().json();
      } catch {
        /* Gateway errors may have no JSON body. */
      }
      const status = error.context?.status;
      let message = payload?.error ?? payload?.message ?? error.message;
      if (
        usesLocalTrainerData &&
        [502, 503, 504].includes(status) &&
        !payload?.error
      )
        message =
          "Local Edge Function worker is unavailable. Start the local trainer-reallocation function, keep it open, then click Retry. No migration needs to be reapplied for this worker error.";
      else if (
        payload?.code === "NOT_FOUND" ||
        (status === 404 && !payload?.error)
      )
        message =
          "Trainer reallocation backend is not deployed. Ask an administrator to serve the trainer-reallocation function and verify the coverage/scheduling RPC setup.";
      throw new Error(message);
    }
    if (data?.error) throw new Error(data.error);
    return data as T;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
