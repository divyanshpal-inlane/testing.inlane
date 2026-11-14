import { useCallback, useEffect, useRef, useState } from "react";

import { supabase } from "@/lib/supabaseClient";
import { getAllPhoneFormats } from "@/utils/phoneNormalization";

interface LicencePresence {
  /** true = at least one file in the learner's `LL` folder, false = none, null = unknown. */
  hasLicence: boolean | null;
  isLoading: boolean;
  /**
   * Re-checks the bucket right now and returns the authoritative result
   * (also updates `hasLicence`). Use this before an approve/reject decision
   * instead of trusting the background value alone — this hook only
   * auto-checks once per mount, so a learner who uploads AFTER the admin's
   * page/card was already open would otherwise show stale "not uploaded"
   * until a full reload (the exact bug this fixes: Review Documents shows
   * the file because it checks fresh on open, but the Approve gate was
   * reading the stale initial value).
   */
  refetch: () => Promise<boolean | null>;
}

async function checkBucket(phone: string): Promise<boolean> {
  for (const format of getAllPhoneFormats(phone)) {
    const { data, error } = await supabase.storage.from("LL").list(format);
    if (error) continue;
    if (data && data.length > 0) return true;
  }
  return false;
}

/**
 * Whether a learner has any licence image in the legacy `LL` storage bucket.
 *
 * Same presence signal the learner app's licence-upload step writes; used to
 * decide if a Classes-only learner still owes a licence. Storage errors resolve
 * to `null` ("unknown") so a caller can choose not to nag on a transient blip.
 */
export function useLicencePresence(
  phone: string | null | undefined,
): LicencePresence {
  const [hasLicence, setHasLicence] = useState<boolean | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const phoneRef = useRef(phone);
  phoneRef.current = phone;

  const refetch = useCallback(async (): Promise<boolean | null> => {
    const current = phoneRef.current;
    if (!current) {
      setHasLicence(null);
      return null;
    }
    setIsLoading(true);
    try {
      const found = await checkBucket(current);
      setHasLicence(found);
      return found;
    } catch {
      setHasLicence(null);
      return null;
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!phone) {
      setHasLicence(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);

    void (async () => {
      try {
        const found = await checkBucket(phone);
        if (!cancelled) setHasLicence(found);
      } catch {
        if (!cancelled) setHasLicence(null);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [phone]);

  return { hasLicence, isLoading, refetch };
}
