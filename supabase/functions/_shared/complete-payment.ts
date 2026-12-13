import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";

import { isLicenceEnrollment } from "./licence.ts";

function getHalfPaymentLessons(totalHours: number): number[] {
  if (totalHours <= 1) return [1];
  if (totalHours === 2) return [1];
  const count = totalHours - 2;
  return Array.from({ length: count }, (_, i) => i + 1);
}

/**
 * How many of an upgraded course's hours the learner's completed demos already
 * cover. Each demo is 1 hr of car time and its price is credited against the
 * course price on upgrade, so the hour comes off the course too — otherwise
 * the learner pays for N hours and drives N+1. Applies to every upgrade
 * target: Beginner, specialty and custom courses alike.
 *
 * Counts "upgraded" alongside "completed" — a demo payment flips
 * completed -> upgraded when the upgrade order is created, so counting only
 * "completed" would lose the credit for exactly the population this exists for.
 *
 * Clamped to leave at least one course hour, so a 2-hr specialty course after
 * one demo schedules its 2nd hour instead of collapsing to nothing.
 *
 * Mirrors demoLessonOffsetFor() in src/constants/courses.ts and the copy in
 * payment-callback/index.ts — keep the three in sync.
 */
async function getDemoLessonOffset(
  supabaseClient: SupabaseClient,
  learnerId: string,
  totalHours: number,
): Promise<number> {
  const { data: demoPayments } = await supabaseClient
    .from("payment")
    .select("id")
    .eq("learner_id", learnerId)
    .eq("payment_type", "demo")
    .in("status", ["completed", "upgraded"]);

  return Math.min(demoPayments?.length ?? 0, Math.max(0, totalHours - 1));
}

async function computeUnlockTargets(
  supabaseClient: SupabaseClient,
  enrollment: any,
  paymentType: string,
  learnerId: string,
): Promise<{ halfUnlock: number[]; fullUnlock: number[]; remainingLessons: number }> {
  if (paymentType === "custom") {
    const totalHours = enrollment.progress?.total_hours || 10;
    const purchasedLessons = Math.min(Math.ceil(totalHours / 1), 10);
    const customDemoSkip = await getDemoLessonOffset(
      supabaseClient,
      learnerId,
      purchasedLessons,
    );
    const remainingLessons = Math.max(1, purchasedLessons - customDemoSkip);
    return {
      halfUnlock: getHalfPaymentLessons(remainingLessons),
      fullUnlock: Array.from({ length: remainingLessons }, (_, i) => i + 1),
      remainingLessons,
    };
  }

  let totalCourseLessons = enrollment.progress?.total_hours || 10;
  if (enrollment.course_id) {
    const { data: courseRow } = await supabaseClient
      .from("Courses")
      .select("total_lessons, duration")
      .eq("id", enrollment.course_id)
      .maybeSingle();
    totalCourseLessons =
      courseRow?.total_lessons || courseRow?.duration || totalCourseLessons;
  }
  const demoSkip = await getDemoLessonOffset(
    supabaseClient,
    learnerId,
    totalCourseLessons,
  );
  const remainingLessons = Math.max(1, totalCourseLessons - demoSkip);
  return {
    halfUnlock: getHalfPaymentLessons(remainingLessons).map((n) => n + demoSkip),
    fullUnlock: Array.from(
      { length: remainingLessons },
      (_, i) => i + 1 + demoSkip,
    ),
    remainingLessons,
  };
}

export interface CompletePaymentResult {
  alreadyCompleted: boolean;
  paymentId: string;
  paymentType: string;
  learnerId: string;
}

/**
 * Resolve the enrollment a payment belongs to.
 *
 * The order-creation step normally writes enrollment.payment_id, but that
 * write is not guaranteed: create-razorpay-order used to ignore its error, and
 * a failure left the payment and the enrollment unlinked. completePayment then
 * marked the payment completed but could not find the enrollment, and every
 * later retry returned "already completed" without repairing it.
 *
 * Prefer payment.enrollment_id, then fall back to enrollment.payment_id.
 */
