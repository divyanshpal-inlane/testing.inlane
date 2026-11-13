// Pin a bundled native-Deno build: avoid npm cache races and a large remote
// import graph when the global map opens several instructor workers.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10?target=denonext&bundle";

import { loadReassignmentDetails } from "./reassignment-details.ts";
import {
  NotificationRequestError,
  sendReassignmentNotifications,
} from "./reassignment-notifications.ts";
import {
  affectedLearners,
  buildCoverageProgress,
  findAllInstructorReplacements,
  findOverrideReplacements,
  findRescheduleReplacements,
  formatReassignmentReason,
  hasAssignableSlot,
  isOpenNoReplacementCase,
  istTodayISO,
} from "./rules.generated.mjs";
import type {
  AffectedContext,
  ReallocationContext,
  ReallocationProgress,
} from "./types.generated.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
const schemaNotReady = (error: unknown) =>
  ["PGRST202", "PGRST205", "42883", "42P01", "42703"].includes(
    (error as { code?: string } | null)?.code ?? "",
  );
const uuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const env = (key: string) =>
  Deno.env.get(key) || Deno.env.get(`MY_${key}`) || "";

// Resolving an existing "No Replacement Found" case. Legacy action names below
// are kept for compatibility with the manual resolution workflow. These actions only
// ever UPDATE that escalation's case (through the same RPCs the rest of the
// feature uses); none can create one, so a class never gains a second open case.
const ESCALATION_ACTIONS = [
  "overrideSearch",
  "overrideAssign",
  "escalationRescheduleSearch",
  "escalationReschedule",
];
const NOTE_MIN = 3;
const NOTE_MAX = 480;
const IDENTITY_KEYS = [
  "id",
  "learner_id",
  "instructor_id",
  "date",
  "start_time",
  "end_time",
  "status",
] as const;

// Display-only: attach each listed instructor's registered `Instructor.address`
// and `areas` (the picker label). Eligibility, distance and ordering are decided
// entirely by the search before this runs; this read-only lookup never adds,
// drops or reorders a candidate. A broad search lists the whole roster, so ids
// are read in batches of 60 to keep each request small. A failed lookup degrades
// to "not recorded" rather than failing a valid search.
async function withAddresses<T extends { candidates: { id: string }[] }>(
  service: ReturnType<typeof createClient>,
  ranked: T,
): Promise<
  Omit<T, "candidates"> & {
    candidates: (T["candidates"][number] & {
      address: string | null;
      areas: string[];
    })[];
  }
> {
  const details = new Map<string, { address: string; areas: string[] }>();
  const ids = ranked.candidates.map((c) => c.id);
  for (let offset = 0; offset < ids.length; offset += 60) {
    const { data, error } = await service
      .from("Instructor")
      .select("id_instructor,address,areas")
      .in("id_instructor", ids.slice(offset, offset + 60));
    if (error) {
      console.error("Instructor address lookup failed", error);
      continue;
    }
    for (const row of data ?? []) {
      details.set(row.id_instructor, {
        address: typeof row.address === "string" ? row.address.trim() : "",
        areas: Array.isArray(row.areas)
          ? row.areas
              .filter((a: unknown): a is string => typeof a === "string")
              .map((a: string) => a.trim())
              .filter(Boolean)
          : [],
      });
    }
  }
  return {
    ...ranked,
    candidates: ranked.candidates.map((c) => ({
      ...c,
      address: details.get(c.id)?.address || null,
      areas: details.get(c.id)?.areas ?? [],
    })),
  };
}

