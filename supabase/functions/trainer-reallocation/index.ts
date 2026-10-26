// Pin a bundled native-Deno build: avoid npm cache races and a large remote
// import graph when the global map opens several instructor workers.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10?target=denonext&bundle";

import {
  canUseTrainerCoverage,
  trainerCoveragePermissions,
} from "../_shared/trainer-coverage-permissions.ts";
import { escalationQueueReply } from "./escalation-queue.ts";
import { afterCommittedReassignment } from "./reassignment-notifications.ts";
import {
  affectedLearners,
  buildCoverageProgress,
  findOverrideReplacements,
  findReplacements,
  findRescheduleReplacements,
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

// Resolving an existing "No Replacement Found" escalation. These actions only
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

// Display-only: attach each already-ranked candidate's registered
// `Instructor.address`. Eligibility, status filtering, distance and ordering
// are decided entirely by findReplacements() before this runs; this read-only
// lookup never adds, drops or reorders a candidate. A failed lookup degrades
// to "address not recorded" rather than failing a valid search.
async function withAddresses<T extends { candidates: { id: string }[] }>(
  service: ReturnType<typeof createClient>,
  ranked: T,
): Promise<
  Omit<T, "candidates"> & {
    candidates: (T["candidates"][number] & { address: string | null })[];
  }
> {
  const addresses = new Map<string, string>();
  if (ranked.candidates.length) {
    const { data, error } = await service
      .from("Instructor")
      .select("id_instructor,address")
      .in(
        "id_instructor",
        ranked.candidates.map((c) => c.id),
      );
    if (error) console.error("Instructor address lookup failed", error);
    for (const row of data ?? []) {
      const address = typeof row.address === "string" ? row.address.trim() : "";
      if (address) addresses.set(row.id_instructor, address);
    }
  }
  return {
    ...ranked,
    candidates: ranked.candidates.map((c) => ({
      ...c,
      address: addresses.get(c.id) ?? null,
    })),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return response({});
  if (req.method !== "POST")
    return response({ error: "Method not allowed" }, 405);
  try {
    const url = env("SUPABASE_URL");
    // Internal pg_cron/pg_net delivery only. Human routes retain ALL of their
    // existing auth/Operations/Phase-3.1 checks below. No browser role claim is
    // accepted in place of the exact existing service credential.
    if (req.headers.get("X-Trainer-Escalation-Job") === "1") {
      const { escalationJobRequest } = await import(
        "./escalation-notifications.ts"
      );
      const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
      const service = createClient(url, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      return escalationJobRequest(req, serviceKey, service);
    }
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
    // Searches may persist one idempotent escalation, never an assignment.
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
    const coveragePermissions = await trainerCoveragePermissions(
      service,
      auth.user,
    );
    if (!canUseTrainerCoverage(coveragePermissions, input.action))
      return response({ error: "Trainer Coverage permission required" }, 403);
    if (["escalationQueue", "escalationCase"].includes(input.action)) {
      const reply = await escalationQueueReply(
        input,
        async (params) => {
          const { data, error } = await service.rpc(
            "trainer_coverage_escalation_queue",
            params,
          );
          if (error) throw error;
          return data;
        },
        async (scheduleId) => {
          const { data, error } = await service.rpc(
            "get_trainer_reallocation_context",
            {
              p_schedule_id: scheduleId,
              p_today: istTodayISO(),
            },
          );
          if (error) throw error;
          return data;
        },
      );
      const result = response(reply.body, reply.status);
      result.headers.set("Cache-Control", "no-store");
      result.headers.set("Vary", "Authorization");
      return result;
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
      for (const item of result.learners) {
        // Discovery/progress are read-only; only committed records drive status.
        const l = item.learner;
        learners.push({
          ...item,
          reallocatedClasses: item.reallocatedClasses?.map((e) => ({
            ...e,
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
        // Canonical SQL projection already applies class/payment/current-state
        // guards. Do not reimplement the six conditions or SLA in the Edge/UI.
        stuck: data.coverage.stuck,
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
        await afterCommittedReassignment(service, {
          result: data,
          resultKind: "case",
          scheduleId: input.scheduleId,
          learnerId: context.schedule.learner_id,
          previousInstructorId: context.schedule.instructor_id,
          instructorId: candidate.id,
          actorId: auth.user.id,
          slot: context.schedule,
        });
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
      await afterCommittedReassignment(service, {
        result: data,
        resultKind: "event",
        scheduleId: input.scheduleId,
        learnerId: context.schedule.learner_id,
        previousInstructorId: context.schedule.instructor_id,
        instructorId: candidate.id,
        actorId: auth.user.id,
        slot,
      });
      return response(data);
    }
    const ranked = findReplacements(context);
    if (input.action === "reschedule") {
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
        typeof input.reason !== "string" ||
        !input.reason.trim() ||
        input.reason.trim().length > 480
      )
        return response(
          {
            error:
              "Select an instructor and enter a reason (1–480 characters).",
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
      const { data, error } = await service.rpc("assign_trainer_slot", {
        p_schedule_id: input.scheduleId,
        p_replacement_id: input.replacementId,
        p_date: slot.date,
        p_start: slot.start_time,
        p_end: slot.end_time,
        p_reason: `trainer_unavailable\n${input.reason.trim()}`,
        p_actor: auth.user.id,
        p_today: istTodayISO(),
        p_fingerprint: snapshot.fingerprint,
      });
      if (error) throw error;
      await afterCommittedReassignment(service, {
        result: data,
        resultKind: "event",
        scheduleId: input.scheduleId,
        learnerId: context.schedule.learner_id,
        previousInstructorId: context.schedule.instructor_id,
        instructorId: input.replacementId,
        actorId: auth.user.id,
        slot,
      });
      return response(data);
    }
    if (
      actionable &&
      ranked.marketSearchComplete === true &&
      ranked.stage === "service-area" &&
      !ranked.candidates.length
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
    return response(
      {
        error:
          error instanceof Error
            ? error.message
            : ((error as { message?: string })?.message ??
              "Trainer reallocation request failed"),
      },
      code === "42501" ? 403 : 409,
    );
  }
});
