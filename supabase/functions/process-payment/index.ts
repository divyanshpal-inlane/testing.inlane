import { stagedExpectedAmount } from "../_shared/staged-payment.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";

import {
  assertLicencePayable,
  isLicenceEnrollment,
  type LicenceEnrollmentLike,
} from "../_shared/licence.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, content-length",
  "Access-Control-Max-Age": "86400",
};

/**
 * Calculate how many lessons to unlock for half (first installment) payment.
 * 10hr→8, 8hr→6, 6hr→4, 4hr→2, 2hr→1. Demo (1hr) = full payment only.
 */
function getHalfPaymentLessons(totalHours: number): number[] {
  if (totalHours <= 1) return [1];
  if (totalHours === 2) return [1];
  const count = totalHours - 2;
  return Array.from({ length: count }, (_, i) => i + 1);
}

/**
 * Server-side guard against a tampered client amount. Given an enrollment the
 * admin already set up (which carries the negotiated total + installment split)
 * and the installment type being paid, return the amount the learner is
 * actually expected to pay — or null when we can't derive one (no stored
 * amount, e.g. a brand-new learner-initiated purchase) and validation should be
 * skipped. Reads the stored amount, never a hardcoded price, so a variable
 * demo/custom price is validated correctly.
 */
function expectedAmountFor(
  enrollment: {
    amount?: number | null;
    installment1_amount?: number | null;
    installment2_amount?: number | null;
    payment_plan?: string | null;
    amount_paid?: number | null;
  } | null,
  installmentType?: string,
): number | null {
  if (enrollment?.payment_plan === "staged") return stagedExpectedAmount(enrollment, installmentType);
  const total = Math.round(Number(enrollment?.amount) || 0);
  if (total <= 0) return null;
  const inst1 =
    Number(enrollment?.installment1_amount) > 0
      ? Math.round(Number(enrollment?.installment1_amount))
      : Math.round(total / 2);
  const inst2 =
    Number(enrollment?.installment2_amount) > 0
      ? Math.round(Number(enrollment?.installment2_amount))
      : total - inst1;
  if (installmentType === "second_half") return inst2;
  if (installmentType === "first_half") return inst1;
  return total;
}

/**
 * Throw if the client-supplied amount doesn't match what the enrollment says is
 * owed (±₹1 for independent rounding). No-op when no expected amount can be
 * derived, so learner-initiated first purchases are unaffected.
 */
function assertAmountMatchesEnrollment(
  amount: number,
  enrollment: {
    amount?: number | null;
    installment1_amount?: number | null;
    installment2_amount?: number | null;
    payment_plan?: string | null;
    amount_paid?: number | null;
  } | null,
  installmentType?: string,
): void {
  const expected = expectedAmountFor(enrollment, installmentType);
  const mismatch = enrollment?.payment_plan === "staged"
    ? Math.abs(Math.round(amount * 100) - Math.round(Number(expected) * 100)) > 0
    : Math.abs(Math.round(amount) - Number(expected)) > 1;
  if (expected !== null && mismatch) {
    throw new Error(
      `Amount mismatch: this enrollment requires ₹${expected}, not ₹${Math.round(
        amount,
      )}.`,
    );
  }
}

/**
 * The full price this enrollment is being sold at, with any demo credit already
 * applied by the payment page. Persisting it on the enrollment is what makes
 * that price survive an abandoned payment: the payment page prefills from
 * enrollment.amount, and expectedAmountFor() only validates once it is set.
 * Without it a demo learner who dropped off mid-upgrade came back to the list
 * price (course) or to ₹0 (custom, which has no course row to fall back on).
 */
function resolveEnrollmentTotal(
  totalAmount?: number,
  installment1Amount?: number,
  installment2Amount?: number,
  amount?: number,
): number | null {
  const fromTotal = Math.round(Number(totalAmount) || 0);
  if (fromTotal > 0) return fromTotal;

  // A second_half payment carries only the remaining half in `amount`, so the
  // installments are the reliable source when totalAmount wasn't sent.
  const fromInstallments =
    Math.round(Number(installment1Amount) || 0) +
    Math.round(Number(installment2Amount) || 0);
  if (fromInstallments > 0) return fromInstallments;

  const fromAmount = Math.round(Number(amount) || 0);
  return fromAmount > 0 ? fromAmount : null;
}