// The assignment backend re-validates every save and refuses with a short code.
// Show Operations what that code means instead of the raw text. The code is
// returned too, and nothing here bypasses or relaxes the backend's decision.
const REFUSAL_REASONS: Record<string, string> = {
  trainer_unavailable:
    "The instructor is not available at this time: not confirmed active for the whole class (inactive or on break), on approved leave, or blocked by a calendar event.",
  no_available_slot:
    "The instructor has no free time for the whole class: another class, the travel buffer or the working hours get in the way.",
  trainer_capacity_full: "The instructor has reached their daily class limit.",
  customer_timing_mismatch:
    "This time clashes with the learner's availability, another of their classes, or the consecutive / two-hour class rules.",
  customer_preference_mismatch:
    "A mandatory learner requirement is not met (for example instructor gender), or this is a company-backup instructor, who is assigned by Operations only.",
  location_outside_service_area:
    "The learner's pickup location is outside this instructor's verified service area, which this type of assignment requires.",
  vehicle_mismatch:
    "This type of assignment requires a matching vehicle: the instructor has no car details, or their transmission differs from the learner's requirement.",
  language_mismatch:
    "This type of assignment requires a shared language, and this instructor does not speak the learner's requested language.",
  payment_operational_hold:
    "The class or learner is on a payment or operational hold.",
};
const refusalOf = (message: string) => {
  const code =
    /(?:Replacement unavailable|Assignment validation failed): ([a-z_]+)/.exec(
      message,
    )?.[1];
  return code && REFUSAL_REASONS[code]
    ? { code, message: REFUSAL_REASONS[code] }
    : null;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return response({});
  if (req.method !== "POST")
    return response({ error: "Method not allowed" }, 405);
  try {
    const url = env("SUPABASE_URL");
    const caller = createClient(url, env("SUPABASE_ANON_KEY"), {
      global: {
        headers: { Authorization: req.headers.get("Authorization") ?? "" },
      },
    });
    const { data: auth, error: authError } = await caller.auth.getUser();
    if (authError || !auth.user)
      return response({ error: "Sign in required" }, 401);
    const input = await req.json();
    if (
      ["myDecisions", "respondDecision", "prepareDecision"].includes(
        input.action,
      )
    )
      return response(
        {
          error:
            "Learner decisions are no longer used. Reallocation is managed by Operations.",
        },
        410,
      );
    const { data: permitted, error: permissionError } = await caller.rpc(
      "can_reallocate_trainers",
    );
    if (permissionError) throw permissionError;
    if (permitted !== true)
      return response({ error: "Admin/Support access required" }, 403);
    // Searches may persist one idempotent No Replacement case, never an assignment.
    if (
      [
        "assign",
        "retryNotifications",
        "confirm",
        "override",
        "alternatives",
      ].includes(input.action)
    )
      return response(
        {
          error:
            "The map only displays eligible instructors and available slots. Use the existing Operations workflow for assignment. Messaging is not available here.",
        },
        410,
      );
    const service = createClient(url, env("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    // Manual WhatsApp notification for ONE reallocated class. Assignment never
    // sends; this is the only path that delivers the reassignment messages.
    if (input.action === "sendReassignmentNotifications") {
      if (
        !Number.isSafeInteger(input.scheduleId) ||
        input.scheduleId < 1 ||
        (input.eventId !== undefined && !uuid(input.eventId))
      )
        return response({ error: "Invalid class or notification record" }, 400);
      try {
        return response(
          await sendReassignmentNotifications(service, {
            scheduleId: input.scheduleId,
            eventId: input.eventId,
            actorId: auth.user.id,
          }),
        );
      } catch (error) {
        if (error instanceof NotificationRequestError)
          return response({ error: error.message }, error.status);
        throw error;
      }
    }
    const affected = async (instructorId: string) => {
      const { data, error } = await service.rpc(
        "get_trainer_reallocation_progress",
        {
          p_instructor_id: instructorId,
        },
      );
      if (error) throw error;
      if (!data?.coverage) return null;
      const result = buildCoverageProgress(
        affectedLearners(data.coverage as AffectedContext),
        data as ReallocationProgress,
      );
      const learners = [];
      // Per-class audit facts (reason, responsible party, notifications).
      const details = await loadReassignmentDetails(
        service,
        result.learners.flatMap((item) => item.reallocatedClasses ?? []),
      );
      for (const item of result.learners) {
        // Discovery/progress are read-only; only committed records drive status.
        const l = item.learner;
        learners.push({
          ...item,
          reallocatedClasses: item.reallocatedClasses?.map((e) => ({
            ...e,
            details: details.get(e.schedule_id) ?? null,
            schedule: {
              id: e.schedule.id,
              learner_id: e.schedule.learner_id,
              instructor_id: e.schedule.instructor_id,
              date: e.schedule.date,
              start_time: e.schedule.start_time,
              end_time: e.schedule.end_time,
              status: e.schedule.status,
              isTentative: e.schedule.isTentative,
              started_at: e.schedule.started_at,
              ended_at: e.schedule.ended_at,
              pause_reason: e.schedule.pause_reason,
              payment_locked: e.schedule.payment_locked,
              course_id: e.schedule.course_id,
              lesson_id: e.schedule.lesson_id,
              enrollment_id: e.schedule.enrollment_id,
            },
          })),
          schedules: item.schedules.map((s) => ({
            id: s.id,
            learner_id: s.learner_id,
            instructor_id: s.instructor_id,
            date: s.date,
            start_time: s.start_time,
            end_time: s.end_time,
            status: s.status,
            isTentative: s.isTentative,
            started_at: s.started_at,
            ended_at: s.ended_at,
            pause_reason: s.pause_reason,
            payment_locked: s.payment_locked,
            course_id: s.course_id,
            lesson_id: s.lesson_id,
            enrollment_id: s.enrollment_id,
          })),
          learner: {
            id: l.id,
            name: l.name,
            enabled: l.enabled,
            pick_up_location: l.pick_up_location,
            area: l.area,
            address_lat: l.address_lat,
            address_lng: l.address_lng,
            remaining_classes: l.remaining_classes,
            prefers_two_hour_classes: l.prefers_two_hour_classes,
            coverage_preferences: l.coverage_preferences,
          },
        });
      }
      const i = result.instructor;
      return {
        learners,
        cases: (data.coverage.cases ?? []).map(
          (c: Record<string, unknown>) => ({
            id: c.id,
            learner_id: c.learner_id,
            schedule_id: c.schedule_id,
            status: c.status,
            escalation_reason: c.escalation_reason,
            created_at: c.created_at,
            updated_at: c.updated_at,
            no_replacement: c.no_replacement,
          }),
        ),
        history: result.history,
        instructor: {
          id_instructor: i.id_instructor,
          name: i.name,
          status: i.status,
          enabled: i.enabled,
          latitude: i.latitude,
          longitude: i.longitude,
          is_company_instructor: i.is_company_instructor,
          car_make: i.car_make,
          car_mode: i.car_mode,
        },
      };
    };
    if (input.action === "affected") {
      if (!uuid(input.instructorId))
        return response({ error: "Invalid instructor" }, 400);
      const data = await affected(input.instructorId);
      return data
        ? response(data)
        : response({ error: "Instructor not found" }, 404);
    }
    if (input.action === "affectedBatch") {
      // Share authentication, never business rules. Each member uses the exact
      // existing read-only progress projection. Bound work and isolate errors.
      if (
        !Array.isArray(input.instructorIds) ||
        input.instructorIds.length < 1 ||
        input.instructorIds.length > 12 ||
        !input.instructorIds.every(uuid) ||
        new Set(input.instructorIds).size !== input.instructorIds.length
      )
        return response(
          { error: "Invalid instructor batch (1–12 unique IDs)" },
          400,
        );
      const ids: string[] = input.instructorIds;
      const results = [];
      for (let start = 0; start < ids.length; start += 4) {
        results.push(
          ...(await Promise.all(
            ids.slice(start, start + 4).map(async (instructorId) => {
              try {
                const data = await affected(instructorId);
                return data
                  ? { instructorId, data }
                  : { instructorId, error: "Instructor not found" };
              } catch (error) {
                return {
                  instructorId,
                  error: schemaNotReady(error)
                    ? "Trainer reallocation backend setup is incomplete. Check the coverage and scheduling RPC setup before retrying."
                    : ((error as { message?: string })?.message ??
                      "Instructor coverage could not be loaded"),
                };
              }
            }),
          )),
        );
      }
      return response({ results });
    }
    if (
      !["search", "reschedule", ...ESCALATION_ACTIONS].includes(input.action) ||
      !Number.isSafeInteger(input.scheduleId) ||
      input.scheduleId < 1
    )
      return response({ error: "Invalid action or schedule" }, 400);
    const { data: snapshot, error: readError } = await service.rpc(
      "get_trainer_reallocation_context",
      { p_schedule_id: input.scheduleId, p_today: istTodayISO() },
    );
    if (readError) throw readError;
    const context = snapshot.context as ReallocationContext;
    const source = context.instructors.find(
      (i) => i.id_instructor === context.schedule.instructor_id,
    );
    const actionable =
      !!source &&
      !context.payment_locked &&
      context.enrollment?.status === "active" &&
      ["half_paid", "full_paid"].includes(
        context.enrollment.payment_status ?? "",
      ) &&
      context.active_case?.status !== "awaiting_acceptance" &&
      affectedLearners({
        instructor: source,
        learners: [context.learner],
        schedules: [context.schedule],
        leaves: context.leaves,
        detection_signals: context.detection_signals,
        cases: context.active_case ? [context.active_case] : [],
        history: [],
      }).learners.length > 0;
    if (ESCALATION_ACTIONS.includes(input.action)) {
      if (input.caseId !== undefined && !uuid(input.caseId))
        return response({ error: "Invalid escalation case" }, 400);
      if (
        input.caseId !== undefined &&
        input.caseId !== context.active_case?.id
      )
        return response(
          {
            error:
              "This escalation case changed. Refresh the queue before resolving.",
          },
          409,
        );
      if (!actionable || !isOpenNoReplacementCase(context.active_case))
        return response(
          {
            error:
              "This class has no open No Replacement escalation to resolve. Refresh the queue.",
          },
          409,
        );
      const override = input.action.startsWith("override");
      // Re-derived on every call. The browser never supplies eligibility,
      // timing, actor identity or a fingerprint.
      const options = override
        ? findOverrideReplacements(context)
        : findRescheduleReplacements(context);
      if (
        input.action === "overrideSearch" ||
        input.action === "escalationRescheduleSearch"
      )
        return response(await withAddresses(service, options));
      const note = typeof input.reason === "string" ? input.reason.trim() : "";
      if (
        !uuid(input.replacementId) ||
        note.length < NOTE_MIN ||
        note.length > NOTE_MAX
      )
        return response(
          {
            error: `Select an instructor and enter a reason (${NOTE_MIN}–${NOTE_MAX} characters).`,
          },
          400,
        );
      if (
        !input.expected ||
        !IDENTITY_KEYS.every(
          (key) =>
            input.expected[key] ===
            context.schedule[key as keyof typeof context.schedule],
        )
      )
        return response(
          {
            error:
              "The class changed. Refresh and select the instructor again.",
          },
          409,
        );
      const candidate = options.candidates.find(
        (c: { id: string }) => c.id === input.replacementId,
      );
      if (override) {
        // Same class, same date and time: only the instructor changes. Any
        // slot/date/time the browser sends is ignored, never trusted.
        if (
          !["booked", "reschedule_requested"].includes(
            context.schedule.status ?? "",
          )
        )
          return response(
            {
              error:
                "Manual override needs a booked class. Use Reschedule or the existing recovery workflow.",
            },
            409,
          );
        if (!candidate)
          return response(
            {
              error:
                "The selected instructor is no longer available at the original class time. Refresh the list.",
            },
            409,
          );
        // Runs as the signed-in user: the RPC re-checks Support permission,
        // the open escalation, the fresh fingerprint, payment and every
        // availability/double-booking rule (only the service area is relaxed).
        const { data, error } = await caller.rpc(
          "ops_override_trainer_coverage",
          {
            p_schedule_id: input.scheduleId,
            p_replacement_id: candidate.id,
            p_expected: Object.fromEntries(
              [
                "id",
                "instructor_id",
                "date",
                "start_time",
                "end_time",
                "status",
              ].map((key) => [
                key,
                context.schedule[key as keyof typeof context.schedule],
              ]),
            ),
            p_fingerprint: snapshot.fingerprint,
            p_note: note,
          },
        );
        if (error) throw error;
        return response({
          id: data?.id,
          schedule_id: data?.schedule_id,
          status: data?.status,
        });
      }
      // Reschedule: only an interval freshly returned by the learner-availability
      // matcher inside the reschedule window may be committed.
      const slot = candidate?.slots.find(
        (s: { date: string; start_time: string; end_time: string }) =>
          s.date === input.slot?.date &&
          s.start_time === input.slot?.start_time &&
          s.end_time === input.slot?.end_time,
      );
      if (!candidate || !slot)
        return response(
          {
            error:
              "The selected instructor or slot is no longer available, outside the reschedule window, or does not match learner availability. Refresh the list.",
          },
          409,
        );
      const { data, error } = await service.rpc("assign_trainer_slot", {
        p_schedule_id: input.scheduleId,
        p_replacement_id: candidate.id,
        p_date: slot.date,
        p_start: slot.start_time,
        p_end: slot.end_time,
        p_reason: `trainer_unavailable
${note}`,
        p_actor: auth.user.id,
        p_today: istTodayISO(),
        p_fingerprint: snapshot.fingerprint,
      });
      if (error) throw error;
      return response(data);
    }
    // EVERY active, non-backup instructor (no service-area / vehicle /
    // transmission / language exclusion, no early stop at a radius stage),
    // merged once per instructor with the unchanged class time. Instructors who
    // cannot take the class are listed with their reasons and NO slots. Commit
    // validation below uses this same fresh result, so only an interval that is
    // currently valid can be assigned.
    const ranked = findAllInstructorReplacements(context);
    if (input.action === "reschedule") {
      // Structured reason (code + responsible party + optional context). The
      // free-text `reason` remains for bulk reallocation.
      let auditReason: string | null = null;
      if (input.changeReason !== undefined) {
        const { data: catalog, error: catalogError } = await service
          .from("cancel_reasons")
          .select("code")
          .eq("active", true)
          .eq("category", "reassignment");
        if (catalogError) throw catalogError;
        const formatted = formatReassignmentReason(
          input.changeReason,
          new Set((catalog ?? []).map((row: { code: string }) => row.code)),
        );
        if (!formatted.ok) return response({ error: formatted.error }, 400);
        auditReason = formatted.text;
      }
      if (!actionable)
        return response(
          {
            error:
              "This class no longer needs reallocation. Refresh the queue.",
          },
          409,
        );
      if (
        !uuid(input.replacementId) ||
        (auditReason === null &&
          (typeof input.reason !== "string" ||
            !input.reason.trim() ||
            input.reason.trim().length > 480))
      )
        return response(
          {
            error:
              auditReason === null
                ? "Select an instructor and enter a reason (1–480 characters)."
                : "Select an instructor.",
          },
          400,
        );
      const expected = input.expected;
      if (
        !expected ||
        ![
          "id",
          "learner_id",
          "instructor_id",
          "date",
          "start_time",
          "end_time",
          "status",
        ].every(
          (key) =>
            expected[key] ===
            context.schedule[key as keyof typeof context.schedule],
        )
      )
        return response(
          {
            error:
              "The class changed. Refresh and select the instructor and slot again.",
          },
          409,
        );
      // Only an interval freshly returned by the canonical learner-preference /
      // instructor-availability matcher may be committed. Never trust browser
      // timing, eligibility flags, actor identity or a supplied fingerprint.
      const slot = ranked.candidates
        .find((c) => c.id === input.replacementId)
        ?.slots.find(
          (s) =>
            s.date === input.slot?.date &&
            s.start_time === input.slot?.start_time &&
            s.end_time === input.slot?.end_time,
        );
      if (!slot)
        return response(
          {
            error:
              "The selected instructor or slot is no longer available or does not match learner preferences. Refresh the list.",
          },
          409,
        );
      const assignment = {
        p_schedule_id: input.scheduleId,
        p_replacement_id: input.replacementId,
        p_date: slot.date,
        p_start: slot.start_time,
        p_end: slot.end_time,
        p_reason: auditReason ?? `trainer_unavailable\n${input.reason.trim()}`,
        p_actor: auth.user.id,
        p_today: istTodayISO(),
        p_fingerprint: snapshot.fingerprint,
      };
      // The standard assignment is validated by the database at the AFFECTED class
      // time (confirmed active for the whole class, no overlapping approved leave) and
      // without a service-area / vehicle / transmission / language blocker. Every
      // scheduling check, payment, company-backup and gender rule still runs, on a
      // fresh snapshot. Only this RPC does that; Manual Recovery keeps calling
      // assign_trainer_slot directly and is validated exactly as before.
      let { data, error } = await service.rpc(
        "assign_trainer_slot_standard",
        assignment,
      );
      // A database that does not have assign_trainer_slot_standard yet: fall back to
      // the strict validation assign_trainer_slot always applied. Never to anything
      // weaker than that.
      if (schemaNotReady(error))
        ({ data, error } = await service.rpc(
          "assign_trainer_slot",
          assignment,
        ));
      if (error) throw error;
      return response(data);
    }
    if (
      actionable &&
      ranked.marketSearchComplete === true &&
      ranked.stage === "service-area" &&
      // Listing an instructor is not assigning one: only a real slot counts.
      !ranked.candidates.some(hasAssignableSlot)
    ) {
      const { data: escalation, error } = await service.rpc(
        "mark_trainer_no_replacement",
        {
          p_schedule_id: input.scheduleId,
          p_fingerprint: snapshot.fingerprint,
          p_actor: auth.user.id,
          p_today: istTodayISO(),
          p_reason: JSON.stringify(ranked.reasonCodes ?? ranked.reasons),
        },
      );
      if (error) throw error;
      return response({ ...ranked, escalation });
    }
    return response(await withAddresses(service, ranked));
  } catch (error) {
    if (schemaNotReady(error))
      return response(
        {
          code: "TRAINER_REALLOCATION_NOT_CONFIGURED",
          error:
            "Trainer reallocation backend setup is incomplete. Check the coverage and scheduling RPC setup before retrying.",
        },
        503,
      );
    const code = (error as { code?: string })?.code;
    const message =
      error instanceof Error
        ? error.message
        : ((error as { message?: string })?.message ??
          "Trainer reallocation request failed");
    const refusal = refusalOf(message);
    return response(
      {
        error: refusal?.message ?? message,
        ...(refusal ? { reason: refusal.code } : {}),
      },
      code === "42501" ? 403 : 409,
    );
  }
});