async function findEnrollmentForPayment(
  supabaseClient: SupabaseClient,
  payment: { id: string; enrollment_id?: string | null },
): Promise<any | null> {
  if (payment.enrollment_id) {
    const { data, error } = await supabaseClient
      .from("enrollment")
      .select("*")
      .eq("id", payment.enrollment_id)
      .maybeSingle();
    if (error) throw error;
    if (data) return data;
  }

  const { data, error } = await supabaseClient
    .from("enrollment")
    .select("*")
    .eq("payment_id", payment.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * Repair a payment that is already marked `completed` but whose enrollment was
 * never updated (the historical "paid but Payment Tracker still pending" lag).
 *
 * Idempotent and side-effect free: it only links/activates the enrollment and
 * aligns payment_status/unlocked_lessons. It never sends messages and never
 * creates scheduling requests, so it is safe to run on every webhook/verify
 * retry.
 */
async function reconcileCompletedPayment(
  supabaseClient: SupabaseClient,
  payment: {
    id: string;
    learner_id: string;
    enrollment_id?: string | null;
    payment_type: string | null;
    installment_type: string | null;
  },
): Promise<void> {
  const paymentType = payment.payment_type || "course";
  if (!["course", "custom", "demo", "topup"].includes(paymentType)) return;

  const enrollment = await findEnrollmentForPayment(supabaseClient, payment);
  if (!enrollment) {
    console.error("Reconcile: no enrollment found for payment", payment.id);
    return;
  }

  // Cumulative course payments are reconciled atomically by the payment ledger
  // trigger, including retries. A callback's installment label must not replace
  // the saved quote, paid total, or lesson entitlement.
  if (enrollment.payment_plan === "staged") return;

  const patch: Record<string, unknown> = {};
  if (enrollment.payment_id !== payment.id) patch.payment_id = payment.id;
  if (enrollment.status !== "active") patch.status = "active";

  if (paymentType === "course" && isLicenceEnrollment(enrollment)) {
    // A retry of a licence-only payment must never create driving lessons.
    if (enrollment.payment_status !== "full_paid") {
      patch.payment_status = "full_paid";
    }
  } else if (paymentType === "demo") {
    if (enrollment.payment_status !== "full_paid") {
      patch.payment_status = "full_paid";
    }
    if (
      !Array.isArray(enrollment.unlocked_lessons) ||
      enrollment.unlocked_lessons.length === 0
    ) {
      patch.unlocked_lessons = [1];
    }
  } else if (paymentType === "topup") {
    if (enrollment.payment_status !== "full_paid") {
      patch.payment_status = "full_paid";
    }
    if (
      !Array.isArray(enrollment.unlocked_lessons) ||
      enrollment.unlocked_lessons.length === 0
    ) {
      const hours =
        enrollment.progress?.total_hours ||
        Math.max(1, Math.round(Number(enrollment.amount) || 1));
      patch.unlocked_lessons = Array.from(
        { length: hours },
        (_, i) => i + 1,
      );
    }
  } else {
    const installment = payment.installment_type || "full";
    const expected = installment === "first_half" ? "half_paid" : "full_paid";
    // Never downgrade a fully paid enrollment.
    if (
      enrollment.payment_status !== "full_paid" &&
      enrollment.payment_status !== expected
    ) {
      patch.payment_status = expected;
    }

    const effectiveStatus =
      (patch.payment_status as string | undefined) || enrollment.payment_status;
    const expectsFullUnlock =
      effectiveStatus === "full_paid" ||
      installment === "full" ||
      installment === "second_half";
    const currentUnlocked: number[] = Array.isArray(enrollment.unlocked_lessons)
      ? enrollment.unlocked_lessons
      : [];

    if (expectsFullUnlock || currentUnlocked.length === 0) {
      const { halfUnlock, fullUnlock } = await computeUnlockTargets(
        supabaseClient,
        enrollment,
        paymentType,
        payment.learner_id,
      );
      if (expectsFullUnlock) {
        const missingFull = fullUnlock.some(
          (lessonNum) => !currentUnlocked.includes(lessonNum),
        );
        if (missingFull) {
          patch.unlocked_lessons = fullUnlock;
        }
      } else {
        patch.unlocked_lessons = halfUnlock;
      }
    }
  }

  if (Object.keys(patch).length > 0) {
    const { error } = await supabaseClient
      .from("enrollment")
      .update(patch)
      .eq("id", enrollment.id);
    if (error) throw error;
  }
}

/**
 * Marks a payment as completed and runs all downstream updates
 * (enrollment, schedules, reschedule_requests, thank-you message).
 *
 * Idempotent: if the payment is already "completed", returns early
 * without modifying any state. Safe to call from multiple paths
 * (frontend verify, webhook, admin recovery).
 *
 * Shared by verify-razorpay-payment, razorpay-webhook, and
 * recover-razorpay-payment.
 */
export async function completePayment(
  supabaseClient: SupabaseClient,
  paymentId: string,
  gatewayReference: string,
): Promise<CompletePaymentResult> {
  const { data: payment, error: paymentError } = await supabaseClient
    .from("payment")
    .select(
      `
      id,
      learner_id,
      payment_type,
      amount,
      installment_type,
      status,
      enrollment_id,
      Learner (
        phone
      )
    `,
    )
    .eq("id", paymentId)
    .single();

  if (paymentError || !payment) {
    throw new Error(`Payment not found: ${paymentId}`);
  }

  if (payment.status === "completed") {
    // A previous attempt marked the payment completed but may have failed
    // before updating the enrollment. Repair it and return.
    await reconcileCompletedPayment(supabaseClient, payment);
    return {
      alreadyCompleted: true,
      paymentId,
      paymentType: payment.payment_type || "course",
      learnerId: payment.learner_id,
    };
  }

  // Claim the completion atomically. Only one caller (browser verify, webhook,
  // admin recovery) may run the downstream updates; a concurrent caller loses
  // the claim and reconciles instead of double-applying them.
  const { data: claimed, error: claimError } = await supabaseClient
    .from("payment")
    .update({ status: "completed", gateway_reference: gatewayReference })
    .eq("id", paymentId)
    .neq("status", "completed")
    .select("id");

  if (claimError) throw claimError;
  if (!claimed || claimed.length === 0) {
    await reconcileCompletedPayment(supabaseClient, payment);
    return {
      alreadyCompleted: true,
      paymentId,
      paymentType: payment.payment_type || "course",
      learnerId: payment.learner_id,
    };
  }

  const installmentType = payment.installment_type || "full";
  const paymentType = payment.payment_type || "course";

  // A licence service (rto_only) has no course and no lessons: mark it paid
  // and stop. The course branch below would unlock phantom lessons, rewrite
  // `progress` and open an LL journey.
  let licenceHandled = false;
  let stagedHandled = false;
  if (paymentType === "course") {
    let licenceRow = null;
    let licenceQueryError: unknown = null;
    try {
      licenceRow = await findEnrollmentForPayment(supabaseClient, payment);
    } catch (err) {
      licenceQueryError = err;
      console.error("Licence enrollment lookup failed:", err);
    }
    // Never let this lookup break an ordinary course payment: on any error
    // fall through to the unchanged course branch below.
    stagedHandled = !licenceQueryError && licenceRow?.payment_plan === "staged";
    if (!licenceQueryError && isLicenceEnrollment(licenceRow)) {
      const { error: licenceUpdateError } = await supabaseClient
        .from("enrollment")
        .update({
          payment_id: paymentId,
          payment_status: "full_paid",
          status: "active",
        })
        .eq("id", licenceRow.id);
      if (licenceUpdateError) throw licenceUpdateError;
      licenceHandled = true;
    }
  }

  if (licenceHandled || stagedHandled) {
    // Licence handled above; cumulative course balance/access handled by SQL.
  } else if (paymentType === "course") {
    const enrollment = await findEnrollmentForPayment(
      supabaseClient,
      payment,
    );
    if (!enrollment) throw new Error("Enrollment record not found");

    let newPaymentStatus = enrollment.payment_status;
    let unlockedLessons = enrollment.unlocked_lessons || [];

    const { halfUnlock, fullUnlock } = await computeUnlockTargets(
      supabaseClient,
      enrollment,
      "course",
      payment.learner_id,
    );

    if (installmentType === "full") {
      unlockedLessons = fullUnlock;
      newPaymentStatus = "full_paid";
    } else if (installmentType === "first_half") {
      unlockedLessons = halfUnlock;
      newPaymentStatus = "half_paid";
    } else if (
      installmentType === "second_half" &&
      (enrollment.payment_status === "half_paid" ||
        enrollment.payment_status === "full_paid")
    ) {
      unlockedLessons = fullUnlock;
      newPaymentStatus = "full_paid";
    }

    const { error: enrollmentError } = await supabaseClient
      .from("enrollment")
      .update({
        payment_id: paymentId,
        payment_status: newPaymentStatus,
        unlocked_lessons: unlockedLessons,
        status: "active",
        progress: {
          completed_lessons: enrollment.progress?.completed_lessons || [],
          current_lesson: enrollment.progress?.current_lesson || 1,
          last_accessed: new Date().toISOString(),
        },
      })
      .eq("id", enrollment.id);
    if (enrollmentError) throw enrollmentError;
  } else if (paymentType === "reschedule") {
    const { error: scheduleError } = await supabaseClient
      .from("Schedule")
      .update({ status: "confirmed", payment_confirmed: true })
      .eq("payment_id", paymentId);
    if (scheduleError) throw scheduleError;
  } else if (paymentType === "demo") {
    const enrollment = await findEnrollmentForPayment(
      supabaseClient,
      payment,
    );

    const demoProgress = {
      type: "demo",
      total_hours: 1,
      completed_lessons: [],
      current_lesson: 1,
      last_accessed: new Date().toISOString(),
    };

    if (!enrollment) {
      const { error: recreateError } = await supabaseClient
        .from("enrollment")
        .insert([
          {
            learner_id: payment.learner_id,
            course_id: null,
            payment_id: paymentId,
            status: "active",
            payment_status: "full_paid",
            installment_mode: "full",
            unlocked_lessons: [1],
            progress: demoProgress,
          },
        ]);
      if (recreateError) throw recreateError;
    } else {
      const { error: enrollmentError } = await supabaseClient
        .from("enrollment")
        .update({
          payment_id: paymentId,
          payment_status: "full_paid",
          unlocked_lessons: [1],
          status: "active",
          progress: demoProgress,
        })
        .eq("id", enrollment.id);
      if (enrollmentError) throw enrollmentError;
    }

    const { data: prePaidSchedules } = await supabaseClient
      .from("Schedule")
      .select("id")
      .eq("learner_id", payment.learner_id)
      .eq("status", "pending_payment");

    if (prePaidSchedules && prePaidSchedules.length > 0) {
      await supabaseClient
        .from("Schedule")
        .update({ status: "booked" })
        .eq("learner_id", payment.learner_id)
        .eq("status", "pending_payment");
    } else {
      const { data: existingReq } = await supabaseClient
        .from("reschedule_requests")
        .select("id")
        .eq("learner_id", payment.learner_id)
        .eq("type", "new")
        .eq("status", "pending")
        .maybeSingle();
      if (!existingReq) {
        await supabaseClient.from("reschedule_requests").insert({
          learner_id: payment.learner_id,
          lesson_ids: ["virtual-lesson-1"],
          amount: 0,
          status: "pending",
          type: "new",
        });
      }
    }
  } else if (paymentType === "topup") {
    const enrollment = await findEnrollmentForPayment(
      supabaseClient,
      payment,
    );

    const topupHours =
      enrollment?.progress?.total_hours ||
      Math.max(1, Math.round((payment.amount || 1) / 1));
    const unlockedLessons = Array.from({ length: topupHours }, (_, i) => i + 1);
    const topupProgress = {
      type: "topup",
      total_hours: topupHours,
      completed_lessons: [],
      current_lesson: 1,
      last_accessed: new Date().toISOString(),
    };

    if (!enrollment) {
      const { error: recreateError } = await supabaseClient
        .from("enrollment")
        .insert([
          {
            learner_id: payment.learner_id,
            course_id: null,
            payment_id: paymentId,
            status: "active",
            payment_status: "full_paid",
            installment_mode: "full",
            unlocked_lessons: unlockedLessons,
            progress: topupProgress,
          },
        ]);
      if (recreateError) throw recreateError;
    } else {
      const { error: enrollmentError } = await supabaseClient
        .from("enrollment")
        .update({
          payment_id: paymentId,
          payment_status: "full_paid",
          unlocked_lessons: unlockedLessons,
          status: "active",
          progress: topupProgress,
        })
        .eq("id", enrollment.id);
      if (enrollmentError) throw enrollmentError;
    }

    const { data: prePaidTopupSchedules } = await supabaseClient
      .from("Schedule")
      .select("id")
      .eq("learner_id", payment.learner_id)
      .eq("status", "pending_payment");

    if (prePaidTopupSchedules && prePaidTopupSchedules.length > 0) {
      await supabaseClient
        .from("Schedule")
        .update({ status: "booked" })
        .eq("learner_id", payment.learner_id)
        .eq("status", "pending_payment");
    } else {
      // Don't create a second pending "new" request if one already exists —
      // this payment path can run twice (webhook + client callback), and a
      // duplicate pending request leaks the learner into the admin New
      // Schedules tab even after they've been scheduled.
      const { data: existingReq } = await supabaseClient
        .from("reschedule_requests")
        .select("id")
        .eq("learner_id", payment.learner_id)
        .eq("type", "new")
        .eq("status", "pending")
        .maybeSingle();
      if (!existingReq) {
        const lessonIds = Array.from(
          { length: topupHours },
          (_, i) => `virtual-lesson-${i + 1}`,
        );
        await supabaseClient.from("reschedule_requests").insert({
          learner_id: payment.learner_id,
          lesson_ids: lessonIds,
          amount: 0,
          status: "pending",
          type: "new",
        });
      }
    }
  } else if (paymentType === "custom") {
    const enrollment = await findEnrollmentForPayment(
      supabaseClient,
      payment,
    );
    if (!enrollment) throw new Error("Custom enrollment not found");

    const { halfUnlock, fullUnlock, remainingLessons: lessonsToUnlock } =
      await computeUnlockTargets(
        supabaseClient,
        enrollment,
        "custom",
        payment.learner_id,
      );
    let unlockedLessons = enrollment.unlocked_lessons || [];
    let newPaymentStatus = enrollment.payment_status;

    if (installmentType === "full") {
      unlockedLessons = fullUnlock;
      newPaymentStatus = "full_paid";
    } else if (installmentType === "first_half") {
      // Half of the hours actually being delivered, not of the purchased
      // total — otherwise a demo-credited course unlocks an hour it no
      // longer has.
      unlockedLessons = halfUnlock;
      newPaymentStatus = "half_paid";
    } else if (
      installmentType === "second_half" &&
      (enrollment.payment_status === "half_paid" ||
        enrollment.payment_status === "full_paid")
    ) {
      unlockedLessons = fullUnlock;
      newPaymentStatus = "full_paid";
    }

    const { error: enrollmentError } = await supabaseClient
      .from("enrollment")
      .update({
        payment_id: paymentId,
        payment_status: newPaymentStatus,
        unlocked_lessons: unlockedLessons,
        status: "active",
        progress: {
          ...enrollment.progress,
          completed_lessons: enrollment.progress?.completed_lessons || [],
          current_lesson: enrollment.progress?.current_lesson || 1,
          last_accessed: new Date().toISOString(),
        },
      })
      .eq("id", enrollment.id);
    if (enrollmentError) throw enrollmentError;

    // The admin scheduler has no Courses/Lesson rows to fall back on for a
    // custom course (course_id is NULL), so reschedule_requests.lesson_ids is
    // the ONLY signal for how many hours to schedule — see CreateSchedule's
    // isVirtualLessons branch. Without this, a demo->custom upgrade left the
    // demo's stale ["virtual-lesson-1"] request in place and every custom
    // course looked like a single 1-hour lesson on the admin side.
    //
    // Always list ALL deliverable lessons regardless of installment state:
    // unlike the learner-facing unlocked_lessons, the admin schedules the whole
    // custom course up front even when only the first installment is paid.
    // "Deliverable" is purchased hours minus demo hours already driven.
    const customLessonIds = Array.from(
      { length: lessonsToUnlock },
      (_, i) => `virtual-lesson-${i + 1}`,
    );
    // Update rather than skip when a pending request already exists — the
    // stale 1-lesson demo request IS the bug, so a !existingReq guard (as used
    // by the demo/topup branches) would silently preserve it.
    const { data: existingCustomReq } = await supabaseClient
      .from("reschedule_requests")
      .select("id")
      .eq("learner_id", payment.learner_id)
      .eq("type", "new")
      .eq("status", "pending")
      .maybeSingle();

    if (existingCustomReq) {
      await supabaseClient
        .from("reschedule_requests")
        .update({ lesson_ids: customLessonIds })
        .eq("id", existingCustomReq.id);
    } else {
      await supabaseClient.from("reschedule_requests").insert({
        learner_id: payment.learner_id,
        lesson_ids: customLessonIds,
        amount: 0,
        status: "pending",
        type: "new",
      });
    }
  }

  // LL-first learners: open their LL->DL journey at "Payment Received" so the
  // homepage shows the Fill-LL-Form state and the day-1/day-2 form reminders
  // (ll-flow-reminders) anchor to the payment date. Skipped for learners who
  // already hold an LL/DL or already have an active application.
  if (
    !licenceHandled && !stagedHandled &&
    (paymentType === "course" || paymentType === "custom")
  ) {
    try {
      const { data: learnerFlags } = await supabaseClient
        .from("Learner")
        .select("has_a_DL, LL_received")
        .eq("id", payment.learner_id)
        .single();

      if (!learnerFlags?.has_a_DL && !learnerFlags?.LL_received) {
        const { data: activeApp } = await supabaseClient
          .from("ll_applications")
          .select("id")
          .eq("learner_id", payment.learner_id)
          .not("status", "in", "(dl_delivered,closed)")
          .maybeSingle();

        if (!activeApp) {
          const { data: created, error: createError } = await supabaseClient
            .from("ll_applications")
            .insert({
              learner_id: payment.learner_id,
              services: ["ll"],
              status: "payment_received",
            })
            .select("id")
            .single();
          if (createError) throw createError;
          await supabaseClient.from("ll_pipeline_events").insert({
            application_id: created.id,
            learner_id: payment.learner_id,
            event_type: "status_change",
            to_status: "payment_received",
            actor_name: "System",
            note: "Journey opened automatically on course payment",
          });
        }
      }
    } catch (llErr) {
      // Never let journey bookkeeping fail the payment completion.
      console.error("Error opening LL application:", llErr);
    }
  }

  try {
    await supabaseClient.functions.invoke("send-message", {
      body: {
        message_type: "WEBAPP_THANK_YOU_FOR_PAYMENT_GENERIC",
        learner_id: payment.learner_id,
        payment_amount: payment.amount,
      },
    });
  } catch (msgErr) {
    console.error("Error invoking send-message:", msgErr);
  }

  return {
    alreadyCompleted: false,
    paymentId,
    paymentType,
    learnerId: payment.learner_id,
  };
}