interface PaymentDetails {
  amount: number;
  email: string;
  phone: string;
  paymentType: "course" | "demo" | "custom" | "topup";
  courseId?: string;
  name: string;
  learnerId?: string;
  installmentType?: "full" | "installment" | "second_half" | "first_half";
  totalAmount?: number;
  installment1Amount?: number;
  installment2Amount?: number;
  selectedModules?: string[];
  totalHours?: number;
  isDemoUpgrade?: boolean;
  demoPaymentId?: string;
  courseSelectionType?: "predefined" | "custom" | "demo";
  // Set by a payment link that names one enrollment. Only used to recognise a
  // licence service (case_type = rto_only); every other flow ignores it.
  enrollmentId?: string;
}

/**
 * Generate HMAC-SHA256 hash for Orange PG
 * Per ICICI documentation: Sort fields alphabetically, concatenate VALUES only, then HMAC-SHA256
 */
async function generateSecureHash(
  data: Record<string, string>,
  secretKey: string,
): Promise<string> {
  const sortedKeys = Object.keys(data).sort();
  let hashText = "";
  for (const key of sortedKeys) {
    hashText += data[key];
  }

  const encoder = new TextEncoder();
  const keyData = encoder.encode(secretKey);
  const msgData = encoder.encode(hashText);

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign("HMAC", cryptoKey, msgData);
  const hashArray = Array.from(new Uint8Array(signature));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Format date as required by Orange PG: YYYYMMDDHHmmss
 */
function formatTxnDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const hours = String(now.getHours()).padStart(2, "0");
  const minutes = String(now.getMinutes()).padStart(2, "0");
  const seconds = String(now.getSeconds()).padStart(2, "0");
  return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseClient = createClient(
      Deno.env.get("MY_SUPABASE_URL") || Deno.env.get("SUPABASE_URL") || "",
      Deno.env.get("MY_SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    );

    const {
      amount,
      email,
      phone,
      paymentType,
      courseId,
      name,
      learnerId: providedLearnerId,
      installmentType,
      totalAmount,
      installment1Amount,
      installment2Amount,
      selectedModules,
      totalHours,
      isDemoUpgrade,
      demoPaymentId,
      courseSelectionType,
      enrollmentId,
    } = (await req.json()) as PaymentDetails;

    // 1. Find or create learner
    // Use provided learnerId if available (from frontend), otherwise lookup by phone
    let learnerId: string;

    if (providedLearnerId) {
      // Verify the provided learnerId exists
      const { data: existingLearner, error: learnerVerifyError } =
        await supabaseClient
          .from("Learner")
          .select("id")
          .eq("id", providedLearnerId)
          .single();

      if (learnerVerifyError || !existingLearner) {
        console.error("Provided learnerId not found:", providedLearnerId);
        throw new Error("Invalid learner ID");
      }
      learnerId = providedLearnerId;

      // Update learner's name and email if provided (they may be missing from signup)
      if (name || email) {
        const updateData: { name?: string; email?: string } = {};
        if (name) updateData.name = name;
        if (email) updateData.email = email;

        const { error: updateLearnerError } = await supabaseClient
          .from("Learner")
          .update(updateData)
          .eq("id", learnerId);

        if (updateLearnerError) {
          console.error("Error updating learner details:", updateLearnerError);
          // Don't throw - continue with payment even if update fails
        }
      }
    } else {
      // Fallback: lookup by phone only (consistent with frontend useLearner hook)
      const { data: existingLearners, error: learnerQueryError } =
        await supabaseClient
          .from("Learner")
          .select()
          .eq("phone", phone)
          .order("created_at", { ascending: false })
          .limit(1);

      if (learnerQueryError) throw learnerQueryError;

      if (existingLearners?.length) {
        learnerId = existingLearners[0].id;
      } else {
        // Create new learner only if not found by phone
        const { data: newLearner, error: learnerCreateError } =
          await supabaseClient
            .from("Learner")
            .insert([
              {
                email,
                phone,
                name,
                onboarding_completed: false,
              },
            ])
            .select()
            .single();

        if (learnerCreateError) throw learnerCreateError;
        learnerId = newLearner.id;
      }
    }

    // Resolve the exact course enrollment before recording the payment so
    // callbacks and admin reporting retain the correct enrollment association.
    // Older links without an enrollment ID keep the existing latest-course lookup.
    const courseEnrollment = await (async () => {
      if (paymentType !== "course" || !courseId) return null;
      let query = supabaseClient.from("enrollment").select("*")
        .eq("learner_id", learnerId).eq("course_id", courseId);
      if (enrollmentId) query = query.eq("id", enrollmentId);
      const { data, error } = await query
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      if (enrollmentId && !data) throw new Error("The selected course enrollment was not found.");
      return data;
    })();

    if (courseEnrollment?.payment_plan === "staged") {
      assertAmountMatchesEnrollment(amount, courseEnrollment, installmentType);
      if (isDemoUpgrade) throw new Error("This course already has an agreed price.");
    }

    // 1b. Licence service paid through its link: validate it BEFORE the payment
    // row exists, so a bad request leaves no orphan pending payment.
    let licenceEnrollment: LicenceEnrollmentLike | null = null;
    if (paymentType === "course" && !courseId && enrollmentId) {
      const { data: licenceRow, error: licenceError } = await supabaseClient
        .from("enrollment")
        .select("id, learner_id, case_type, payment_status, amount")
        .eq("id", enrollmentId)
        .maybeSingle();
      if (licenceError) throw licenceError;
      if (isLicenceEnrollment(licenceRow)) {
        assertLicencePayable(licenceRow, learnerId, amount);
        licenceEnrollment = licenceRow;
      }
    }

    // 2. Create a payment record
    const { data: paymentRecord, error: dbError } = await supabaseClient
      .from("payment")
      .insert([
        {
          learner_id: learnerId,
          enrollment_id: courseEnrollment?.id ?? enrollmentId ?? null,
          amount,
          email,
          phone,
          payment_type: paymentType,
          status: "pending",
          name,
          installment_type: installmentType,
          installment1_amount: installment1Amount,
          installment2_amount: installment2Amount,
        },
      ])
      .select()
      .single();
    console.log("paymentRecord ---> ", paymentRecord, dbError);
    if (dbError) throw dbError;

    // Price this enrollment is sold at (demo credit already applied
    // client-side). Stored on the enrollment so an abandoned payment
    // doesn't silently revert the learner to list price on their next visit.
    const enrollmentTotal = resolveEnrollmentTotal(
      totalAmount,
      installment1Amount,
      installment2Amount,
      amount,
    );

    // Handle demo upgrade - mark the demo payment as used
    if (isDemoUpgrade && demoPaymentId) {
      await supabaseClient
        .from("payment")
        .update({ status: "upgraded" })
        .eq("id", demoPaymentId);
    }

    // 2b. Licence service: attach this payment to its enrollment (the course
    // path below needs a courseId, so it would otherwise skip it).
    if (licenceEnrollment?.id) {
      const { error: licenceLinkError } = await supabaseClient
        .from("enrollment")
        .update({ payment_id: paymentRecord.id })
        .eq("id", licenceEnrollment.id);
      if (licenceLinkError) throw licenceLinkError;
    }

    // 3. Update related records based on payment type
    if (paymentType === "course" && courseId) {
      // Check for existing enrollment
      const existingEnrollment = courseEnrollment;

      if (existingEnrollment) {
        if (existingEnrollment.payment_status === "full_paid") {
          throw new Error("This course is already fully paid for");
        }

        if (
          installmentType === "second_half" &&
          existingEnrollment.payment_status !== "half_paid"
        ) {
          throw new Error(
            "Cannot process second installment before first payment",
          );
        }

        // Reject a tampered amount: the learner must pay what this enrollment
        // says is owed (full / first_half / second_half), not an arbitrary
        // client-supplied value.
        assertAmountMatchesEnrollment(
          amount,
          existingEnrollment,
          installmentType,
        );

        const { error: updateError } = await supabaseClient
          .from("enrollment")
          .update({
            payment_id: paymentRecord.id,
            status:
              existingEnrollment?.payment_status === "half_paid"
                ? "active"
                : "pending",
            installment_mode:
              installmentType || existingEnrollment.installment_mode,
            installment1_amount:
              installment1Amount || existingEnrollment.installment1_amount,
            installment2_amount:
              installment2Amount || existingEnrollment.installment2_amount,
            // Backfill only: an admin-negotiated price on this enrollment is
            // authoritative and must not be overwritten by the client.
            amount: existingEnrollment.amount || enrollmentTotal,
          })
          .eq("id", existingEnrollment.id);

        if (updateError) throw updateError;
      } else {
        // Unlock lessons for a first-half payment based on the course's actual
        // duration (hours), not a fixed 10-hour assumption.
        let courseHours = 10;
        const { data: courseRow } = await supabaseClient
          .from("Courses")
          .select("duration")
          .eq("id", courseId)
          .maybeSingle();
        if (courseRow?.duration && courseRow.duration > 0) {
          courseHours = courseRow.duration;
        }

        const { error: courseError } = await supabaseClient
          .from("enrollment")
          .insert([
            {
              learner_id: learnerId,
              course_id: courseId,
              payment_id: paymentRecord.id,
              status: "pending",
              payment_status: "pending",
              installment_mode: installmentType,
              installment1_amount: installment1Amount,
              installment2_amount: installment2Amount,
              amount: enrollmentTotal,
              unlocked_lessons:
                installmentType === "first_half"
                  ? getHalfPaymentLessons(courseHours)
                  : [],
            },
          ]);

        if (courseError) throw courseError;
      }
    }

    // 3b. Handle demo payment
    if (paymentType === "demo") {
      // Enforce demo cap: max 4 completed demos per learner
      const { data: existingDemos } = await supabaseClient
        .from("payment")
        .select("id")
        .eq("learner_id", learnerId)
        .eq("payment_type", "demo")
        .eq("status", "completed");
      if ((existingDemos?.length ?? 0) >= 4) {
        throw new Error(
          "Demo limit reached (max 4). Please choose a course or topup instead.",
        );
      }

      // Idempotent: reuse an existing pending demo enrollment (from an
      // abandoned payment) instead of inserting a duplicate.
      const { data: existingPendingDemo } = await supabaseClient
        .from("enrollment")
        .select("id")
        .eq("learner_id", learnerId)
        .is("course_id", null)
        .neq("payment_status", "full_paid")
        .filter("progress->>type", "eq", "demo")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existingPendingDemo) {
        const { error: demoUpdateError } = await supabaseClient
          .from("enrollment")
          .update({
            payment_id: paymentRecord.id,
            status: "pending",
            payment_status: "pending",
            installment_mode: "full",
            unlocked_lessons: [1],
            progress: { type: "demo", total_hours: 1 },
          })
          .eq("id", existingPendingDemo.id);
        if (demoUpdateError) throw demoUpdateError;
      } else {
        const { error: demoError } = await supabaseClient
          .from("enrollment")
          .insert([
            {
              learner_id: learnerId,
              course_id: null,
              payment_id: paymentRecord.id,
              status: "pending",
              payment_status: "pending",
              installment_mode: "full",
              unlocked_lessons: [1],
              progress: { type: "demo", total_hours: 1 },
            },
          ]);
        if (demoError) throw demoError;
      }
    }

    // 3b-topup. Handle topup payment (N × ₹599 hours)
    if (paymentType === "topup") {
      const topupHours = Math.max(1, totalHours || 1);
      const topupUnlocked = Array.from({ length: topupHours }, (_, i) => i + 1);

      const { data: existingPendingTopup } = await supabaseClient
        .from("enrollment")
        .select("id")
        .eq("learner_id", learnerId)
        .is("course_id", null)
        .neq("payment_status", "full_paid")
        .filter("progress->>type", "eq", "topup")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existingPendingTopup) {
        const { error: topupUpdateError } = await supabaseClient
          .from("enrollment")
          .update({
            payment_id: paymentRecord.id,
            status: "pending",
            payment_status: "pending",
            installment_mode: "full",
            unlocked_lessons: topupUnlocked,
            progress: { type: "topup", total_hours: topupHours },
          })
          .eq("id", existingPendingTopup.id);
        if (topupUpdateError) throw topupUpdateError;
      } else {
        const { error: topupError } = await supabaseClient
          .from("enrollment")
          .insert([
            {
              learner_id: learnerId,
              course_id: null,
              payment_id: paymentRecord.id,
              status: "pending",
              payment_status: "pending",
              installment_mode: "full",
              unlocked_lessons: topupUnlocked,
              progress: { type: "topup", total_hours: topupHours },
            },
          ]);
        if (topupError) throw topupError;
      }
    }

    // 3c. Handle custom course payment
    if (paymentType === "custom") {
      // Reuse an existing pending custom enrollment (e.g. one an admin built and
      // sent a payment link for) instead of inserting a duplicate — mirrors the
      // demo/topup reuse pattern above. A locked/admin link won't resend the
      // modules, so fall back to whatever the enrollment already recorded.
      const { data: existingPendingCustom } = await supabaseClient
        .from("enrollment")
        .select(
          "id, progress, amount, installment1_amount, installment2_amount",
        )
        .eq("learner_id", learnerId)
        .is("course_id", null)
        .neq("payment_status", "full_paid")
        .filter("progress->>type", "eq", "custom")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      const existingProgress =
        (existingPendingCustom?.progress as {
          selected_modules?: string[];
          total_hours?: number;
          module_prices?: Record<string, number>;
        } | null) || null;
      const mergedModules =
        selectedModules && selectedModules.length > 0
          ? selectedModules
          : existingProgress?.selected_modules || [];
      const mergedHours = totalHours || existingProgress?.total_hours || 0;

      const lessonsToUnlock = Math.min(Math.ceil((mergedHours || 0) / 1), 10);
      const unlockedLessons = Array.from(
        { length: lessonsToUnlock },
        (_, i) => i + 1,
      );

      if (existingPendingCustom) {
        // Reject a tampered amount against the price the admin set up.
        assertAmountMatchesEnrollment(
          amount,
          existingPendingCustom,
          installmentType,
        );

        const { error: customUpdateError } = await supabaseClient
          .from("enrollment")
          .update({
            payment_id: paymentRecord.id,
            status: "pending",
            payment_status: "pending",
            installment_mode: installmentType || "full",
            // Fall back to the admin-set installment split when a locked link
            // doesn't resend it.
            installment1_amount:
              installment1Amount ||
              existingPendingCustom.installment1_amount ||
              null,
            installment2_amount:
              installment2Amount ||
              existingPendingCustom.installment2_amount ||
              null,
            // Backfill only — an admin-built custom course carries the price
            // ops negotiated, and that wins over anything the client sends.
            amount: existingPendingCustom.amount || enrollmentTotal,
            unlocked_lessons:
              installmentType === "first_half"
                ? getHalfPaymentLessons(mergedHours || 10)
                : unlockedLessons,
            progress: {
              type: "custom",
              selected_modules: mergedModules,
              total_hours: mergedHours,
              // Preserve the admin's per-module pricing breakdown across the
              // payment update instead of dropping it.
              module_prices: existingProgress?.module_prices || {},
              is_demo_upgrade: isDemoUpgrade || false,
            },
          })
          .eq("id", existingPendingCustom.id);

        if (customUpdateError) throw customUpdateError;
      } else if (selectedModules && selectedModules.length > 0) {
        // No existing enrollment — a brand-new custom flow started by the learner.
        const { error: customError } = await supabaseClient
          .from("enrollment")
          .insert([
            {
              learner_id: learnerId,
              course_id: null,
              payment_id: paymentRecord.id,
              status: "pending",
              payment_status: "pending",
              installment_mode: installmentType || "full",
              installment1_amount: installment1Amount,
              installment2_amount: installment2Amount,
              amount: enrollmentTotal,
              unlocked_lessons:
                installmentType === "first_half"
                  ? getHalfPaymentLessons(mergedHours || 10)
                  : unlockedLessons,
              progress: {
                type: "custom",
                selected_modules: selectedModules,
                total_hours: mergedHours,
                is_demo_upgrade: isDemoUpgrade || false,
              },
            },
          ]);

        if (customError) throw customError;
      }
    }

    // 4. Get Orange PG configuration from environment
    const merchantId = Deno.env.get("ORANGE_PG_MERCHANT_ID") ?? "";
    const aggregatorId = Deno.env.get("ORANGE_PG_AGGREGATOR_ID") ?? "";
    const secretKey = Deno.env.get("ORANGE_PG_SECRET_KEY") ?? "";
    const initiateSaleUrl =
      Deno.env.get("ORANGE_PG_INITIATE_SALE_URL") ??
      "https://pgpay.icicibank.com/pg/api/v2/initiateSale";
    // Trim returnURL to remove any trailing whitespace
    const returnURL = (Deno.env.get("PAYMENT_RETURN_URL") ?? "").trim();

    // 5. Prepare Orange PG request data
    const merchantTxnNo = `ORD-${paymentRecord.id}`;
    const txnDate = formatTxnDate();
    const customerMobileNo = phone.startsWith("91") ? phone : `91${phone}`;

    // Build hash data - ALL fields sent in request (except secureHash) must be included
    // Fields sorted alphabetically, values concatenated, then HMAC-SHA256
    const hashData: Record<string, string> = {
      addlParam1: installmentType || "full",
      addlParam2: paymentType || "course",
      aggregatorID: aggregatorId,
      amount: amount.toFixed(2),
      currencyCode: "356",
      customerEmailID: email,
      customerMobileNo: customerMobileNo,
      customerName: name,
      merchantId: merchantId,
      merchantTxnNo: merchantTxnNo,
      payType: "0",
      returnURL: returnURL,
      transactionType: "SALE",
      txnDate: txnDate,
    };

    console.log("Hash data:", JSON.stringify(hashData, null, 2));

    // 6. Generate secure hash using HMAC-SHA256
    const secureHash = await generateSecureHash(hashData, secretKey);
    console.log("Generated secureHash:", secureHash);

    // 7. Build final request with all fields including aggregatorID
    const finalRequest = {
      merchantId: merchantId,
      aggregatorID: aggregatorId,
      merchantTxnNo: merchantTxnNo,
      amount: amount.toFixed(2),
      currencyCode: "356",
      payType: "0",
      customerEmailID: email,
      transactionType: "SALE",
      returnURL: returnURL,
      txnDate: txnDate,
      customerMobileNo: customerMobileNo,
      customerName: name,
      addlParam1: installmentType || "full",
      addlParam2: paymentType || "course",
      secureHash: secureHash,
    };

    console.log(
      "Orange PG Request data:",
      JSON.stringify(finalRequest, null, 2),
    );

    // 8. Call Orange PG InitiateSale API
    const response = await fetch(initiateSaleUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(finalRequest),
    });

    const responseText = await response.text();
    console.log("Orange PG Response Status:", response.status);
    console.log("Orange PG Response:", responseText);

    let pgResponse;
    try {
      pgResponse = JSON.parse(responseText);
    } catch {
      throw new Error(`Invalid response from payment gateway: ${responseText}`);
    }

    // 9. Check if InitiateSale was successful
    if (pgResponse.responseCode !== "R1000") {
      throw new Error(
        `Payment initiation failed: ${pgResponse.responseDescription || pgResponse.respDescription || pgResponse.responseCode}`,
      );
    }

    // 10. Build redirect URL
    const redirectUrl = `${pgResponse.redirectURI}?tranCtx=${pgResponse.tranCtx}`;

    // 11. Update payment record with transaction context (only gateway_reference exists in table)
    const { error: updateError } = await supabaseClient
      .from("payment")
      .update({
        gateway_reference: pgResponse.tranCtx,
      })
      .eq("id", paymentRecord.id);

    if (updateError) {
      console.error("Error updating payment with tranCtx:", updateError);
    }

    console.log("Payment initiated successfully:", {
      paymentId: paymentRecord.id,
      merchantTxnNo,
      tranCtx: pgResponse.tranCtx,
    });

    // 12. Return redirect URL for frontend
    return new Response(
      JSON.stringify({
        success: true,
        redirectUrl: redirectUrl,
        merchantTxnNo: merchantTxnNo,
        tranCtx: pgResponse.tranCtx,
      }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("Error processing payment", error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
