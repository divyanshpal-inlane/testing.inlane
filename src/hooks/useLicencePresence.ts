import { useEffect, useState } from "react";

import { supabase } from "@/lib/supabaseClient";
import { getAllPhoneFormats } from "@/utils/phoneNormalization";

interface LicencePresence {
  /** true = at least one file in the learner's `LL` folder, false = none, null = unknown. */
  hasLicence: boolean | null;
  isLoading: boolean;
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
        for (const format of getAllPhoneFormats(phone)) {
          const { data, error } = await supabase.storage
            .from("LL")
            .list(format);
          if (cancelled) return;
          if (error) continue;
          if (data && data.length > 0) {
            setHasLicence(true);
            return;
          }
        }
        if (!cancelled) setHasLicence(false);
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

  return { hasLicence, isLoading };
}
