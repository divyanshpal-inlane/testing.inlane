import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/types/database.types";
import { getAllPhoneFormats } from "@/utils/phoneNormalization";

/** Reuse the website/Sales learner when auth supplies the same phone as +91. */
export async function ensureSignupLearner(
  client: SupabaseClient<Database>,
  phone: string,
  name?: string,
): Promise<void> {
  const { data: existing, error } = await client
    .from("Learner")
    .select("id")
    .in("phone", getAllPhoneFormats(phone))
    .limit(2);

  if (error) {
    throw new Error("Unable to check your learner account. Please try again.");
  }
  if (!existing) {
    throw new Error("Unable to check your learner account. Please try again.");
  }
  if (existing.length > 1) {
    throw new Error(
      "More than one learner record exists for your phone. Please contact support to resolve it before signing up.",
    );
  }
  // Preserve the existing id, profile, onboarding state and purchase links.
  if (existing.length === 1) return;

  const { error: createError } = await client.from("Learner").upsert(
    {
      phone,
      name: name || null,
      onboarding_completed: false,
    } as Database["public"]["Tables"]["Learner"]["Insert"],
    { onConflict: "phone", ignoreDuplicates: true },
  );
  if (createError) {
    throw new Error(
      "Unable to prepare your learner account. Please try again.",
    );
  }
}
