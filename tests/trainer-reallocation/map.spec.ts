import { expect, type Route, test } from "@playwright/test";
import { loadEnv } from "vite";

declare global {
  interface Window {
    __coverageMapObjects: { options: Record<string, unknown>; map: unknown }[];
    __coverageMap: unknown;
    __coveragePan: { lat: number; lng: number };
    __coverageMapClick?: (lat: number, lng: number) => void;
  }
}

const apiHostname = new URL(
  loadEnv("development", process.cwd(), "VITE_SUPABASE_URL").VITE_SUPABASE_URL,
).hostname;
const project = apiHostname.split(".")[0];
const storageKey = `sb-${project}-auth-token`;

const source = "10000000-0000-4000-8000-000000000001";
const replacement = "10000000-0000-4000-8000-000000000002";
const learnerId = "20000000-0000-4000-8000-000000000001";
const ring = [
  { lat: 11.9, lng: 76.9 },
  { lat: 12.1, lng: 76.9 },
  { lat: 12.1, lng: 77.1 },
  { lat: 11.9, lng: 77.1 },
];
const learner = {
  id: learnerId,
  name: "Affected Learner",
  enabled: true,
  pick_up_location: "Test pickup",
  area: "Test area",
  address_lat: 12,
  address_lng: 77,
  remaining_classes: 6,
};
const oldSlot = {
  id: 101,
  learner_id: learnerId,
  instructor_id: source,
  date: "2030-01-02",
  start_time: "10:00:00",
  end_time: "11:00:00",
  status: "booked",
};
const newSlot = {
  date: "2030-01-02",
  start_time: "12:00",
  end_time: "13:00",
  preferred: true,
};
// A manual override keeps the class exactly where it is.
const fallbackSlot = {
  date: oldSlot.date,
  start_time: oldSlot.start_time,
  end_time: oldSlot.end_time,
  preferred: false,
};
type EscalationCandidate = {
  id: string;
  name: string;
  distanceKm: number | null;
  address?: string | null;
  slots: (typeof newSlot)[];
  compatibility: string;
  inServiceArea?: boolean;
};

function extraContext(
  n: number,
  status: "active" | "on_break" | "inactive" = "on_break",
  state = "PENDING_RESPONSE",
  sharedLearner = false,
) {
  const id = `10000000-0000-4000-8000-${String(n + 10).padStart(12, "0")}`;
  const current = {
    ...learner,
    id: sharedLearner
      ? learnerId
      : `20000000-0000-4000-8000-${String(n + 50).padStart(12, "0")}`,
    name: sharedLearner ? learner.name : `Global learner ${n}`,
    pick_up_location: `Global pickup ${n}`,
  };
  const schedule = {
    ...oldSlot,
    id: 200 + n,
    learner_id: current.id,
    instructor_id: id,
  };
  return {
    instructor: {
      id_instructor: id,
      name: `Global instructor ${n}`,
      status,
      car_make: `Global car ${n}`,
    },
    learners: [
      {
        learner: current,
        schedules: [schedule],
        risk: "Reallocation Required",
        reallocationStatus: "Reallocation Required",
        decision: {
          id: `30000000-0000-4000-8000-${String(n + 50).padStart(12, "0")}`,
          learner_id: current.id,
          instructor_id: id,
          state,
          availability_kind: status === "inactive" ? "permanent" : "temporary",
          affected_schedule_ids: [schedule.id],
          requested_at: "2030-01-01T00:00:00Z",
          response_deadline:
            status === "inactive" ? null : "2030-01-03T00:00:00Z",
          responded_at: null,
          notification_status: "disabled",
          closed_at: null,
        },
      },
    ],
    history: [],
  };
}

async function mockedMap(
  page: import("@playwright/test").Page,
  {
    extraContexts = [] as ReturnType<typeof extraContext>[],
    getFailingInstructorIds = () => [] as string[],
    getFailingScheduleIds = () => [] as number[],
    unmappedInstructorIds = [] as string[],
    rosterFailure = false,
    serviceAreaRows = [] as {
      id: string;
      kind: string;
      name: string;
      coordinates: typeof ring;
    }[],
    coveragePermissions = [
      "trainer_coverage_view",
      "trainer_coverage_reassign",
      "trainer_coverage_escalations",
      "trainer_coverage_config",
    ],
    superAdmin = false,
    empty = false,
    getSearchEmpty = (() => empty) as (scheduleId: number) => boolean,
    marketSearchComplete = true,
    active = false,
    getSourceStatus = () => (active ? "active" : "inactive"),
    getApprovedLeaveAffected = () => false,
    getDetectionSignal = () =>
      null as null | {
        reschedule_count: number;
        trainer_missed_count: number;
        is_affected: boolean;
      },
    unscheduled = false,
    awaitsAcceptance = false,
    blankInstructor = false,
    missingBackend = false,
    backendFailure = null as {
      status: number;
      body: Record<string, unknown>;
    } | null,
    learnerCount = 1,
    remainingClasses = learner.remaining_classes,
    classCount = 1,
    omitDecision = false,
    getCoverageStage = () => "pending" as "pending" | "partial" | "reallocated",
    getCurrentScheduleIds = (() => null) as () => number[] | null,
    getScheduleState = (() => ({})) as (scheduleId: number) => {
      date?: string;
      start_time?: string;
      end_time?: string;
      instructor_id?: string;
      status?: string;
      payment_locked?: boolean;
      pause_reason?: string;
      enabled?: boolean;
    },
    classEndTime = oldSlot.end_time,
    replacementSlots = undefined as (typeof newSlot)[] | undefined,
    searchCandidates = undefined as
      | {
          id: string;
          name: string;
          distanceKm: number | null;
          address?: string | null;
          slots: (typeof newSlot)[];
          compatibility: string;
        }[]
      | undefined,
    getSearchCandidates = (() => searchCandidates) as (
      scheduleId: number,
    ) => typeof searchCandidates,
    unconfirmedScheduleIds = [] as number[],
    availabilitySource = "learner_preferences" as
      | "learner_preferences"
      | "scheduled_class",
    getDecisionState = () =>
      getSourceStatus() === "inactive" ? "NEW_INSTRUCTOR" : "PENDING_RESPONSE",
    withHistory = false,
    historyOverrides = {} as Record<string, string>,
    getLearnerDecisionState = undefined as
      | undefined
      | ((index: number) => string),
    affectedGate = undefined as undefined | (() => Promise<void>),
    searchGate = undefined as undefined | (() => Promise<void>),
    getNotificationStatus = () => "disabled",
    scheduleLearnersFailure = null as "once" | "always" | null,
    queueCases = [] as {
      id: string;
      schedule_id: number;
      status: string;
      escalation_reason: string | null;
      no_replacement?: boolean;
      created_at?: string;
    }[],
    queueState = "Reallocation Required",
    // Canonical stuck/SLA projection as the real `get_trainer_coverage` RPC
    // would embed it. Undefined means "no canonical projection" (older/
    // incomplete payload), which must fall back to the legacy predicate -
    // the same case the shared client code itself handles.
    getStuckProjection = undefined as
      | undefined
      | (() => {
          evaluated_at: string;
          policy: Record<string, number>;
          learners: {
            learner: { id: string; name: string };
            reasons: unknown[];
          }[];
          cases: {
            id: string;
            learner_id: string;
            learner_name: string;
            schedule_id: number | null;
            previous_instructor_id: string;
            original_instructor_name: string;
            current_instructor_id: string;
            current_instructor_name: string;
            date: string | null;
            start_time: string | null;
            end_time: string | null;
            status: string;
            opened_at: string;
            sla_deadline: string;
            open_seconds: number;
            overdue_seconds: number;
            sla_breached: boolean;
          }[];
        }),
    conflict = false,
    overrideCandidates = [] as EscalationCandidate[],
    rescheduleCandidates = [] as EscalationCandidate[],
  } = {},
) {
  const requests: Record<string, unknown>[] = [];
  let assigned = false;
  let committedSlot: typeof newSlot | null = null;
  // Per-schedule commit tracking for multi-lesson scenarios exercised via the
  // real `reschedule` action (distinct from the single-slot `assigned` flag
  // above, which other tests still drive directly via getCoverageStage()).
  const committedSlotsByScheduleId = new Map<number, typeof newSlot>();
  const roughIds = new Set<string>();
  let scheduleLearnersCalls = 0;
  const learners = Array.from({ length: learnerCount }, (_, i) => {
    const current = {
      ...learner,
      remaining_classes: remainingClasses,
      id: `20000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      name: i ? `Affected Learner ${i + 1}` : learner.name,
    };
    return {
      learner: current,
      schedules: unscheduled
        ? []
        : Array.from({ length: classCount }, (_, n) => ({
            ...oldSlot,
            id: 101 + i * 10 + n,
            end_time: classEndTime,
            learner_id: current.id,
            date: n ? "2030-01-03" : oldSlot.date,
          })),
      risk: "Reallocation Required",
      reallocationStatus: unscheduled ? "Stuck" : queueState,
    };
  });
  const progressFor = (item: (typeof learners)[number]) => {
    const currentIds = getCurrentScheduleIds();
    item = {
      ...item,
      schedules: item.schedules
        .filter((s) => !currentIds || currentIds.includes(s.id))
        .map((s) => ({
          ...s,
          ...getScheduleState(s.id),
        })),
    };
    const signal = getDetectionSignal();
    const detected = signal?.is_affected
      ? {
          detection: {
            ...signal,
            instructor_id: source,
            learner_id: item.learner.id,
          },
        }
      : {};
    if (committedSlotsByScheduleId.size > 0) {
      const remaining = item.schedules.filter(
        (s) => !committedSlotsByScheduleId.has(s.id),
      );
      const committedOnes = item.schedules
        .filter((s) => committedSlotsByScheduleId.has(s.id))
        .map((s) => {
          const slot = committedSlotsByScheduleId.get(s.id)!;
          const schedule = {
            ...s,
            instructor_id: replacement,
            date: slot.date,
            start_time: slot.start_time,
            end_time: slot.end_time,
          };
          return {
            audit_id: `committed-phase0-event-${s.id}`,
            original_instructor_id: source,
            learner_id: item.learner.id,
            schedule_id: s.id,
            new_instructor_id: replacement,
            new_instructor_name: "Replacement",
            reassigned_at: "2030-01-01T00:00:00Z",
            awaiting_acceptance: false,
            schedule,
          };
        });
      return {
        ...item,
        ...detected,
        coverageStatus: remaining.length === 0 ? "reallocated" : "pending",
        schedules:
          remaining.length === 0
            ? committedOnes.map((c) => c.schedule)
            : remaining,
        reallocatedClasses: committedOnes,
      };
    }
    const stage = assigned ? "reallocated" : getCoverageStage();
    const original = item.schedules[0];
    if (stage === "pending" || !original)
      return {
        ...item,
        ...detected,
        coverageStatus: "pending",
        unconfirmedScheduleIds,
        reallocatedClasses: [],
      };
    const committed = {
      ...original,
      instructor_id: replacement,
      date: committedSlot?.date ?? original.date,
      start_time: committedSlot?.start_time ?? newSlot.start_time,
      end_time: committedSlot?.end_time ?? newSlot.end_time,
    };
    return {
      ...item,
      coverageStatus: stage === "partial" ? "pending" : "reallocated",
      schedules: stage === "partial" ? item.schedules.slice(1) : [committed],
      reallocatedClasses: [
        {
          audit_id: "committed-phase0-event",
          original_instructor_id: source,
          learner_id: item.learner.id,
          schedule_id: committed.id,
          new_instructor_id: replacement,
          new_instructor_name: "Replacement",
          reassigned_at: "2030-01-01T00:00:00Z",
          awaiting_acceptance: false,
          schedule: committed,
        },
      ],
    };
  };
  const decisionFor = (item: (typeof learners)[number]) =>
    omitDecision
      ? undefined
      : {
          id: "30000000-0000-4000-8000-000000000001",
          learner_id: item.learner.id,
          instructor_id: source,
          state:
            getLearnerDecisionState?.(learners.indexOf(item)) ??
            getDecisionState(),
          availability_kind:
            getSourceStatus() === "inactive" ? "permanent" : "temporary",
          affected_schedule_ids: item.schedules.map((s) => s.id),
          requested_at: "2030-01-01T00:00:00Z",
          response_deadline:
            getSourceStatus() === "inactive" ? null : "2030-01-03T00:00:00Z",
          responded_at: null,
          notification_status: getNotificationStatus(),
          closed_at: null,
        };
  // Never let any backend or Google Maps request reach the network.
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/auth/v1/user"))
      return route.fulfill({
        json: {
          id: "30000000-0000-4000-8000-000000000001",
          phone: "919999999999",
          user_metadata: { user_role: "admin" },
        },
      });
    if (url.pathname.endsWith("/functions/v1/get-current-user"))
      return route.fulfill({
        json: { success: false, error: "Synthetic admin is not a team member" },
      });
    if (url.pathname.includes("/functions/v1/trainer-reallocation")) {
      const body = route.request().postDataJSON();
      const handle = async (
        body: Record<string, any>,
        route: Pick<Route, "fulfill">,
      ) => {
        requests.push(body);
        if (getFailingInstructorIds().includes(body.instructorId))
          return route.fulfill({
            status: 503,
            json: { error: "One instructor failed locally" },
          });
        if (backendFailure)
          return route.fulfill({
            status: backendFailure.status,
            json: backendFailure.body,
          });
        if (missingBackend)
          return route.fulfill({
            status: 404,
            json: {
              code: "NOT_FOUND",
              message: "Requested function was not found",
            },
          });
        if (body.action === "prepareDecision") {
          return route.fulfill({
            json: {
              decision: decisionFor(learners[0]),
            },
          });
        }
        if (body.action === "affected") {
          if (affectedGate) await affectedGate();
          const extra = extraContexts.find(
            (c) => c.instructor.id_instructor === body.instructorId,
          );
          if (extra) return route.fulfill({ json: extra });
          if (body.instructorId !== source)
            return route.fulfill({
              json: {
                instructor: {
                  id_instructor: body.instructorId,
                  name: "Replacement",
                  status: "active",
                },
                learners: [],
                history: [],
              },
            });
          return route.fulfill({
            json: {
              instructor: {
                id_instructor: source,
                name: "Unavailable",
                status: getSourceStatus(),
              },
              cases: assigned
                ? queueCases.map((c) => ({
                    ...c,
                    status: "reallocated",
                    no_replacement: false,
                  }))
                : queueCases,
              ...(getStuckProjection ? { stuck: getStuckProjection() } : {}),
              learners:
                getSourceStatus() === "active" &&
                !getApprovedLeaveAffected() &&
                !getDetectionSignal()?.is_affected &&
                !assigned &&
                getCoverageStage() === "pending"
                  ? []
                  : getSourceStatus() === "active"
                    ? learners.map((item) => ({
                        ...progressFor(item),
                        schedules: progressFor(item).schedules.slice(0, 1),
                        decision: decisionFor(item),
                      }))
                    : learners.map((item) => ({
                        ...progressFor(item),
                        decision: decisionFor(item),
                      })),
              history: assigned
                ? [
                    {
                      id: "audit",
                      learner_id: learner.id,
                      learner_name: learner.name,
                      previous_instructor_name: "Unavailable",
                      new_instructor_name: "Replacement",
                      previous_slot: oldSlot,
                      new_slot: newSlot,
                      reason: "On leave",
                      status: awaitsAcceptance
                        ? "awaiting_acceptance"
                        : "reallocated",
                      created_at: "2030-01-01T00:00:00Z",
                      notification_status: {
                        learner: "sent",
                        instructor: "sent",
                      },
                    },
                  ]
                : withHistory
                  ? learners.map((item) => ({
                      id: `history-${item.learner.id}`,
                      learner_id: item.learner.id,
                      learner_name: item.learner.name,
                      previous_instructor_name: "Unavailable",
                      new_instructor_name: "Replacement",
                      reason: "Existing history",
                      status: "reallocated",
                      created_at: "2030-01-01T00:00:00Z",
                      notification_status: {},
                      ...historyOverrides,
                    }))
                  : [],
            },
          });
        }
        if (body.action === "search") {
          if (searchGate) await searchGate();
          if (getFailingScheduleIds().includes(Number(body.scheduleId)))
            return route.fulfill({
              status: 503,
              json: { error: "Replacement search failed locally" },
            });
          const empty = getSearchEmpty(Number(body.scheduleId));
          if (
            body.action === "search" &&
            empty &&
            marketSearchComplete &&
            !queueCases.some((c) => c.schedule_id === body.scheduleId)
          ) {
            queueCases.push({
              id: `case-${body.scheduleId}`,
              schedule_id: Number(body.scheduleId),
              status: "no_replacement",
              no_replacement: true,
              escalation_reason: "no_replacement:no_available_slot",
            });
          }
          return route.fulfill({
            json: {
              marketSearchComplete,
              escalation:
                empty && marketSearchComplete
                  ? { id: "case-1", status: "no_replacement" }
                  : undefined,
              candidates:
                empty && body.action !== "alternatives"
                  ? []
                  : (getSearchCandidates(Number(body.scheduleId)) ?? [
                      {
                        id: replacement,
                        name: "Replacement",
                        distanceKm: 1.8,
                        address: "12 MG Road, Indiranagar, Bengaluru",
                        slots: replacementSlots ?? [
                          {
                            ...newSlot,
                            date:
                              body.scheduleId === 102
                                ? "2030-01-03"
                                : newSlot.date,
                          },
                        ],
                        compatibility:
                          "Verified service area · active · valid slots",
                      },
                    ]),
              searchedRadii: marketSearchComplete
                ? empty
                  ? [3, 5, 8]
                  : [3]
                : [],
              stage: empty ? "service-area" : 3,
              reasons: !marketSearchComplete
                ? { "Learner coordinates missing or invalid": 1 }
                : empty
                  ? { "No available slot": 1 }
                  : {},
              preferences:
                body.action === "alternatives"
                  ? [{ day_of_week: 3, time_slot: "12-15" }]
                  : [],
              requiresAcceptance: awaitsAcceptance,
              strictPreferences: false,
              availabilitySource,
              vehicleRequirement: "four_wheeler",
            },
          });
        }
        if (body.action === "reschedule") {
          if (conflict)
            return route.fulfill({
              status: 409,
              json: {
                error: "Availability changed. Refresh and select a valid slot.",
              },
            });
          assigned = true;
          committedSlot = body.slot as typeof newSlot;
          committedSlotsByScheduleId.set(
            body.scheduleId as number,
            body.slot as typeof newSlot,
          );
          return route.fulfill({
            json: {
              id: "audit",
              status: awaitsAcceptance ? "awaiting_acceptance" : "reallocated",
            },
          });
        }
        // Resolving an existing No Replacement escalation (read-only searches,
        // then one explicit commit).
        if (
          body.action === "overrideSearch" ||
          body.action === "escalationRescheduleSearch"
        ) {
          const isOverride = body.action === "overrideSearch";
          const list = isOverride ? overrideCandidates : rescheduleCandidates;
          return route.fulfill({
            json: {
              marketSearchComplete: true,
              candidates: list,
              searchedRadii: [],
              stage: "service-area",
              reasons: list.length ? {} : { "No available slot": 1 },
              preferences: [],
              requiresAcceptance: false,
              strictPreferences: false,
              availabilitySource: isOverride
                ? "scheduled_class"
                : "learner_preferences",
              vehicleRequirement: "four_wheeler",
              ...(isOverride
                ? { zoneRelaxed: true }
                : {
                    rescheduleWindow: { from: "2030-01-02", to: "2030-01-09" },
                  }),
            },
          });
        }
        if (
          body.action === "overrideAssign" ||
          body.action === "escalationReschedule"
        ) {
          if (conflict)
            return route.fulfill({
              status: 409,
              json: { error: "Availability changed. Refresh and retry." },
            });
          const slot =
            body.action === "overrideAssign"
              ? { ...fallbackSlot }
              : (body.slot as typeof newSlot);
          assigned = true;
          committedSlot = slot;
          committedSlotsByScheduleId.set(body.scheduleId as number, slot);
          return route.fulfill({
            json: { id: "case-1", status: "reallocated" },
          });
        }
        if (
          ["assign", "confirm", "override", "alternatives"].includes(
            body.action,
          )
        )
          throw Error(
            "The restored map must stop at viewing eligible instructors and slots",
          );
        return route.fulfill({ json: {} });
      };
      if (body.action === "affectedBatch") {
        if (backendFailure)
          return route.fulfill({
            status: backendFailure.status,
            json: backendFailure.body,
          });
        if (missingBackend)
          return route.fulfill({
            status: 404,
            json: {
              code: "NOT_FOUND",
              message: "Requested function was not found",
            },
          });
        const results = [];
        for (let start = 0; start < body.instructorIds.length; start += 4) {
          results.push(
            ...(await Promise.all(
              body.instructorIds
                .slice(start, start + 4)
                .map(async (instructorId: string) => {
                  let status = 200;
                  let data: any;
                  await handle(
                    { action: "affected", instructorId },
                    {
                      fulfill: async (options) => {
                        status = options?.status ?? 200;
                        data = options?.json;
                      },
                    },
                  );
                  return status >= 400
                    ? { instructorId, error: data.error ?? data.message }
                    : { instructorId, data };
                }),
            )),
          );
        }
        return route.fulfill({ json: { results } });
      }
      return handle(body, route);
    }
    if (url.pathname.endsWith("/rpc/get_active_learners_paginated")) {
      scheduleLearnersCalls++;
      const body = route.request().postDataJSON();
      requests.push({ action: "scheduleLearners", ...body });
      if (
        scheduleLearnersFailure === "always" ||
        (scheduleLearnersFailure === "once" && scheduleLearnersCalls === 1)
      ) {
        return route.fulfill({
          status: 400,
          json: {
            code: "42702",
            message: 'column reference "phone" is ambiguous',
          },
        });
      }
      return route.fulfill({
        json: [
          {
            ...learner,
            name:
              body.tab_filter === "completed"
                ? "Completed Learner"
                : learner.name,
            is_demo: false,
            total_lessons: 6,
            completed_count: body.tab_filter === "completed" ? 6 : 0,
            has_topup_pending: false,
            instructor_ids: [],
            total_count: 1,
          },
        ],
      });
    }
    if (url.pathname.includes("/rest/v1/")) {
      if (
        url.pathname.endsWith("/instructor_service_zones") &&
        route.request().method() === "PATCH"
      ) {
        const patch = route.request().postDataJSON();
        expect(patch).toEqual({ is_rough: true });
        expect(url.searchParams.get("id")).toBe("eq.zone-0");
        roughIds.add(source);
        requests.push({
          action: "demotePolygon",
          ...patch,
          rowId: url.searchParams.get("id"),
        });
        return route.fulfill({
          json: {
            id: "zone-0",
            instructor_id: source,
            kind: "polygon",
            coordinates: ring,
            is_rough: true,
            raw_name: "Unavailable",
            Instructor: { name: "Unavailable" },
          },
        });
      }
      if (route.request().method() !== "GET")
        throw new Error("Unexpected direct database write");
      const table = url.pathname.split("/").pop();
      if (table === "Admin")
        return route.fulfill({
          json: [
            {
              id: "30000000-0000-4000-8000-000000000001",
              name: "Synthetic admin",
              phone: "919999999999",
              is_admin: true,
              is_super_admin: superAdmin,
            },
          ],
        });
      if (table === "admin_permissions")
        return route.fulfill({
          json: [
            ...coveragePermissions,
            "schedule_management",
            "instructor_zone_map",
          ].map((permission) => ({ permission })),
        });
      if (table === "Instructor" && rosterFailure)
        return route.fulfill({
          status: 503,
          json: { message: "Local roster failed" },
        });
      const roster = [
        {
          id_instructor: source,
          name: "Unavailable",
          status: getSourceStatus(),
          enabled: getSourceStatus() !== "inactive",
          latitude: 12.02,
          longitude: 77,
        },
        {
          id_instructor: replacement,
          name: "Replacement",
          status: "active",
          enabled: true,
          latitude: 12.01,
          longitude: 77,
        },
      ];
      roster.push(
        ...extraContexts.map((c) => ({
          id_instructor: c.instructor.id_instructor,
          name: c.instructor.name,
          status: c.instructor.status,
          enabled: c.instructor.status !== "inactive",
          latitude: 12,
          longitude: 77,
        })),
      );
      if (blankInstructor)
        roster.push({
          id_instructor: "10000000-0000-4000-8000-000000000003",
          name: "Hari_Janeesh",
          status: "active",
          enabled: true,
          latitude: 12,
          longitude: 77,
        });
      return route.fulfill({
        json:
          table === "Instructor"
            ? roster
            : table === "service_area_zones"
              ? serviceAreaRows
              : table === "instructor_service_zones"
                ? roster
                    .filter(
                      (i) =>
                        i.name !== "Hari_Janeesh" &&
                        !unmappedInstructorIds.includes(i.id_instructor),
                    )
                    .map((i, index) => ({
                      id: `zone-${index}`,
                      instructor_id: i.id_instructor,
                      coordinates: ring,
                      is_rough: roughIds.has(i.id_instructor),
                      raw_name: i.name,
                      Instructor: { name: i.name },
                    }))
                : [],
      });
    }
    if (url.pathname.includes("feature-flags"))
      return route.fulfill({
        json: { use_go_auth: false, shadow_auth_enabled: false },
      });
    if (url.origin === new URL(test.info().project.use.baseURL!).origin)
      return route.continue();
    return route.abort();
  });
  await page.addInitScript(
    ({ storageKey }) => {
      // A locally fabricated test session is sufficient for existing frontend
      // route guards; all server requests are intercepted above.
      const user = {
        id: "30000000-0000-4000-8000-000000000001",
        phone: "919999999999",
        user_metadata: { user_role: "admin" },
        app_metadata: {},
        aud: "authenticated",
      };
      const token = `e30.${btoa(JSON.stringify({ exp: 4102444800, sub: user.id, role: "authenticated" }))}.test`;
      localStorage.setItem(
        storageKey,
        JSON.stringify({
          access_token: token,
          refresh_token: "test",
          expires_at: 4102444800,
          expires_in: 999999,
          token_type: "bearer",
          user,
        }),
      );
      const objects: Overlay[] = [];
      window.__coverageMapObjects = objects;
      class Overlay {
        options: Record<string, unknown>;
        map: unknown;
        paths: { lat: number; lng: number }[] = [];
        constructor(options: Record<string, unknown>) {
          this.options = options;
          this.map = options.map;
          if (Array.isArray(options.paths)) this.paths = options.paths;
          objects.push(this);
        }
        setMap(map: unknown) {
          this.map = map;
        }
        setOptions(options: Record<string, unknown>) {
          Object.assign(this.options, options);
        }
        addListener() {
          return { remove() {} };
        }
        setPath(paths: { lat: number; lng: number }[]) {
          this.paths = paths;
        }
        getPath() {
          return {
            getArray: () =>
              this.paths.map((p) => ({ lat: () => p.lat, lng: () => p.lng })),
            addListener: () => ({ remove() {} }),
          };
        }
      }
      class TestMap {
        constructor() {
          window.__coverageMap = this;
        }
        panTo(point: { lat: number; lng: number }) {
          window.__coveragePan = point;
        }
        get() {
          return undefined;
        }
        getZoom() {
          return 13;
        }
        setOptions() {}
        setZoom() {}
        fitBounds() {}
        setMapTypeId() {}
        addListener(
          type: string,
          callback: (event: {
            latLng: { lat: () => number; lng: () => number };
          }) => void,
        ) {
          if (type !== "click") return { remove() {} };
          const handler = (lat: number, lng: number) =>
            callback({ latLng: { lat: () => lat, lng: () => lng } });
          window.__coverageMapClick = handler;
          return {
            remove() {
              if (window.__coverageMapClick === handler)
                window.__coverageMapClick = undefined;
            },
          };
        }
      }
      const googleStub = {
        maps: {
          Map: TestMap,
          places: {
            Autocomplete: class {
              input: HTMLInputElement;
              constructor(input: HTMLInputElement) {
                this.input = input;
                input.dataset.testPlacesAttached = "true";
              }
              getPlace() {
                return {
                  formatted_address: "Test address",
                  geometry: { location: { lat: () => 12, lng: () => 77 } },
                };
              }
              addListener(_event: string, callback: () => void) {
                this.input.addEventListener("test-place-picked", callback);
                return { remove() {} };
              }
            },
          },
          Polygon: Overlay,
          Polyline: Overlay,
          Circle: Overlay,
          Marker: Overlay,
          LatLngBounds: class {
            extend() {}
          },
          SymbolPath: { CIRCLE: "circle" },
          event: {
            removeListener(listener: { remove(): void }) {
              listener.remove();
            },
            clearInstanceListeners() {},
            addListener: (
              target: { addListener(...args: unknown[]): { remove(): void } },
              ...args: unknown[]
            ) => target.addListener(...args),
          },
          importLibrary: async () => ({}),
        },
      };
      // index.html clears window.google before React boots. Keep the test-only
      // namespace in place without changing production loader behaviour.
      Object.defineProperty(window, "google", {
        get: () => googleStub,
        set() {},
        configurable: true,
      });
    },
    { storageKey },
  );
  await page.goto("/admin/instructor-zone-map");
  if (rosterFailure)
    await expect(page.getByTestId("global-pending")).toBeVisible();
  else
    await expect(
      page.locator('button[title="Zoom to Unavailable"]'),
    ).toBeVisible();
  return requests;
}
async function selectLearner(
  page: import("@playwright/test").Page,
  view = "Reallocation Pending",
) {
  await page.locator('button[title="Zoom to Unavailable"]').click();
  if (view === "Affected Learners")
    await page.getByTestId("info-card-affected-learners").click();
  else
    await page
      .getByTestId(
        view === "No Replacement Found"
          ? "global-no_replacement"
          : "global-pending",
      )
      .click();
  await page
    .getByRole("button", {
      name: /Affected Learner.*Current trainer: Unavailable/,
    })
    .click();
}

for (const hiddenStatus of ["suspended", "offboarded"])
  test(`Instructor Management hides ${hiddenStatus} filters and safely clears its old URL`, async ({
    page,
  }) => {
    await mockedMap(page);
    const calls: { method: string; status: string | null }[] = [];
    await page.route("**/rest/v1/Instructor?**", async (route) => {
      const url = new URL(route.request().url()),
        method = route.request().method();
      calls.push({ method, status: url.searchParams.get("status") });
      if (method === "HEAD")
        return route.fulfill({
          status: 200,
          headers: { "content-range": "*/0" },
          body: "",
        });
      if (method === "GET") return route.fulfill({ json: [] });
      throw Error("Instructor list must stay read-only");
    });
    await page.goto(`/admin/instructors?status=${hiddenStatus}&search=Sample`);
    await expect(
      page.getByRole("heading", { name: "Instructor Management", exact: true }),
    ).toBeVisible();
    for (const label of ["All", "Active", "On Break", "Inactive"])
      await expect(
        page.getByRole("button", { name: label, exact: true }),
      ).toBeVisible();
    for (const label of ["Suspended", "Offboarded"]) {
      await expect(
        page.getByRole("button", { name: label, exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", {
          name: new RegExp(`Load ${label} instructors`),
        }),
      ).toHaveCount(0);
    }
    await expect(
      page.getByRole("button", { name: "All", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(() => new URL(page.url()).searchParams.get("status"))
      .toBe(null);
    await expect(
      page.getByPlaceholder(
        "Search instructors by name, phone, car, or area...",
      ),
    ).toHaveValue("Sample");
    await expect
      .poll(() => calls.filter((c) => c.method === "HEAD").length)
      .toBe(4);
    expect(
      calls.some(
        (c) => c.status === "eq.suspended" || c.status === "eq.offboarded",
      ),
    ).toBe(false);
    await page.getByRole("button", { name: "Active", exact: true }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("status"))
      .toBe("active");
    await expect
      .poll(() =>
        calls.some((c) => c.method === "GET" && c.status === "eq.active"),
      )
      .toBe(true);
  });

test("available instructor retains normal map and filters", async ({
  page,
}) => {
  const requests = await mockedMap(page, { active: true });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await expect(
    page.getByRole("button", {
      name: "Reallocation Pending (0)",
      exact: true,
    }),
  ).toBeVisible();
  // Selection checks for actual approved-leave conflicts, without opening a
  // learner view or searching replacements until explicitly requested.
  await expect
    .poll(() => requests.some((r) => r.action === "affected"))
    .toBe(true);
  expect(
    requests.some((r) => ["search", "assign"].includes(r.action as string)),
  ).toBe(false);
  await expect(
    page.getByRole("region", {
      name: /^(Affected Learners|Reallocation Pending|Reallocated)$/,
    }),
  ).toBeHidden();
  await expect(page.getByTestId("info-card")).toBeVisible();
  for (const name of [
    "Service areas",
    "Instructor markers",
    "Show Active instructors",
    "Show Inactive instructors",
  ]) {
    const control = page.getByRole("switch", { name, exact: true });
    await control.click();
    await expect(control).toHaveAttribute("aria-checked", "false");
    await control.click();
    await expect(control).toHaveAttribute("aria-checked", "true");
  }
  await page.getByLabel("Filter instructors").fill("Replacement");
  await expect(
    page.locator('button[title="Zoom to Unavailable"]'),
  ).toBeHidden();
  await expect(
    page.locator('button[title="Zoom to Replacement"]'),
  ).toBeVisible();
  await page.getByLabel("Filter instructors").fill("");
  await page
    .getByLabel("Edit Unavailable service area", { exact: true })
    .click();
  await expect(
    page.getByText("Editing service area — Unavailable", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save area", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    page.getByText("Editing service area — Unavailable", { exact: true }),
  ).toBeHidden();
});

test("Active instructor's leave-affected class opens reallocation and keeps its source when choosing a replacement", async ({
  page,
}) => {
  await mockedMap(page, {
    active: true,
    getApprovedLeaveAffected: () => true,
    classCount: 2,
    getDecisionState: () => "NEW_INSTRUCTOR",
  });
  await selectLearner(page);
  await expect(
    page.getByRole("button", {
      name: "Reallocation Pending",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "101",
  );
  await expect(
    page.getByLabel("Affected class", { exact: true }).locator("option"),
  ).toHaveCount(2);
  await expect(
    page.getByLabel("Affected class", { exact: true }),
  ).not.toContainText("2030-01-03");
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer: Unavailable",
  );
  await expect(page.getByText("Available slots — Replacement")).toBeVisible();
});
test("cancelling an Active source's leave removes the affected panel and learner marker", async ({
  page,
}) => {
  let leaveAffected = true;
  await mockedMap(page, {
    active: true,
    getApprovedLeaveAffected: () => leaveAffected,
    getDecisionState: () => "NEW_INSTRUCTOR",
  });
  await selectLearner(page);
  // Selecting a replacement must not lose the subscription to source updates.
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  leaveAffected = false;
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0, {
    timeout: 25000,
  });
  await expect(
    page.getByRole("region", { name: "Reallocation Pending", exact: true }),
  ).toContainText("No learners are awaiting reallocation across instructors.");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Affected Learner",
          ).length,
      ),
    )
    .toBe(0);
});
test("Active leave discovery surfaces worker errors rather than claiming no conflicts", async ({
  page,
}) => {
  await mockedMap(page, {
    active: true,
    backendFailure: {
      status: 503,
      body: { message: "name resolution failed" },
    },
  });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not check leave-affected lessons.",
  );
  await expect(page.getByRole("alert")).toContainText(
    "Local Edge Function worker is unavailable",
  );
  await expect(
    page.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Reallocation Pending",
      exact: true,
    }),
  ).toBeVisible();
});
test("On Break instructors show affected learners and the reallocation action", async ({
  page,
}) => {
  await mockedMap(page, { getSourceStatus: () => "on_break" });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page.getByTestId("info-card-affected-learners").click();
  await expect(
    page.getByRole("region", {
      name: /^(Affected Learners|Reallocation Pending|Reallocated)$/,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Reallocation Pending",
      exact: true,
    }),
  ).toBeVisible();
});

for (const previous of ["on_break", "inactive", "suspended", "offboarded"]) {
  test(`${previous} -> active removes unfinished escalations and refreshes every section count`, async ({
    page,
  }) => {
    await page.clock.install();
    let status = previous;
    const requests = await mockedMap(page, {
      getSourceStatus: () => status,
      empty: true,
    });
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (1)",
    );
    await page.getByTestId("global-no_replacement").click();
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    status = "active";
    await page.clock.fastForward(20100);
    for (const [view, label] of [
      ["affected", "Affected Learners"],
      ["pending", "Reallocation Pending"],
      ["reallocated", "Reallocated"],
      ["stuck", "Stuck Learners"],
      ["no_replacement", "No Replacement Found"],
    ])
      await expect(page.getByTestId(`global-${view}`)).toHaveText(
        `${label} (0)`,
      );
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
    expect(
      requests.some((request) =>
        ["reschedule", "overrideAssign", "escalationReschedule"].includes(
          String(request.action),
        ),
      ),
    ).toBe(false);
  });

  test(`${previous} -> active keeps committed replacements in Reallocated without another assignment or search`, async ({
    page,
  }) => {
    await page.clock.install();
    let status = previous;
    const requests = await mockedMap(page, {
      getSourceStatus: () => status,
      getCoverageStage: () => "reallocated",
      withHistory: true,
    });
    await expect(page.getByTestId("global-reallocated")).toHaveText(
      "Reallocated (1)",
    );
    await page.getByTestId("global-reallocated").click();
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    status = "active";
    await page.clock.fastForward(20100);
    await expect(page.getByTestId("global-reallocated")).toHaveText(
      "Reallocated (1)",
    );
    await expect(page.getByTestId("global-pending")).toHaveText(
      "Reallocation Pending (0)",
    );
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (0)",
    );
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    await page.getByTestId("trainer-learner-row").click();
    await expect(
      page.getByTestId("trainer-reallocation-content"),
    ).toContainText("Replacement");
    expect(
      requests.some((request) =>
        [
          "search",
          "reschedule",
          "overrideAssign",
          "escalationReschedule",
        ].includes(String(request.action)),
      ),
    ).toBe(false);
  });
}

test("reactivation closes the existing panel and clears learner markers on roster refresh", async ({
  page,
}) => {
  let status = "inactive";
  await mockedMap(page, { getSourceStatus: () => status });
  await selectLearner(page);
  status = "active";
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0, {
    timeout: 25000,
  });
  await expect(
    page.getByRole("region", { name: "Reallocation Pending", exact: true }),
  ).toContainText("No learners are awaiting reallocation across instructors.");
  await expect(
    page.getByRole("button", {
      name: "Reallocation Pending",
      exact: true,
    }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Affected Learner",
          ).length,
      ),
    )
    .toBe(0);
});

test("permanent source → learner marker → read-only replacement/slot options, no assignment", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await expect(page.getByText("1.8 km", { exact: false })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.__coveragePan))
    .toEqual({ lat: 12, lng: 77 });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Affected Learner",
          ).length,
      ),
    )
    .toBe(1);
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await expect(page.getByText("Available slots — Replacement")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Assign Trainer & Slot", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByLabel("Available replacement slots")).toHaveCount(0);
  expect(requests.some((r) => r.action === "assign")).toBe(false);
  await expect(
    page.getByRole("switch", { name: "Service areas", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
});

test("no replacement keeps the learner visible with a short message and the escalation case surfaces", async ({
  page,
}) => {
  await mockedMap(page, { empty: true });
  // The learner's only affected class has no eligible replacement, so the
  // corrected per-class counts correctly place it under No Replacement
  // Found, not Reallocation Pending.
  await selectLearner(page, "No Replacement Found");
  await expect(
    page.getByText("No eligible replacement instructor found.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "No replacement found",
  );
  // The case list shows only date/time/status - no internal case id or the
  // learner's name repeated (already shown above in the same panel).
  await expect(page.getByTestId("coverage-case-status")).not.toContainText(
    /case-|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  );
  await expect(page.getByTestId("coverage-case-status")).not.toContainText(
    learner.name,
  );
});

test("On Break learners open eligible instructors directly without a response or deadline", async ({
  page,
}) => {
  const requests = await mockedMap(page, { getSourceStatus: () => "on_break" });
  await selectLearner(page, "Affected Learners");
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  await expect(
    page.getByText(
      /Response deadline|Awaiting learner preference|PENDING_RESPONSE/,
    ),
  ).toHaveCount(0);
  expect(requests.some((r) => r.action === "search")).toBe(true);
  expect(
    requests.some((r) =>
      ["prepareDecision", "respondDecision", "assign"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("old unscheduled cases are not shown as affected learners", async ({
  page,
}) => {
  const requests = await mockedMap(page, { unscheduled: true });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page
    .getByRole("button", { name: "Reallocation Pending", exact: true })
    .click();
  await expect(
    page.getByText(
      "No learners are awaiting reallocation across instructors.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveCount(
    0,
  );
  expect(
    requests.some((r) => ["assign", "search"].includes(r.action as string)),
  ).toBe(false);
});

test("learner click opens details at the top instead of below a long list", async ({
  page,
}) => {
  await mockedMap(page, { learnerCount: 12 });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page
    .getByRole("button", { name: "Reallocation Pending", exact: true })
    .click();
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await page.getByRole("button", { name: /Affected Learner 12\b/ }).click();
  const details = page.getByTestId("reallocation-learner-detail");
  await expect(
    details.getByRole("heading", { name: "Affected Learner 12", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect
    .poll(() =>
      page
        .getByTestId("trainer-reallocation-content")
        .evaluate((el) => el.scrollTop),
    )
    .toBe(0);
  const back = page.getByRole("button", {
    name: "Back to Reallocation Pending",
    exact: true,
  });
  await expect(back).toBeInViewport();
  await back.click();
  await expect(details).toHaveCount(0);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(12);
  await expect
    .poll(() =>
      page
        .getByTestId("trainer-reallocation-content")
        .evaluate((el) => el.scrollTop),
    )
    .toBe(0);
});

test("affected-class dropdown changes only read-only search, not booking", async ({
  page,
}) => {
  const requests = await mockedMap(page, { classCount: 2 });
  await selectLearner(page);
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await page.getByLabel("Affected class", { exact: true }).selectOption("102");
  await expect
    .poll(
      () => requests.filter((r) => r.action === "search").at(-1)?.scheduleId,
    )
    .toBe(102);
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await expect(page.getByText("Available slots — Replacement")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Assign Trainer & Slot", exact: true }),
  ).toHaveCount(0);
  expect(requests.some((r) => r.action === "assign")).toBe(false);
});

test("reallocation closes an unchanged different instructor's polygon editor", async ({
  page,
}) => {
  const requests = await mockedMap(page, { blankInstructor: true });
  await page
    .getByLabel("Draw Hari_Janeesh service area", { exact: true })
    .click();
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await expect(
    page.getByText("Editing service area — Hari_Janeesh", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", {
      name: "Reallocation Pending",
      exact: true,
    })
    .click();
  await expect(
    page.getByText("Editing service area — Hari_Janeesh", { exact: true }),
  ).toBeHidden();
  await expect(
    page.getByRole("region", {
      name: /^(Affected Learners|Reallocation Pending|Reallocated)$/,
    }),
  ).toBeVisible();
  expect(requests.some((r) => r.action === "assign")).toBe(false);
});

test("Active leave discovery preserves dirty polygon points and explains how to proceed", async ({
  page,
}) => {
  await mockedMap(page, {
    blankInstructor: true,
    active: true,
    getApprovedLeaveAffected: () => true,
  });
  await page
    .getByLabel("Draw Hari_Janeesh service area", { exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => typeof window.__coverageMapClick))
    .toBe("function");
  await page.evaluate(() => window.__coverageMapClick?.(12.01, 77.01));
  await expect(page.getByTestId("zone-edit-discard")).toBeEnabled();
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page
    .getByRole("button", {
      name: "Reallocation Pending",
      exact: true,
    })
    .click();
  await expect(
    page.getByText("Save or discard polygon changes", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Editing service area — Hari_Janeesh", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Undo", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("region", {
      name: /^(Affected Learners|Reallocation Pending|Reallocated)$/,
    }),
  ).toBeHidden();
  await page.getByTestId("zone-edit-discard").click();
  await page
    .getByRole("button", {
      name: "Reallocation Pending",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("region", {
      name: /^(Affected Learners|Reallocation Pending|Reallocated)$/,
    }),
  ).toBeVisible();
});

test("reallocation also preserves an unsaved rough-polygon flag", async ({
  page,
}) => {
  await mockedMap(page);
  await page
    .getByLabel("Edit Unavailable service area", { exact: true })
    .click();
  const rough = page.getByRole("switch", {
    name: "Rough polygon",
    exact: true,
  });
  await rough.click();
  await page
    .getByRole("button", {
      name: "Reallocation Pending",
      exact: true,
    })
    .click();
  await expect(
    page.getByText("Save or discard polygon changes", { exact: true }),
  ).toBeVisible();
  await expect(rough).toHaveAttribute("aria-checked", "true");
  await expect(
    page.getByRole("region", {
      name: /^(Affected Learners|Reallocation Pending|Reallocated)$/,
    }),
  ).toBeHidden();
  await page.getByTestId("zone-edit-discard").click();
  await expect(rough).toHaveAttribute("aria-checked", "false");
  await page
    .getByRole("button", {
      name: "Reallocation Pending",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("region", {
      name: /^(Affected Learners|Reallocation Pending|Reallocated)$/,
    }),
  ).toBeVisible();
});

test("undeployed backend shows actionable setup instructions, not an empty learner list", async ({
  page,
}) => {
  await mockedMap(page, { missingBackend: true });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page
    .getByRole("button", { name: "Reallocation Pending", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    "Trainer reallocation backend is not deployed",
  );
  await expect(page.getByRole("alert")).toContainText(
    "verify the coverage/scheduling RPC setup",
  );
  await expect(
    page.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "No learners have affected upcoming classes across instructors.",
      {
        exact: true,
      },
    ),
  ).toBeHidden();
});

for (const failure of [
  {
    name: "stopped local worker",
    status: 503,
    body: { message: "name resolution failed" },
    expected: ["localhost", "127.0.0.1", "[::1]"].includes(apiHostname)
      ? "Local Edge Function worker is unavailable"
      : "name resolution failed",
  },
  {
    name: "missing schema is not confused with a stopped worker",
    status: 503,
    body: {
      code: "TRAINER_REALLOCATION_NOT_CONFIGURED",
      error: "Reallocation migration is missing",
    },
    expected: "Reallocation migration is missing",
  },
  {
    name: "gateway authentication message",
    status: 401,
    body: { message: "Invalid JWT" },
    expected: "Invalid JWT",
  },
]) {
  test(`affected learners shows the actual failure: ${failure.name}`, async ({
    page,
  }) => {
    await mockedMap(page, { backendFailure: failure });
    await page.locator('button[title="Zoom to Unavailable"]').click();
    await page
      .getByRole("button", { name: "Reallocation Pending", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText(failure.expected);
    await expect(page.getByRole("alert")).not.toContainText(
      "Edge Function returned a non-2xx status code",
    );
    await expect(
      page.getByRole("button", { name: "Retry", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(
        "No learners have affected upcoming classes across instructors.",
        { exact: true },
      ),
    ).toHaveCount(0);
  });
}

test("Schedule Management lists active learners even when they have no schedules", async ({
  page,
}) => {
  await mockedMap(page);
  await page.goto("/admin/schedules");
  await page.getByRole("tab", { name: /Active Learners/ }).click();
  await expect(
    page.getByText("Showing 1 of 1 learners", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(learner.name, { exact: true })).toBeVisible();
});

test("Schedule Management shows the active-list SQL error and Retry instead of zero learners", async ({
  page,
}) => {
  const requests = await mockedMap(page, { scheduleLearnersFailure: "once" });
  await page.goto("/admin/schedules");
  await page.getByRole("tab", { name: /Active Learners/ }).click();
  await expect(page.getByRole("alert")).toContainText(
    'column reference "phone" is ambiguous',
  );
  await expect(
    page.getByText("No learners found", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Showing 0 of 0 learners", { exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Retry loading learners" }).click();
  await expect(page.getByText(learner.name, { exact: true })).toBeVisible();
  expect(requests.filter((r) => r.action === "scheduleLearners")).toHaveLength(
    2,
  );
});

test("Schedule Management completed-list failures are also visible", async ({
  page,
}) => {
  await mockedMap(page, { scheduleLearnersFailure: "always" });
  await page.goto("/admin/schedules");
  await page.getByRole("tab", { name: /Completed Learners/ }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Unable to load completed learners.",
  );
  await expect(
    page.getByText("No completed learners found", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Retry loading learners" }),
  ).toBeVisible();
});

for (const status of ["ready", "sent", "delivery_unknown"]) {
  test(`affected learners have no decision messaging controls even with historical ${status} metadata`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, {
      getSourceStatus: () => "on_break",
      getNotificationStatus: () => status,
    });
    await selectLearner(page, "Affected Learners");
    const panel = page.getByRole("region", {
      name: "Affected Learners",
      exact: true,
    });
    await expect(panel.getByTestId("learner-decision-status")).toHaveCount(0);
    await expect(
      panel.getByRole("button", { name: /Replacement · 1.8 km/ }),
    ).toBeVisible();
    await expect(
      panel.getByText(/WhatsApp|Heltar|Delivery uncertain|template connected/i),
    ).toHaveCount(0);
    await expect(
      panel.getByLabel("Leave start date", { exact: true }),
    ).toHaveCount(0);
    await expect(
      panel.getByLabel("Leave end date", { exact: true }),
    ).toHaveCount(0);
    await expect(
      panel.getByRole("button", { name: /prepare notification/i }),
    ).toHaveCount(0);
    await expect(
      panel.getByRole("button", {
        name: "Refresh decision status",
        exact: true,
      }),
    ).toHaveCount(0);
    expect(
      requests.some((r) =>
        [
          "prepareDecision",
          "respondDecision",
          "assign",
          "retryNotifications",
        ].includes(r.action as string),
      ),
    ).toBe(false);
  });
}
test("permanent reallocation keeps a short status without notification or assignment explanations", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  const status = page.getByTestId("reallocation-learner-detail");
  await expect(status).toContainText(
    "Current trainer is permanently unavailable.",
  );
  for (const text of [
    "no learner approval",
    "Eligible search",
    "No replacement has been",
    "WhatsApp",
    "NEW_INSTRUCTOR",
  ])
    await expect(status).not.toContainText(text);
  await expect(
    page.getByTestId("reallocation-learner-detail"),
  ).not.toContainText("Not requested");
  await expect(
    page.getByTestId("reallocation-learner-detail"),
  ).not.toContainText("Languages: Not recorded");
  expect(
    requests.some((r) =>
      ["prepareDecision", "assign", "retryNotifications"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
  await expect(
    page.getByLabel("Leave start date", { exact: true }),
  ).toHaveCount(0);
});
test("historical keep-same choices no longer block direct search for any affected class", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    classCount: 2,
    getSourceStatus: () => "on_break",
    getDecisionState: () => "SAME_INSTRUCTOR",
  });
  await selectLearner(page, "Affected Learners");
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  await page.getByLabel("Affected class", { exact: true }).selectOption("102");
  await expect
    .poll(() =>
      requests.some((r) => r.action === "search" && r.scheduleId === 102),
    )
    .toBe(true);
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  expect(
    requests.some((r) =>
      ["assign", "respondDecision", "prepareDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("pending metadata needs no preference refresh before direct reallocation", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    getDecisionState: () => "PENDING_RESPONSE",
  });
  await selectLearner(page, "Reallocation Pending");
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Refresh decision status" }),
  ).toHaveCount(0);
  expect(requests.some((r) => r.action === "search")).toBe(true);
  expect(
    requests.some((r) =>
      ["assign", "prepareDecision", "respondDecision", "myDecisions"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("global learner actions are available while the instructor popup keeps only its affected action", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await page.locator('button[title="Zoom to Unavailable"]').click();
  const card = page.getByTestId("info-card");
  await expect(page.getByTestId("global-affected")).toBeVisible();
  await expect(page.getByTestId("global-pending")).toBeVisible();
  await expect(
    card.getByRole("button", { name: "Reallocation Pending", exact: true }),
  ).toHaveCount(0);
  for (const name of ["Affected Learners", "Make Rough Polygon"]) {
    await expect(card.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await expect(
    page.getByRole("button", {
      name: "Affected learners / Reallocate",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("region", {
      name: /^(Affected Learners|Reallocation Pending|Reallocated)$/,
    }),
  ).toHaveCount(0);
  await expect
    .poll(() => requests.some((r) => r.action === "affected"))
    .toBe(true);
  expect(
    requests.some((r) => ["search", "assign"].includes(r.action as string)),
  ).toBe(false);
});

test("historical decisions no longer split affected learners, history or direct reallocation", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    learnerCount: 3,
    classCount: 2,
    withHistory: true,
    getLearnerDecisionState: (i) =>
      ["SAME_INSTRUCTOR", "PENDING_RESPONSE", "NEW_INSTRUCTOR"][i],
  });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page.getByTestId("info-card-affected-learners").click();
  const affected = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(affected.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(
    affected.getByText(
      "Pending-response and keep-same learners with affected upcoming classes. Replacement search is not available in this view.",
      { exact: true },
    ),
  ).toHaveCount(0);
  await expect(affected).not.toContainText("Keep same instructor");
  await expect(affected).not.toContainText("Pending response");
  await expect(affected.getByTestId("reallocation-history")).toHaveCount(0);
  await expect(
    affected.getByText("Existing history", { exact: true }),
  ).toHaveCount(0);
  await expect(
    affected.getByRole("button", { name: "History", exact: true }),
  ).toHaveCount(0);
  await expect(
    affected
      .getByTestId("trainer-learner-row")
      .filter({ hasText: "New instructor" }),
  ).toHaveCount(0);
  await affected.getByTestId("trainer-learner-row").first().click();
  await expect(affected.getByTestId("learner-decision-status")).toHaveCount(0);
  await expect(
    affected.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  await expect(
    affected.getByLabel("Affected class", { exact: true }).locator("option"),
  ).toHaveCount(3);
  await expect(
    affected.getByTestId("reallocation-learner-detail"),
  ).toContainText("Current trainer: Unavailable");
  expect(requests.some((r) => r.action === "search")).toBe(true);
  await page
    .getByRole("button", { name: "Reallocation Pending", exact: true })
    .click();
  const reallocation = page.getByRole("region", {
    name: "Reallocation Pending",
    exact: true,
  });
  await expect(affected).toHaveCount(0);
  await expect(reallocation.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(
    reallocation.getByTestId("trainer-learner-row").last(),
  ).toContainText("Affected Learner 3");
  await expect(
    reallocation.getByTestId("trainer-learner-decision"),
  ).toHaveCount(0);
  await expect(reallocation).not.toContainText("Keep same instructor");
  await expect(reallocation).not.toContainText("Pending response");
  await expect(
    reallocation.getByText(
      "Only learners with NEW_INSTRUCTOR and affected upcoming classes. Existing eligible-instructor search is available; no assignments or bookings are made.",
      { exact: true },
    ),
  ).toHaveCount(0);
  await expect(reallocation.getByTestId("reallocation-history")).toHaveCount(0);
  await expect(
    reallocation.getByText("Existing history", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await reallocation.getByTestId("trainer-learner-row").last().click();
  await expect(
    reallocation.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  await expect(
    reallocation
      .getByLabel("Affected class", { exact: true })
      .locator("option"),
  ).toHaveCount(3);
  expect(
    requests.some((r) => r.action === "search" && r.scheduleId === 121),
  ).toBe(true);
  await page.getByTestId("info-card-affected-learners").click();
  await expect(affected.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(
    page.getByText("Eligible replacement instructors", { exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Affected Learner 3",
          ).length,
      ),
    )
    .toBe(0);
  expect(
    requests.some((r) =>
      ["assign", "retryNotifications", "prepareDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("inactive instructor learners appear in both views without learner approval", async ({
  page,
}) => {
  const requests = await mockedMap(page, { learnerCount: 2 });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page.getByTestId("info-card-affected-learners").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(2);
  await page
    .getByRole("button", { name: "Reallocation Pending", exact: true })
    .click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(2);
  await page.getByTestId("trainer-learner-row").first().click();
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer is permanently unavailable.",
  );
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  expect(
    requests.some((r) =>
      ["assign", "respondDecision"].includes(r.action as string),
    ),
  ).toBe(false);
});

for (const view of ["Affected Learners", "Reallocation Pending"]) {
  test(`${view} has a proper empty state for an available instructor`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, { active: true });
    await page.locator('button[title="Zoom to Unavailable"]').click();
    await page
      .getByTestId(
        view === "Affected Learners" ? "global-affected" : "global-pending",
      )
      .click();
    const panel = page.getByRole("region", { name: view, exact: true });
    await expect(panel.getByRole("status")).toContainText(
      view === "Affected Learners"
        ? "No learners have affected upcoming classes"
        : "No learners are awaiting reallocation",
    );
    await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(0);
    expect(
      requests.some((r) => ["search", "assign"].includes(r.action as string)),
    ).toBe(false);
  });
  test(`${view} shows loading before the existing affected query resolves`, async ({
    page,
  }) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mockedMap(page, { affectedGate: () => gate });
    await page.locator('button[title="Zoom to Unavailable"]').click();
    await page
      .getByTestId(
        view === "Affected Learners" ? "global-affected" : "global-pending",
      )
      .click();
    const panel = page.getByRole("region", { name: view, exact: true });
    await expect(panel.getByRole("status")).toContainText(`Loading ${view}`);
    await expect(
      panel.getByText(/No learners|No pending-response/),
    ).toHaveCount(0);
    release();
    await expect(
      panel.getByText(`Loading ${view}…`, { exact: true }),
    ).toHaveCount(0);
  });
  test(`${view} retains the existing error and Retry state, not a false empty list`, async ({
    page,
  }) => {
    await mockedMap(page, {
      backendFailure: { status: 503, body: { error: "Local test error" } },
    });
    await page.locator('button[title="Zoom to Unavailable"]').click();
    await page
      .getByTestId(
        view === "Affected Learners" ? "global-affected" : "global-pending",
      )
      .click();
    const panel = page.getByRole("region", { name: view, exact: true });
    await expect(panel.getByRole("alert")).toContainText("Local test error");
    await expect(
      panel.getByRole("button", { name: "Retry", exact: true }),
    ).toBeVisible();
    await expect(
      panel.getByText(/No learners|No pending-response/),
    ).toHaveCount(0);
  });
}

test("Make Rough Polygon still flips only is_rough on the existing row, with intercepted writes", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page
    .getByRole("button", { name: "Make Rough Polygon", exact: true })
    .click();
  await expect(
    page.getByText("Polygon demoted", { exact: true }),
  ).toBeVisible();
  expect(requests.filter((r) => r.action === "demotePolygon")).toEqual([
    { action: "demotePolygon", is_rough: true, rowId: "eq.zone-0" },
  ]);
  await expect(
    page.getByRole("button", { name: "Make normal polygon", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("switch", { name: "Show Rough Polygons", exact: true }),
  ).toHaveAttribute("aria-checked", "false");
});

test("selecting another instructor clears the previous learner view without leaking its learners", async ({
  page,
}) => {
  const other = extraContext(1, "active");
  other.learners = [];
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [other],
  });
  await selectLearner(page, "Affected Learners");
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  const searches = requests.filter((r) => r.action === "search").length;
  await page.locator('button[title="Zoom to Global instructor 1"]').click();
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await page.getByTestId("info-card-affected-learners").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Affected Learners", exact: true }),
  ).toContainText("No learners have affected upcoming classes");
  expect(requests.filter((r) => r.action === "search").length).toBe(searches);
});

test("global sidebar counts precede Mapped and reuse startup discovery across views", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await expect(page.getByTestId("global-learner-actions")).toBeVisible();
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (1)",
  );
  const before = requests.filter((r) => r.action === "affected").length;
  const actions = await page
    .getByTestId("global-learner-actions")
    .boundingBox();
  const mapped = await page.getByText(/^Mapped \(/).boundingBox();
  expect(actions!.y).toBeLessThan(mapped!.y);
  await page.getByTestId("global-affected").click();
  await expect(
    page.getByRole("region", { name: "Affected Learners", exact: true }),
  ).toBeVisible();
  await expect
    .poll(
      () =>
        new Set(
          requests
            .filter((r) => r.action === "affected")
            .map((r) => r.instructorId),
        ).size,
    )
    .toBe(2);
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  expect(requests.filter((r) => r.action === "affected").length).toBe(before);
});

test("global Affected Learners includes all relevant source contexts, independent of map filters and polygons", async ({
  page,
}) => {
  const keep = extraContext(1, "on_break", "SAME_INSTRUCTOR");
  const leave = extraContext(2, "active", "PENDING_RESPONSE");
  const permanent = extraContext(3, "inactive", "NEW_INSTRUCTOR");
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [keep, leave, permanent],
    unmappedInstructorIds: [keep.instructor.id_instructor],
  });
  await page.getByLabel("Filter instructors").fill("Nobody matches");
  for (const name of [
    "Show Active instructors",
    "Show On Break instructors",
    "Show Inactive instructors",
  ])
    await page.getByRole("switch", { name, exact: true }).click();
  await page.getByTestId("global-affected").click();
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(4);
  await expect(
    panel
      .getByTestId("trainer-learner-row")
      .filter({ hasText: "New instructor" }),
  ).toHaveCount(0);
  await expect(panel).toContainText("Current trainer: Global instructor 1");
  await expect(panel).toContainText("Current trainer: Global instructor 2");
  await panel
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 2" })
    .click();
  await expect(panel.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer: Global instructor 2",
  );
  await expect(panel.getByTestId("reallocation-learner-detail")).toContainText(
    "Global pickup 2",
  );
  await expect(panel.getByLabel("Affected class", { exact: true })).toHaveValue(
    "202",
  );
  expect(
    requests.some((r) =>
      ["assign", "respondDecision", "prepareDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("global Reallocation includes forced-new and explicit-new learners and keeps the selected original source", async ({
  page,
}) => {
  const permanent = extraContext(1, "inactive", "NEW_INSTRUCTOR");
  const explicit = extraContext(2, "active", "NEW_INSTRUCTOR");
  const keep = extraContext(3, "on_break", "SAME_INSTRUCTOR");
  const requests = await mockedMap(page, {
    extraContexts: [permanent, explicit, keep],
  });
  await page.getByTestId("global-pending").click();
  const panel = page.getByRole("region", {
    name: "Reallocation Pending",
    exact: true,
  });
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(4);
  await expect(panel).not.toContainText("Keep same instructor");
  await panel
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 1" })
    .click();
  await expect(panel.getByTestId("learner-decision-status")).toHaveCount(0);
  await expect(panel.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer is permanently unavailable.",
  );
  await expect(panel.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer: Global instructor 1",
  );
  await expect(panel.getByLabel("Affected class", { exact: true })).toHaveValue(
    "201",
  );
  await expect(
    panel.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  await panel.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await expect(panel.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer: Global instructor 1",
  );
  expect(
    requests.some((r) => r.action === "search" && r.scheduleId === 201),
  ).toBe(true);
  expect(
    requests.some((r) =>
      ["assign", "respondDecision", "retryNotifications"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("the same learner under two original instructors has separate rows and classes, with one shared detail UI", async ({
  page,
}) => {
  const same = extraContext(1, "on_break", "SAME_INSTRUCTOR", true);
  await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [same],
  });
  await page.getByTestId("global-affected").click();
  const rows = page.getByTestId("trainer-learner-row");
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (1)",
  );
  await expect(
    page.getByRole("heading", { name: "Affected Learners (1)", exact: true }),
  ).toBeVisible();
  await rows
    .filter({ hasText: "Current trainer: Global instructor 1" })
    .click();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "201",
  );
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer: Global instructor 1",
  );
  await page
    .getByRole("button", { name: "Back to Affected Learners", exact: true })
    .click();
  await rows.filter({ hasText: "Current trainer: Unavailable" }).click();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "101",
  );
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer: Unavailable",
  );
});

test("local affected lists identify their database and link only to same-environment Schedule Management", async ({
  page,
}) => {
  await mockedMap(page);
  await selectLearner(page);
  const notice = page.getByTestId("coverage-data-source");
  await expect(notice).toContainText(
    "Local database — separate from production",
  );
  const link = notice.getByRole("link", { name: "local Schedule Management" });
  await expect(link).toHaveAttribute("href", "/admin/schedules");
  expect(
    await link.evaluate(
      (element) =>
        new URL((element as HTMLAnchorElement).href).origin ===
        window.location.origin,
    ),
  ).toBe(true);
});

test("refreshing affected classes removes old appointments and replaces five classes with only the two current source records", async ({
  page,
}) => {
  await page.clock.install();
  let refreshed = false;
  await mockedMap(page, {
    classCount: 5,
    getCurrentScheduleIds: () => (refreshed ? [101, 102] : null),
    getScheduleState: (id) =>
      refreshed
        ? {
            date: id === 101 ? "2030-01-07" : "2030-01-08",
            start_time: "17:00:00",
            end_time: "18:00:00",
          }
        : id === 103
          ? { date: "2030-01-24" }
          : {},
  });
  await selectLearner(page);
  const classes = page.getByLabel("Affected class", { exact: true });
  await expect(classes.locator('option:not([value=""])')).toHaveCount(5);
  await expect(classes).toContainText("2030-01-24");
  refreshed = true;
  await page.clock.runFor(21000);
  await expect(classes.locator('option:not([value=""])')).toHaveCount(2);
  await expect(classes).not.toContainText("2030-01-24");
  await expect(classes.locator('option[value="101"]')).toHaveText(
    "2030-01-07 · 17:00–18:00 IST",
  );
  await expect(classes.locator('option[value="102"]')).toHaveText(
    "2030-01-08 · 17:00–18:00 IST",
  );
  await page
    .getByRole("button", { name: "Back to Reallocation Pending", exact: true })
    .click();
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "2 affected classes",
  );
  await expect(page.getByTestId("trainer-learner-row")).not.toContainText(
    "5 affected classes",
  );
});

test("switching affected lessons uses each class's assigned instructor, search and reschedule identity", async ({
  page,
}) => {
  const other = extraContext(1);
  other.learners = [];
  const otherId = other.instructor.id_instructor;
  const requests = await mockedMap(page, {
    classCount: 2,
    extraContexts: [other],
    getDetectionSignal: () => ({
      reschedule_count: 3,
      trainer_missed_count: 1,
      is_affected: true,
    }),
    getScheduleState: (id) => (id === 102 ? { instructor_id: otherId } : {}),
    getSearchCandidates: (id) => [
      {
        id: replacement,
        name: id === 102 ? "Replacement for B" : "Replacement for A",
        distanceKm: 1.8,
        slots: [{ ...newSlot, date: id === 102 ? "2030-01-03" : oldSlot.date }],
        compatibility: "Verified service area · active · valid slots",
      },
    ],
    conflict: true,
  });
  await selectLearner(page);
  const detail = page.getByTestId("reallocation-learner-detail");
  const classes = detail.getByLabel("Affected class", { exact: true });
  const current = detail.getByTestId("trainer-current-name");
  await expect(classes).toHaveValue("101");
  await expect(classes.locator("option")).toHaveCount(3);
  await expect(current).toHaveText("Unavailable");
  await expect(detail.getByTestId("coverage-detection")).toContainText(
    "3 reschedule(s)",
  );
  await expect(detail).toContainText(
    "Current trainer is permanently unavailable.",
  );
  await detail.getByRole("button", { name: /Replacement for A ·/ }).click();
  await detail.getByRole("button", { name: /^Select / }).click();
  await detail
    .getByRole("textbox", { name: "Reason", exact: true })
    .fill("Reason for A only");

  await classes.selectOption("102");
  await expect(current).toHaveText("Global instructor 1");
  await expect(detail).not.toContainText(
    "Current trainer is permanently unavailable.",
  );
  await expect(detail).toContainText("Transmission: Global car 1");
  await expect(detail.getByTestId("coverage-detection")).toHaveCount(0);
  await expect(detail.getByTestId("replacement-slots")).toHaveCount(0);
  await expect(
    detail.getByRole("textbox", { name: "Reason", exact: true }),
  ).toHaveCount(0);
  await expect(
    detail.getByRole("button", { name: /Replacement for A ·/ }),
  ).toHaveCount(0);
  await expect(
    detail.getByRole("button", { name: "Reschedule Class", exact: true }),
  ).toBeDisabled();
  await detail.getByRole("button", { name: /Replacement for B ·/ }).click();
  await detail.getByRole("button", { name: /^Select / }).click();
  const reason = detail.getByRole("textbox", { name: "Reason", exact: true });
  await expect(reason).toHaveValue("");
  await reason.fill("Unsaved reason for B");

  await classes.selectOption("101");
  await expect(current).toHaveText("Unavailable");
  await expect(detail).not.toContainText("Transmission: Global car 1");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(detail.getByTestId("replacement-slots")).toHaveCount(0);
  await expect(
    detail.getByRole("button", { name: /Replacement for A ·/ }),
  ).toBeVisible();
  // Switching back and forth must never retain the other class's instructor.
  for (const [id, name] of [
    ["102", "Global instructor 1"],
    ["101", "Unavailable"],
    ["102", "Global instructor 1"],
  ]) {
    await classes.selectOption(id);
    await expect(current).toHaveText(name);
  }
  await detail.getByRole("button", { name: /Replacement for B ·/ }).click();
  await detail.getByRole("button", { name: /^Select / }).click();
  await expect(reason).toHaveValue("");
  await reason.fill("Reason for B only");
  await detail
    .getByRole("button", { name: "Reschedule Class", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("Availability changed");
  expect(requests.find((r) => r.action === "reschedule")).toMatchObject({
    scheduleId: 102,
    reason: "Reason for B only",
    expected: { id: 102, instructor_id: otherId, date: "2030-01-03" },
  });
  expect(
    requests.filter((r) => r.action === "search").map((r) => r.scheduleId),
  ).toEqual(expect.arrayContaining([101, 102]));
});

for (const view of ["Reallocation Pending", "Affected Learners"])
  test(`an awaiting-confirmation lesson displays its actual assigned instructor without searching it again in ${view}`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, {
      classCount: 2,
      getScheduleState: (id) =>
        id === 102 ? { instructor_id: replacement } : {},
      unconfirmedScheduleIds: [102],
    });
    await selectLearner(page, view);
    const detail = page.getByTestId("reallocation-learner-detail");
    const classes = detail.getByLabel("Affected class", { exact: true });
    await expect(detail.getByTestId("trainer-current-name")).toHaveText(
      "Unavailable",
    );
    await classes.selectOption("102");
    await expect(detail.getByTestId("trainer-current-name")).toHaveText(
      "Replacement",
    );
    await expect(detail).toContainText(
      "The existing instructor assignment is not yet complete.",
    );
    await expect(detail).not.toContainText(
      "Current trainer is permanently unavailable.",
    );
    await expect(
      detail.getByRole("heading", {
        name: "Eligible Replacement Instructors",
        exact: true,
      }),
    ).toHaveCount(0);
    expect(
      requests.some((r) => r.action === "search" && r.scheduleId === 102),
    ).toBe(false);
    await classes.selectOption("101");
    await expect(detail.getByTestId("trainer-current-name")).toHaveText(
      "Unavailable",
    );
    await expect(
      detail.getByRole("button", { name: /Replacement · 1.8 km/ }),
    ).toBeVisible();
  });

test("an unknown selected-class instructor never falls back to another lesson's trainer", async ({
  page,
}) => {
  await mockedMap(page, {
    classCount: 2,
    getScheduleState: (id) =>
      id === 102
        ? { instructor_id: "10000000-0000-4000-8000-000000000099" }
        : {},
  });
  await selectLearner(page);
  const detail = page.getByTestId("reallocation-learner-detail");
  await detail
    .getByLabel("Affected class", { exact: true })
    .selectOption("102");
  await expect(detail.getByTestId("trainer-current-name")).toHaveText(
    "Instructor not found",
  );
  await expect(detail).not.toContainText(
    "Current trainer is permanently unavailable.",
  );
});

test("instructor-specific Affected Learners remains scoped after using the global cached data", async ({
  page,
}) => {
  const other = extraContext(1);
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [other],
  });
  await page.getByTestId("global-affected").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(2);
  await page
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 1" })
    .click();
  await expect(page.getByTestId("info-card")).toContainText(
    "Global instructor 1",
  );
  await expect(
    page
      .getByTestId("info-card")
      .getByRole("button", { name: "Reallocation Pending", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (2)",
  );
  await expect(page.getByTestId("info-card-affected-learners")).toHaveText(
    "Affected Learners (1)",
  );
  const before = requests.filter((r) => r.action === "affected").length;
  await page.getByTestId("info-card-affected-learners").click();
  await expect(
    page.getByRole("heading", { name: "Affected Learners (1)", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "Global learner 1",
  );
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "201",
  );
  expect(requests.filter((r) => r.action === "affected").length).toBe(before);
});

test("switching global source details never restores messaging controls", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [extraContext(1)],
  });
  await page.getByTestId("global-affected").click();
  for (const name of ["Global learner 1", "Current trainer: Unavailable"]) {
    await page
      .getByTestId("trainer-learner-row")
      .filter({ hasText: name })
      .click();
    const detail = page.getByTestId("reallocation-learner-detail");
    await expect(detail.getByText(/WhatsApp|Heltar/i)).toHaveCount(0);
    await expect(detail.getByLabel(/Leave (start|end) date/)).toHaveCount(0);
    await expect(
      detail.getByRole("button", { name: /prepare notification/i }),
    ).toHaveCount(0);
    await page
      .getByRole("button", { name: "Back to Affected Learners", exact: true })
      .click();
  }
  expect(
    requests.some((r) =>
      ["prepareDecision", "myDecisions", "assign", "respondDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("partial global failures show healthy results and retry only failed instructors", async ({
  page,
}) => {
  const failed = extraContext(1);
  let failures = [failed.instructor.id_instructor];
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [failed, extraContext(2)],
    getFailingInstructorIds: () => failures,
  });
  await page.getByTestId("global-affected").click();
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(panel.getByRole("alert")).toContainText(
    "1 instructor(s) could not be loaded",
  );
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(2);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (—)",
  );
  const sourceRequests = requests.filter(
    (r) => r.action === "affected" && r.instructorId === source,
  ).length;
  failures = [];
  await panel.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (3)",
  );
  expect(
    requests.filter((r) => r.action === "affected" && r.instructorId === source)
      .length,
  ).toBe(sourceRequests);
});

test("143-instructor discovery uses twelve HTTP requests and reuses them in every section", async ({
  page,
}) => {
  await page.clock.install();
  const batches: string[][] = [];
  page.on("request", (request) => {
    if (
      request.url().includes("/functions/v1/trainer-reallocation") &&
      request.method() === "POST"
    ) {
      const body = request.postDataJSON();
      if (body.action === "affectedBatch") batches.push(body.instructorIds);
    }
  });
  await mockedMap(page, {
    extraContexts: Array.from({ length: 141 }, (_, i) => ({
      ...extraContext(i + 1),
      learners: [],
    })),
  });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (1)",
  );
  expect(batches).toHaveLength(12);
  expect(new Set(batches.flat()).size).toBe(143);
  for (const view of [
    "affected",
    "pending",
    "reallocated",
    "stuck",
    "no_replacement",
  ]) {
    await page.getByTestId(`global-${view}`).click();
    await expect(
      page.getByTestId("trainer-reallocation-content"),
    ).toBeVisible();
  }
  expect(batches).toHaveLength(12);
  await page.clock.fastForward(20100);
  await expect.poll(() => batches.flat().length).toBe(286);
  expect(batches.length).toBeLessThanOrEqual(24);
});

test("independent lists and counts do not wait for slow class eligibility, without guessing Pending or No Replacement", async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await mockedMap(page, { searchGate: () => gate });
    await expect(page.getByTestId("global-affected")).toHaveText(
      "Affected Learners (1)",
    );
    await expect(page.getByTestId("global-reallocated")).toHaveText(
      "Reallocated (0)",
    );
    await expect(page.getByTestId("global-stuck")).toHaveText(
      "Stuck Learners (0)",
    );
    await expect(page.getByTestId("global-pending")).toHaveText(
      "Reallocation Pending (—)",
    );
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (—)",
    );
    await page.getByTestId("global-affected").click();
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    release();
    await expect(page.getByTestId("global-pending")).toHaveText(
      "Reallocation Pending (1)",
    );
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (0)",
    );
  } finally {
    release();
  }
});

test("count discovery limits concurrency and continues after closing a learner panel", async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = await mockedMap(page, {
    extraContexts: [1, 2, 3, 4, 5].map((n) => extraContext(n)),
    affectedGate: () => gate,
  });
  await page.getByTestId("global-affected").click();
  await expect
    .poll(() => requests.filter((r) => r.action === "affected").length)
    .toBe(4);
  await page
    .getByRole("button", { name: "Close Affected Learners", exact: true })
    .click();
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (—)",
  );
  release();
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (6)",
  );
  expect(requests.filter((r) => r.action === "affected").length).toBe(7);
  await expect(
    page.getByRole("region", { name: "Affected Learners", exact: true }),
  ).toHaveCount(0);
});

test("switching global views clears selected learner, replacement and location overlays", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    extraContexts: [
      extraContext(1, "on_break", "SAME_INSTRUCTOR"),
      extraContext(2, "inactive", "NEW_INSTRUCTOR"),
    ],
  });
  await page.getByTestId("global-pending").click();
  await page
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 2" })
    .click();
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Global learner 2",
          ).length,
      ),
    )
    .toBe(1);
  const searches = requests.filter((r) => r.action === "search").length;
  await page.getByTestId("global-affected").click();
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Global learner 2",
          ).length,
      ),
    )
    .toBe(0);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(3);
  expect(requests.filter((r) => r.action === "search").length).toBe(searches);
  await page
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 1" })
    .click();
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  expect(
    requests.some((r) => r.action === "search" && r.scheduleId === 201),
  ).toBe(true);
});

for (const view of ["affected", "pending"] as const) {
  test(`${view} cards show concise summaries and highlight learner/current trainer names`, async ({
    page,
  }) => {
    const current = extraContext(
      1,
      view === "affected" ? "on_break" : "inactive",
      view === "affected" ? "PENDING_RESPONSE" : "NEW_INSTRUCTOR",
    );
    const location =
      "123 Example Street, Example Layout, Near Example School, Bangalore, Karnataka 560001, India";
    current.learners[0].learner.pick_up_location = location;
    current.learners[0].schedules.push({
      ...current.learners[0].schedules[0],
      id: 301,
    });
    current.learners[0].decision.affected_schedule_ids.push(301);
    const requests = await mockedMap(page, {
      getSourceStatus: () => (view === "affected" ? "on_break" : "inactive"),
      extraContexts: [current],
    });
    await page.getByTestId(`global-${view}`).click();
    const panel = page.getByRole("region", {
      name: view === "affected" ? "Affected Learners" : "Reallocation Pending",
      exact: true,
    });
    const row = panel
      .getByTestId("trainer-learner-row")
      .filter({ hasText: "Global learner 1" });
    await expect(row).toBeVisible();
    await expect(row.getByTestId("trainer-learner-name")).toHaveText(
      "Global learner 1",
    );
    await expect(row.getByTestId("trainer-current-name")).toHaveText(
      "Global instructor 1",
    );
    for (const id of ["trainer-learner-name", "trainer-current-name"]) {
      await expect(row.getByTestId(id)).toHaveClass(/bg-primary\/10/);
      await expect(row.getByTestId(id)).toHaveCSS("font-weight", "600");
    }
    await expect(row.getByTestId("trainer-learner-location")).toHaveAttribute(
      "title",
      location,
    );
    await expect(row.getByTestId("trainer-learner-location")).toHaveCSS(
      "text-overflow",
      "ellipsis",
    );
    await expect(row).toContainText("Next: 2030-01-02 · 10:00–11:00 IST");
    await expect(row).toContainText("2 affected classes");
    await expect(row.getByTestId("trainer-learner-decision")).toHaveCount(0);
    for (const text of [
      "At Risk",
      "Reallocation Required",
      "Classes remaining",
      "PENDING_RESPONSE",
      "SAME_INSTRUCTOR",
      "NEW_INSTRUCTOR",
    ])
      await expect(row).not.toContainText(text);
    expect(requests.some((r) => r.action === "search")).toBe(false);
    const testInfo = test.info();
    await testInfo.attach(`${view}-compact-cards`, {
      body: await panel.screenshot(),
      contentType: "image/png",
    });
    await row.click();
    const detail = panel.getByTestId("reallocation-learner-detail");
    await expect(detail.getByText(location, { exact: true })).toBeVisible();
    await expect(detail).toContainText("Classes remaining: 6 lesson hours");
    for (const id of ["trainer-learner-name", "trainer-current-name"])
      await expect(detail.getByTestId(id)).toHaveClass(/bg-primary\/10/);
    await expect(detail.getByTestId("learner-decision-status")).toHaveCount(0);
    await expect(
      detail.getByRole("button", { name: /Replacement · 1.8 km/ }),
    ).toBeVisible();
    expect(requests.some((r) => r.action === "assign")).toBe(false);
    expect(requests.some((r) => r.action === "search")).toBe(true);
  });
}

test("temporary source details show eligible instructors without a learner-choice box", async ({
  page,
}) => {
  await mockedMap(page, {
    getSourceStatus: () => "on_break",
    getDecisionState: () => "NEW_INSTRUCTOR",
  });
  await selectLearner(page);
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  const status = page.getByTestId("reallocation-learner-detail");
  await expect(status).not.toContainText("Learner requested a new instructor.");
  for (const text of [
    "permanently unavailable",
    "Eligible search",
    "No replacement has been",
    "WhatsApp",
  ])
    await expect(status).not.toContainText(text);
  await expect(
    page.getByTestId("reallocation-learner-detail"),
  ).not.toContainText("Original class duration is preserved");
  await expect(
    page.getByTestId("reallocation-learner-detail"),
  ).not.toContainText("Existing map filters still apply");
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).not.toContainText("Verified service area");
});

test.describe("clear IST replacement slots", () => {
  test.use({ timezoneId: "America/Los_Angeles" });

  test("all 30 returned alternatives remain available, sorted and grouped by date without a 20-slot cut-off", async ({
    page,
  }) => {
    const starts = ["07:30", "08:00", "08:30", "09:00", "09:30"];
    const ends = ["08:30", "09:00", "09:30", "10:00", "10:30"];
    const slots = Array.from({ length: 30 }, (_, i) => ({
      ...newSlot,
      date: `2030-01-${String(2 + Math.floor(i / 5)).padStart(2, "0")}`,
      start_time: starts[i % 5],
      end_time: ends[i % 5],
    })).reverse();
    const requests = await mockedMap(page, { replacementSlots: slots });
    await selectLearner(page);
    const instructor = page.getByRole("button", {
      name: /Replacement · 1.8 km/,
    });
    await expect(instructor).toContainText(
      "Next: Wed, 02 Jan, 2030 · 7:30 AM – 8:30 AM IST",
    );
    await expect(instructor).toContainText("30 available slots");
    await instructor.click();
    const available = page.getByTestId("replacement-slots");
    await expect(available).toContainText("All times IST");
    const days = available.getByTestId("replacement-slot-day");
    await expect(days).toHaveCount(6);
    await expect(available.getByTestId("replacement-slot-time")).toHaveCount(
      30,
    );
    expect(
      await days.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-date")),
      ),
    ).toEqual([
      "2030-01-02",
      "2030-01-03",
      "2030-01-04",
      "2030-01-05",
      "2030-01-06",
      "2030-01-07",
    ]);
    await expect(
      days.first().getByTestId("replacement-slot-time").first(),
    ).toHaveText("7:30 AM – 8:30 AM");
    await expect(
      days.first().getByTestId("replacement-slot-time").nth(1),
    ).toHaveText("8:00 AM – 9:00 AM");
    await expect(
      days.last().getByTestId("replacement-slot-time").first(),
    ).not.toBeVisible();
    await days.last().locator("summary").click();
    await expect(
      days.last().getByTestId("replacement-slot-time").last(),
    ).toBeVisible();
    const rendered = await days.evaluateAll((nodes) =>
      nodes.flatMap((node) =>
        Array.from(
          node.querySelectorAll('[data-testid="replacement-slot-time"]'),
        ).map(
          (slot) =>
            `${node.getAttribute("data-date")}|${slot.getAttribute("data-start")}|${slot.getAttribute("data-end")}`,
        ),
      ),
    );
    expect([...rendered].sort()).toEqual(
      slots
        .map((slot) => `${slot.date}|${slot.start_time}|${slot.end_time}`)
        .sort(),
    );
    await expect(
      available.getByRole("button", {
        name: "Back to eligible instructors",
        exact: true,
      }),
    ).toBeVisible();
    // One Back button plus one selectable button per returned slot; each
    // slot remains independently selectable for the Reschedule Class flow.
    await expect(available.locator("button")).toHaveCount(31);
    await expect(available.locator("select, input")).toHaveCount(0);
    expect(requests.some((r) => r.action === "assign")).toBe(false);
  });

  test("AM/PM, midnight and original two-hour ranges are shown without browser timezone shifts or merging", async ({
    page,
  }) => {
    const slots = [
      { ...newSlot, start_time: "10:30", end_time: "12:30" },
      { ...newSlot, start_time: "12:00", end_time: "14:00" },
      { ...newSlot, start_time: "00:00", end_time: "02:00" },
      { ...newSlot, start_time: "22:00", end_time: "24:00" },
    ];
    await mockedMap(page, {
      classEndTime: "12:00:00",
      replacementSlots: slots,
    });
    await selectLearner(page);
    await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
    const available = page.getByTestId("replacement-slots");
    await expect(available.locator("summary")).toContainText(
      "Wed, 02 Jan, 2030",
    );
    await expect(available.getByTestId("replacement-slot-time")).toHaveText([
      "12:00 AM – 2:00 AM",
      "10:30 AM – 12:30 PM",
      "12:00 PM – 2:00 PM",
      "10:00 PM – 12:00 AM (+1 day)",
    ]);
    await expect(available).not.toContainText(
      "Slot booking and assignment are not part",
    );
    await expect(
      page.getByRole("button", { name: "Assign Trainer & Slot", exact: true }),
    ).toHaveCount(0);
  });
});

for (const empty of [false, true]) {
  test(`Reallocation has no decision refresh button with ${empty ? "no" : "available"} eligible instructors`, async ({
    page,
  }) => {
    await mockedMap(page, { empty });
    await selectLearner(page);
    const panel = page.getByRole("region", {
      name: "Reallocation Pending",
      exact: true,
    });
    await expect(
      panel.getByTestId("reallocation-learner-detail"),
    ).toBeVisible();
    await expect(
      panel.getByRole("button", {
        name: "Refresh decision status",
        exact: true,
      }),
    ).toHaveCount(0);
    if (empty)
      await expect(
        panel.getByText("No eligible replacement instructor found.", {
          exact: true,
        }),
      ).toBeVisible();
    else
      await expect(
        panel.getByRole("button", { name: /Replacement · 1.8 km/ }),
      ).toBeVisible();
  });
}

test("closing an instructor's slots returns focus to its card and retains the learner and affected class", async ({
  page,
}) => {
  const requests = await mockedMap(page, { classCount: 2 });
  await selectLearner(page);
  await page.getByLabel("Affected class", { exact: true }).selectOption("102");
  const instructor = page.getByRole("button", { name: /Replacement · 1.8 km/ });
  await instructor.click();
  const slots = page.getByTestId("replacement-slots");
  await expect(slots).toBeVisible();
  await expect(instructor).toHaveAttribute("aria-pressed", "true");
  const searches = requests.filter((r) => r.action === "search").length;
  await slots
    .getByRole("button", { name: "Back to eligible instructors", exact: true })
    .press("Enter");
  await expect(slots).toHaveCount(0);
  await expect(instructor).toHaveAttribute("aria-pressed", "false");
  await expect(instructor).toBeFocused();
  await expect(
    page
      .getByTestId("reallocation-learner-detail")
      .getByTestId("trainer-learner-name"),
  ).toHaveText("Affected Learner");
  await expect(page.getByTestId("trainer-current-name")).toHaveText(
    "Unavailable",
  );
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "102",
  );
  await instructor.press("Enter");
  await expect(slots).toBeVisible();
  await expect(slots.getByTestId("replacement-slot-day")).toHaveAttribute(
    "data-date",
    "2030-01-03",
  );
  expect(requests.filter((r) => r.action === "search").length).toBe(searches);
  expect(
    requests.some((r) =>
      ["assign", "prepareDecision", "retryNotifications"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

for (const view of ["affected", "pending"] as const) {
  test(`${view} recovers a timed-out list using Retry rather than staying on Loading forever`, async ({
    page,
  }) => {
    await page.clock.install();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests = await mockedMap(page, {
      getSourceStatus: () => (view === "affected" ? "on_break" : "inactive"),
      affectedGate: () => gate,
    });
    await page.getByTestId(`global-${view}`).click();
    const panel = page.getByRole("region", {
      name: view === "affected" ? "Affected Learners" : "Reallocation Pending",
      exact: true,
    });
    await expect(panel.getByRole("status")).toContainText("Loading");
    await expect
      .poll(() => requests.filter((r) => r.action === "affected").length)
      .toBe(2);
    await page.clock.fastForward(20001);
    await expect(panel.getByRole("alert")).toContainText(
      "Loading trainer data timed out",
    );
    await expect(panel.getByText(/No learners have affected/)).toHaveCount(0);
    release();
    await panel.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(1);
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(panel.getByTestId("trainer-learner-name")).toHaveText(
      "Affected Learner",
    );
    expect(
      requests.some((r) =>
        ["assign", "search", "retryNotifications"].includes(r.action as string),
      ),
    ).toBe(false);
  });
}

for (const view of ["Affected Learners", "Reallocation Pending"] as const) {
  test(`${view} lists genuine affected learners with no decision metadata and opens direct search`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, {
      getSourceStatus: () => "on_break",
      omitDecision: true,
    });
    await selectLearner(page, view);
    await expect(
      page.getByRole("button", { name: /Replacement · 1.8 km/ }),
    ).toBeVisible();
    await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
    await expect(
      page.getByText(
        /Awaiting learner preference|Response deadline|PENDING_RESPONSE/,
      ),
    ).toHaveCount(0);
    expect(requests.some((r) => r.action === "search")).toBe(true);
    expect(
      requests.some((r) =>
        [
          "prepareDecision",
          "respondDecision",
          "myDecisions",
          "assign",
        ].includes(r.action as string),
      ),
    ).toBe(false);
  });
}

for (const status of ["suspended", "offboarded"])
  test(`${status} automatically appears in the existing affected flow and status controls`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, { getSourceStatus: () => status });
    await page.getByTestId("global-affected").click();
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    await expect(page.locator(`[data-zone-status="${status}"]`)).toBeVisible();
    await page.getByTestId("trainer-learner-row").click();
    await expect(
      page.getByRole("button", { name: /Replacement · 1.8 km/ }),
    ).toBeVisible();
    expect(requests.some((r) => r.action === "search")).toBe(true);
    expect(
      requests.some((r) =>
        ["assign", "prepareDecision"].includes(r.action as string),
      ),
    ).toBe(false);
  });

test("third committed pair reschedule refreshes Active coverage without approved leave", async ({
  page,
}) => {
  await page.clock.install();
  let signal = {
    reschedule_count: 2,
    trainer_missed_count: 0,
    is_affected: false,
  };
  await mockedMap(page, { active: true, getDetectionSignal: () => signal });
  await page.getByTestId("global-affected").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  signal = { ...signal, reschedule_count: 3, is_affected: true };
  await page.clock.fastForward(20001);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("coverage-detection")).toContainText(
    "3 reschedule(s)",
  );
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
});

test("one trainer-attributed miss opens Active pair reallocation without learner approval", async ({
  page,
}) => {
  await mockedMap(page, {
    active: true,
    getDetectionSignal: () => ({
      reschedule_count: 0,
      trainer_missed_count: 1,
      is_affected: true,
    }),
  });
  await selectLearner(page);
  await expect(page.getByTestId("coverage-detection")).toContainText(
    "1 trainer-caused missed class(es)",
  );
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
});

test("trainer search supports source ID and status without changing polygon filters", async ({
  page,
}) => {
  await mockedMap(page);
  await page.getByLabel("Filter instructors", { exact: true }).fill(source);
  await expect(
    page.locator('button[title="Zoom to Unavailable"]'),
  ).toBeVisible();
  await expect(page.locator('button[title="Zoom to Replacement"]')).toHaveCount(
    0,
  );
  await page.getByLabel("Filter instructors", { exact: true }).fill("inactive");
  await expect(
    page.locator('button[title="Zoom to Unavailable"]'),
  ).toBeVisible();
  await page.getByLabel("Filter instructors", { exact: true }).fill("active");
  await expect(
    page.locator('button[title="Zoom to Replacement"]'),
  ).toBeVisible();
  await expect(page.locator('button[title="Zoom to Unavailable"]')).toHaveCount(
    0,
  );
});

test("counts reuse discovery without rendering the excluded coverage dashboard", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await expect(page.getByTestId("trainer-coverage-dashboard")).toHaveCount(0);
  await expect(page.locator("[data-coverage-metric]")).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: "Load learner coverage counts",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (1)",
  );
  expect(requests.filter((r) => r.action === "affected")).toHaveLength(2);
});

test("discovery lists eligible instructors and lets Support select a slot, but takes no action by itself", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await expect(
    page.getByRole("heading", {
      name: "Eligible Replacement Instructors",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await expect(page.getByTestId("replacement-slots")).toContainText(
    "Select an available slot",
  );
  const rescheduleButton = page.getByRole("button", {
    name: "Reschedule Class",
    exact: true,
  });
  await expect(rescheduleButton).toBeDisabled();
  await page
    .getByRole("button", { name: "Back to eligible instructors", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
  expect(
    requests.some((r) =>
      ["confirm", "override", "alternatives", "assign", "reschedule"].includes(
        String(r.action),
      ),
    ),
  ).toBe(false);
});
test("selecting an instructor or slot never moves a learner out of Pending by itself", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  expect(
    requests.some((r) =>
      ["confirm", "override", "assign", "reschedule"].includes(
        String(r.action),
      ),
    ),
  ).toBe(false);
});

test("more than three eligible instructors are split into a top-3 group and a remaining group, ranked by existing distance-first logic", async ({
  page,
}) => {
  const extraCandidates = Array.from({ length: 2 }, (_, i) => ({
    id: `10000000-0000-4000-8000-00000000000${i + 5}`,
    name: `Far instructor ${i + 1}`,
    distanceKm: 10 + i,
    slots: [newSlot],
    compatibility: "Verified service area · active · valid slots",
  }));
  await mockedMap(page, {
    searchCandidates: [
      {
        id: replacement,
        name: "Replacement",
        distanceKm: 1.8,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
      {
        id: "10000000-0000-4000-8000-000000000003",
        name: "Second nearest",
        distanceKm: 3.2,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
      {
        id: "10000000-0000-4000-8000-000000000004",
        name: "Third nearest",
        distanceKm: 5.5,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
      { ...extraCandidates[0] },
      { ...extraCandidates[1] },
    ],
  });
  await selectLearner(page);
  const top = page.getByTestId("top-instructors");
  const remaining = page.getByTestId("remaining-instructors");
  await expect(top.getByTestId("replacement-instructor")).toHaveCount(3);
  await expect(remaining.getByTestId("replacement-instructor")).toHaveCount(2);
  // Existing distance-first ranking: nearest three surface in the top group.
  await expect(top).toContainText("Replacement");
  await expect(top).toContainText("Second nearest");
  await expect(top).toContainText("Third nearest");
  await expect(remaining).toContainText("Far instructor 1");
  await expect(remaining).toContainText("Far instructor 2");
});
test("every nearby instructor shows their registered location next to the existing distance", async ({
  page,
}) => {
  const candidate = (
    n: number,
    distanceKm: number,
    address?: string | null,
  ) => ({
    id: `10000000-0000-4000-8000-00000000001${n}`,
    name: `Instructor ${n}`,
    distanceKm,
    ...(address === undefined ? {} : { address }),
    slots: [newSlot],
    compatibility: "Verified service area · active · valid slots",
  });
  await mockedMap(page, {
    searchCandidates: [
      candidate(1, 1.2, "12 MG Road, Indiranagar, Bengaluru"),
      candidate(2, 2.4, "  4th Block, Koramangala  "),
      candidate(3, 3.6, null), // no address recorded
      candidate(4, 4.8, "   "), // blank address is not a location
      candidate(5, 6.0), // older backend: field absent entirely
    ],
  });
  await selectLearner(page);
  const rows = page.getByTestId("replacement-instructor");
  await expect(rows).toHaveCount(5);
  // Distance is unchanged and still leads each instructor's heading.
  for (const [n, km] of [
    [1, "1.2"],
    [2, "2.4"],
    [3, "3.6"],
    [4, "4.8"],
    [5, "6.0"],
  ])
    await expect(
      page.getByRole("button", {
        name: new RegExp(`Instructor ${n} · ${km} km`),
      }),
    ).toBeVisible();
  const locations = page.getByTestId("replacement-instructor-location");
  // One location line per instructor: never distance alone, in either group.
  await expect(locations).toHaveCount(5);
  await expect(locations.nth(0)).toHaveText(
    "Location: 12 MG Road, Indiranagar, Bengaluru",
  );
  await expect(locations.nth(1)).toHaveText("Location: 4th Block, Koramangala");
  for (const n of [2, 3, 4])
    await expect(locations.nth(n)).toHaveText("Location: Address not recorded");
  await expect(
    page
      .getByTestId("top-instructors")
      .getByTestId("replacement-instructor-location"),
  ).toHaveCount(3);
  await expect(
    page
      .getByTestId("remaining-instructors")
      .getByTestId("replacement-instructor-location"),
  ).toHaveCount(2);
});
test("the default eligible instructor shows its address and distance together", async ({
  page,
}) => {
  await mockedMap(page);
  await selectLearner(page);
  const row = page.getByTestId("replacement-instructor");
  await expect(row.getByTestId("replacement-instructor-location")).toHaveText(
    "Location: 12 MG Road, Indiranagar, Bengaluru",
  );
  await expect(
    row.getByRole("button", { name: /Replacement · 1.8 km/ }),
  ).toBeVisible();
});
test("two or fewer eligible instructors render without a remaining group", async ({
  page,
}) => {
  await mockedMap(page, {
    searchCandidates: [
      {
        id: replacement,
        name: "Replacement",
        distanceKm: 1.8,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
      {
        id: "10000000-0000-4000-8000-000000000003",
        name: "Second nearest",
        distanceKm: 3.2,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
    ],
  });
  await selectLearner(page);
  await expect(
    page.getByTestId("top-instructors").getByTestId("replacement-instructor"),
  ).toHaveCount(2);
  await expect(page.getByTestId("remaining-instructors")).toHaveCount(0);
});
test("the selected slot is visually highlighted, stays highlighted while entering the reason, and only one slot is selected at a time", async ({
  page,
}) => {
  const slotA = newSlot;
  const slotB = {
    date: newSlot.date,
    start_time: "14:00",
    end_time: "15:00",
    preferred: true,
  };
  await mockedMap(page, { replacementSlots: [slotA, slotB] });
  await selectLearner(page);
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  const buttonA = page.getByRole("button", { name: /^Select .*\b12:00 PM/ });
  const buttonB = page.getByRole("button", {
    name: /^Select .*\b2:00 PM \–/,
  });
  const spanA = page
    .getByTestId("replacement-slot-time")
    .filter({ has: buttonA });
  const spanB = page
    .getByTestId("replacement-slot-time")
    .filter({ has: buttonB });
  // Nothing selected yet.
  await expect(buttonA).toHaveAttribute("aria-pressed", "false");
  await expect(buttonB).toHaveAttribute("aria-pressed", "false");
  await expect(spanA).not.toHaveAttribute("data-selected", "true");
  await buttonA.click();
  // Slot A is now bold/highlighted; the reason field appears and the
  // highlight remains visible while the reason is being entered.
  await expect(buttonA).toHaveAttribute("aria-pressed", "true");
  await expect(buttonA).toHaveClass(/font-bold/);
  await expect(spanA).toHaveAttribute("data-selected", "true");
  await expect(buttonB).toHaveAttribute("aria-pressed", "false");
  await expect(buttonB).not.toHaveClass(/font-bold/);
  const reason = page.getByLabel("Reason", { exact: true });
  await reason.fill("Learner explicitly chose the first returned slot");
  await expect(buttonA).toHaveClass(/font-bold/);
  await expect(buttonA).toHaveAttribute("aria-pressed", "true");
  // Selecting a different slot moves the highlight; only one at a time.
  await buttonB.click();
  await expect(buttonB).toHaveAttribute("aria-pressed", "true");
  await expect(buttonB).toHaveClass(/font-bold/);
  await expect(spanB).toHaveAttribute("data-selected", "true");
  await expect(buttonA).toHaveAttribute("aria-pressed", "false");
  await expect(buttonA).not.toHaveClass(/font-bold/);
  await expect(spanA).not.toHaveAttribute("data-selected", "true");
});
test("Reschedule Class stays disabled until an instructor, a slot and a reason are all provided, then commits through the existing rescheduling API", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  const rescheduleButton = page.getByRole("button", {
    name: "Reschedule Class",
    exact: true,
  });
  await expect(rescheduleButton).toBeDisabled();
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await expect(rescheduleButton).toBeDisabled();
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await expect(rescheduleButton).toBeDisabled();
  const reason = page.getByLabel("Reason", { exact: true });
  await expect(reason).toBeVisible();
  await reason.fill("Original trainer unavailable; learner approved this slot");
  await expect(rescheduleButton).toBeEnabled();
  await rescheduleButton.click();
  await expect
    .poll(() => requests.some((r) => r.action === "reschedule"))
    .toBe(true);
  expect(requests.find((r) => r.action === "reschedule")).toMatchObject({
    replacementId: replacement,
    slot: {
      date: newSlot.date,
      start_time: newSlot.start_time,
      end_time: newSlot.end_time,
    },
    reason: "Original trainer unavailable; learner approved this slot",
    expected: {
      id: 101,
      instructor_id: source,
      date: oldSlot.date,
      start_time: oldSlot.start_time,
      end_time: oldSlot.end_time,
    },
  });
  await expect(
    page.getByText("Class rescheduled successfully", { exact: false }),
  ).toBeVisible();
});
test("after a successful reschedule, the learner refreshes to Reallocated with the committed instructor and slot", async ({
  page,
}) => {
  await mockedMap(page);
  await selectLearner(page);
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await page
    .getByLabel("Reason", { exact: true })
    .fill("Original trainer unavailable; learner approved this slot");
  await page
    .getByRole("button", { name: "Reschedule Class", exact: true })
    .click();
  await expect(
    page.getByText("Class rescheduled successfully", { exact: false }),
  ).toBeVisible();
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("reallocated-trainer-name")).toHaveText(
    "Replacement",
  );
  await expect(page.getByTestId("confirmed-reallocations")).toContainText(
    "12:00 PM",
  );
});
test("a remaining affected class's instructor availability is reloaded fresh after a successful booking, not served stale", async ({
  page,
}) => {
  const requests = await mockedMap(page, { classCount: 2 });
  await selectLearner(page);
  const classSelect = page.getByLabel("Affected class", { exact: true });
  // View the second class's candidates once before any booking happens, so a
  // cached entry for it exists in the query client.
  await classSelect.selectOption("102");
  await page.getByRole("button", { name: /Replacement \· 1.8 km/ }).click();
  await expect(page.getByTestId("replacement-slots")).toBeVisible();
  const searchesFor102Before = requests.filter(
    (r) => r.action === "search" && r.scheduleId === 102,
  ).length;
  expect(searchesFor102Before).toBeGreaterThan(0);
  // Now book the first class into the replacement's slot.
  await page
    .getByRole("button", { name: "Back to eligible instructors", exact: true })
    .click();
  await classSelect.selectOption("101");
  await page.getByRole("button", { name: /Replacement \· 1.8 km/ }).click();
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await page
    .getByLabel("Reason", { exact: true })
    .fill("Original trainer unavailable; learner approved this slot");
  await page
    .getByRole("button", { name: "Reschedule Class", exact: true })
    .click();
  await expect(
    page.getByText("Class rescheduled successfully", { exact: false }),
  ).toBeVisible();
  // Returning to the still-pending learner and viewing the remaining class's
  // candidates again must issue a fresh network search, not reuse any
  // previously cached (now potentially stale) availability for that
  // instructor - the booked slot's instructor must be re-checked live.
  await page.getByTestId("global-pending").click();
  await page.getByTestId("trainer-learner-row").click();
  await classSelect.selectOption("102");
  await page.getByRole("button", { name: /Replacement \· 1.8 km/ }).click();
  await expect
    .poll(
      () =>
        requests.filter((r) => r.action === "search" && r.scheduleId === 102)
          .length,
    )
    .toBeGreaterThan(searchesFor102Before);
});
test("a learner with three affected lessons stays Pending after one reschedule and moves to Reallocated only once all three are done", async ({
  page,
}) => {
  const requests = await mockedMap(page, { classCount: 3 });
  await selectLearner(page);
  const classSelect = page.getByLabel("Affected class", { exact: true });
  // The dropdown's disabled placeholder option adds one to the real count.
  await expect(classSelect.locator("option")).toHaveCount(4);
  const rescheduleOne = async (scheduleId: string) => {
    await classSelect.selectOption(scheduleId);
    await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
    await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
    await page
      .getByLabel("Reason", { exact: true })
      .fill("Original trainer unavailable; learner approved this slot");
    await page
      .getByRole("button", { name: "Reschedule Class", exact: true })
      .click();
    await expect(
      page.getByText("Class rescheduled successfully", { exact: false }),
    ).toBeVisible();
  };
  await rescheduleOne("101");
  // Two of three lessons remain: the learner must stay in Pending, not jump
  // to Reallocated after only the first of three affected lessons is done.
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(
    page
      .getByTestId("trainer-learner-row")
      .getByTestId("coverage-progress-status"),
  ).toHaveText("Reallocation Pending");
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "2 class(es) still need reallocation",
  );
  await expect(classSelect.locator("option")).toHaveCount(3);
  await rescheduleOne("102");
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-pending").click();
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "1 class(es) still need reallocation",
  );
  await rescheduleOne("103");
  // All three affected lessons are now rescheduled: only now does the
  // learner move to Reallocated.
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(
    page
      .getByTestId("trainer-learner-row")
      .getByTestId("coverage-progress-status"),
  ).toHaveText("Reallocated");
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("confirmed-reallocations")).toContainText(
    "Reallocated",
  );
  expect(requests.filter((r) => r.action === "reschedule")).toHaveLength(3);
});
test("a rejected reschedule keeps the learner Pending and surfaces the validation error instead of optimistic completion", async ({
  page,
}) => {
  await mockedMap(page, { conflict: true });
  await selectLearner(page);
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await page
    .getByLabel("Reason", { exact: true })
    .fill("Original trainer unavailable; learner approved this slot");
  await page
    .getByRole("button", { name: "Reschedule Class", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("Availability changed");
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
});

const escalationCase = {
  id: "case-1",
  schedule_id: 101,
  status: "no_replacement",
  escalation_reason: "no_replacement:no_available_slot",
  no_replacement: true,
};
test("an affected learner with no whole-market match appears in No Replacement Found after checking the class", async ({
  page,
}) => {
  const requests = await mockedMap(page, { empty: true });
  await selectLearner(page, "Affected Learners");
  await expect(
    page.getByText("No eligible replacement instructor found.", {
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Back to Affected Learners", exact: true })
    .click();
  await page.getByTestId("global-no_replacement").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("coverage-progress-status")).toHaveText(
    "No Replacement Found",
  );
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await page
    .getByRole("button", { name: "Close No Replacement Found", exact: true })
    .click();
  await page.getByTestId("global-no_replacement").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  expect(
    requests.some((r) =>
      ["assign", "confirm", "override"].includes(String(r.action)),
    ),
  ).toBe(false);
});
test("an incomplete market check is not labelled or queued as No Replacement", async ({
  page,
}) => {
  await mockedMap(page, { empty: true, marketSearchComplete: false });
  await selectLearner(page, "Affected Learners");
  await expect(
    page.getByText("Replacement eligibility could not be fully checked."),
  ).toBeVisible();
  await expect(
    page.getByText("No eligible replacement instructor found.", {
      exact: true,
    }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Back to Affected Learners", exact: true })
    .click();
  await page.getByTestId("global-no_replacement").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
});
test("no replacement offers the escalation resolution section, not the retired excluded-trainer or reschedule-mode forms", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    empty: true,
    queueCases: [escalationCase],
    queueState: "No Replacement",
  });
  await selectLearner(page, "No Replacement Found");
  await expect(
    page.getByText("No eligible replacement instructor found.", {
      exact: true,
    }),
  ).toBeVisible();
  // The new, deliberate resolution flow...
  const section = page.getByTestId("escalation-resolution");
  await expect(section).toBeVisible();
  await expect(
    section.getByRole("button", { name: "Manual Override", exact: true }),
  ).toBeVisible();
  await expect(
    section.getByRole("button", { name: "Reschedule", exact: true }),
  ).toBeVisible();
  // ...is not the retired UI, which stays gone.
  await expect(page.getByTestId("coverage-escalation-actions")).toHaveCount(0);
  await expect(
    page.getByLabel("Excluded trainer", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByLabel("Mandatory override reason", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Reschedule within learner/ }),
  ).toHaveCount(0);
  expect(
    requests.some((r) =>
      ["assign", "confirm", "override", "alternatives"].includes(
        String(r.action),
      ),
    ),
  ).toBe(false);
});
const nearOverride: EscalationCandidate = {
  id: replacement,
  name: "Near Fallback",
  distanceKm: 0.4,
  address: "4 Church Street, Bengaluru",
  slots: [fallbackSlot],
  compatibility: "Outside normal service area (manual override) · active",
  inServiceArea: false,
};
const farOverride: EscalationCandidate = {
  id: "10000000-0000-4000-8000-000000000003",
  name: "Far Fallback",
  distanceKm: 7.3,
  address: null,
  slots: [fallbackSlot],
  compatibility: "Verified service area · active",
  inServiceArea: true,
};
const escalatedMap = (
  page: import("@playwright/test").Page,
  options: Parameters<typeof mockedMap>[1] = {},
) =>
  mockedMap(page, {
    empty: true,
    queueCases: [{ ...escalationCase }],
    queueState: "No Replacement",
    ...options,
  });
const writesOf = (requests: Record<string, unknown>[]) =>
  requests.filter((r) =>
    ["overrideAssign", "escalationReschedule", "reschedule", "assign"].includes(
      String(r.action),
    ),
  );

test("selecting a No Replacement learner lists fallback instructors nearest first at the original time and writes nothing", async ({
  page,
}) => {
  const requests = await escalatedMap(page, {
    overrideCandidates: [nearOverride, farOverride],
  });
  await selectLearner(page, "No Replacement Found");
  const section = page.getByTestId("escalation-resolution");
  await expect(
    section.getByRole("button", { name: "Manual Override", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  const rows = section.getByTestId("escalation-candidate");
  await expect(rows).toHaveCount(2);
  // Server order is preserved: nearest first.
  await expect(rows.nth(0)).toContainText("Near Fallback · 0.4 km");
  await expect(rows.nth(0)).toContainText("Outside normal service area");
  await expect(rows.nth(0)).toContainText("4 Church Street, Bengaluru");
  await expect(rows.nth(1)).toContainText("Far Fallback · 7.3 km");
  await expect(rows.nth(1)).not.toContainText("Outside normal service area");
  await expect(rows.nth(1)).toContainText("Address not recorded");
  // No explanatory copy: the controls and the candidate data are the UI.
  await expect(section).not.toContainText(
    /Same class time|will not change|Service area is not applied/,
  );
  await expect(
    section.getByRole("button", { name: "Confirm Manual Override" }),
  ).toBeDisabled();
  expect(
    requests.filter((r) => r.action === "overrideSearch").at(-1)?.scheduleId,
  ).toBe(101);
  expect(writesOf(requests)).toHaveLength(0);
});

test("manual override needs an instructor and a reason, then reassigns the same class time through the escalation action", async ({
  page,
}) => {
  const requests = await escalatedMap(page, {
    overrideCandidates: [nearOverride, farOverride],
  });
  await selectLearner(page, "No Replacement Found");
  const section = page.getByTestId("escalation-resolution");
  const confirm = section.getByRole("button", {
    name: "Confirm Manual Override",
    exact: true,
  });
  await expect(confirm).toBeDisabled();
  await page.getByRole("button", { name: /Near Fallback \· 0.4 km/ }).click();
  await expect(
    section.getByTestId("escalation-confirmation").getByRole("textbox"),
  ).toBeVisible();
  // One line above the reason/confirm: who, and the class's unchanged date/time.
  await expect(section.getByTestId("escalation-booking")).toHaveText(
    /^Near Fallback · .*02 Jan.* 2030 · 10:00 AM – 11:00 AM IST$/,
  );
  // Instructor chosen, reason still missing.
  await expect(confirm).toBeDisabled();
  const reason = page.getByLabel("Override reason", { exact: true });
  await reason.fill("ab");
  await expect(confirm).toBeDisabled();
  await reason.fill("  Support approved a pickup outside the usual area  ");
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(
    page.getByRole("status").filter({ hasText: "Escalation resolved" }),
  ).toBeVisible();
  const [commit, ...rest] = requests.filter(
    (r) => r.action === "overrideAssign",
  );
  expect(rest).toHaveLength(0);
  expect(commit).toMatchObject({
    scheduleId: 101,
    replacementId: replacement,
    reason: "Support approved a pickup outside the usual area",
    expected: {
      id: 101,
      instructor_id: source,
      date: "2030-01-02",
      start_time: "10:00:00",
      end_time: "11:00:00",
    },
  });
  // Same class: no slot, date or time is sent, and nothing else is written.
  expect(commit).not.toHaveProperty("slot");
  expect(writesOf(requests)).toHaveLength(1);
  // Reallocated only once the refreshed saved records say so.
  await page.getByTestId("global-no_replacement").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
});

test("with no instructor at the original time, Reschedule checks learner availability in the window and commits the chosen slot with a reason", async ({
  page,
}) => {
  const requests = await escalatedMap(page, {
    overrideCandidates: [],
    rescheduleCandidates: [
      {
        id: replacement,
        name: "Window Instructor",
        distanceKm: 2.2,
        address: "1 Park Road",
        slots: [
          {
            date: "2030-01-03",
            start_time: "12:00",
            end_time: "13:00",
            preferred: true,
          },
          {
            date: "2030-01-09",
            start_time: "13:00",
            end_time: "14:00",
            preferred: true,
          },
        ],
        compatibility: "Verified service area · active",
      },
    ],
  });
  await selectLearner(page, "No Replacement Found");
  const section = page.getByTestId("escalation-resolution");
  // The override came back empty, so the Reschedule option is offered.
  await expect(section).toContainText(
    "No instructor is free at the original time.",
  );
  await section
    .getByRole("button", { name: "Reschedule", exact: true })
    .click();
  await expect(section).toContainText("2030-01-02 – 2030-01-09");
  await expect(section).not.toContainText(
    /confirmed availability|will change|Use Reschedule/,
  );
  // No booking line until a slot is chosen.
  await expect(section.getByTestId("escalation-booking")).toHaveCount(0);
  await page
    .getByRole("button", { name: /Window Instructor \· 2.2 km/ })
    .click();
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(2);
  const confirm = section.getByRole("button", {
    name: "Confirm Reschedule",
    exact: true,
  });
  await expect(confirm).toBeDisabled();
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  // One line above the reason/confirm: who, and the NEW date/time being booked.
  await expect(section.getByTestId("escalation-booking")).toHaveText(
    /^Window Instructor · .*03 Jan.* 2030 · 12:00 PM – 1:00 PM IST$/,
  );
  // Slot chosen, reason still missing.
  await expect(confirm).toBeDisabled();
  await page
    .getByLabel("Escalation reschedule reason", { exact: true })
    .fill("Learner agreed to Thursday at noon");
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(
    page.getByRole("status").filter({ hasText: "Escalation resolved" }),
  ).toBeVisible();
  const commits = requests.filter((r) => r.action === "escalationReschedule");
  expect(commits).toHaveLength(1);
  expect(commits[0]).toMatchObject({
    scheduleId: 101,
    replacementId: replacement,
    slot: { date: "2030-01-03", start_time: "12:00", end_time: "13:00" },
    reason: "Learner agreed to Thursday at noon",
  });
  expect(requests.some((r) => r.action === "overrideAssign")).toBe(false);
  expect(writesOf(requests)).toHaveLength(1);
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
});

test("switching between Manual Override and Reschedule discards the previous selection and reason", async ({
  page,
}) => {
  await escalatedMap(page, {
    overrideCandidates: [nearOverride],
    rescheduleCandidates: [{ ...nearOverride, slots: [newSlot] }],
  });
  await selectLearner(page, "No Replacement Found");
  const section = page.getByTestId("escalation-resolution");
  await page.getByRole("button", { name: /Near Fallback \· 0.4 km/ }).click();
  await page
    .getByLabel("Override reason", { exact: true })
    .fill("Valid reason");
  await section
    .getByRole("button", { name: "Reschedule", exact: true })
    .click();
  await expect(page.getByLabel("Override reason", { exact: true })).toHaveCount(
    0,
  );
  await expect(
    section.getByRole("button", { name: "Confirm Reschedule", exact: true }),
  ).toBeDisabled();
  await section
    .getByRole("button", { name: "Manual Override", exact: true })
    .click();
  await expect(page.getByLabel("Override reason", { exact: true })).toHaveCount(
    0,
  );
  await expect(
    section.getByRole("button", {
      name: "Confirm Manual Override",
      exact: true,
    }),
  ).toBeDisabled();
});

test("a rejected resolution shows the server message and leaves the learner in No Replacement", async ({
  page,
}) => {
  const requests = await escalatedMap(page, {
    conflict: true,
    overrideCandidates: [nearOverride],
  });
  await selectLearner(page, "No Replacement Found");
  await page.getByRole("button", { name: /Near Fallback \· 0.4 km/ }).click();
  await page
    .getByLabel("Override reason", { exact: true })
    .fill("Support approved this instructor");
  await page.getByRole("button", { name: "Confirm Manual Override" }).click();
  await expect(page.getByRole("alert")).toContainText("Availability changed");
  expect(requests.filter((r) => r.action === "overrideAssign")).toHaveLength(1);
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-no_replacement").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
});

test("a class that still has eligible replacements never shows the escalation resolution section", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await expect(
    page.getByRole("button", { name: /Replacement \· 1.8 km/ }),
  ).toBeVisible();
  await expect(page.getByTestId("escalation-resolution")).toHaveCount(0);
  expect(
    requests.some((r) =>
      [
        "overrideSearch",
        "escalationRescheduleSearch",
        "overrideAssign",
        "escalationReschedule",
      ].includes(String(r.action)),
    ),
  ).toBe(false);
});

test("learner-availability alternatives display as exact returned intervals and require an explicit slot plus reason before rescheduling", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    replacementSlots: [
      newSlot,
      { ...oldSlot, preferred: true },
      { ...newSlot, date: "2030-01-03" },
    ],
  });
  await selectLearner(page);
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(3);
  // Old legacy controls from the retired reschedule-mode toggle stay absent.
  await expect(page.getByRole("button", { name: /^Choose / })).toHaveCount(0);
  await expect(
    page.getByLabel("Reschedule reason", { exact: true }),
  ).toHaveCount(0);
  const rescheduleButton = page.getByRole("button", {
    name: "Reschedule Class",
    exact: true,
  });
  await expect(rescheduleButton).toBeDisabled();
  expect(
    requests.some((r) =>
      ["assign", "confirm", "override", "alternatives", "reschedule"].includes(
        String(r.action),
      ),
    ),
  ).toBe(false);
  // Each returned interval stays individually selectable and distinct.
  await page.getByRole("button", { name: /^Select .*10:00 AM/ }).click();
  await expect(rescheduleButton).toBeDisabled();
  await page
    .getByLabel("Reason", { exact: true })
    .fill("Learner explicitly selected this returned slot");
  await expect(rescheduleButton).toBeEnabled();
});

test("stuck queue keeps existing escalation cases without deadlines", async ({
  page,
}) => {
  await mockedMap(page, {
    queueState: "Stuck",
    queueCases: [{ ...escalationCase, status: "expired" }],
  });
  await page.getByTestId("global-stuck").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("coverage-case-status")).toContainText(
    "Expired",
  );
  // No internal UUID/case id or repeated learner name; only date, time and
  // the human-readable status.
  await expect(page.getByTestId("coverage-case-status")).toContainText(
    "02 Jan 2030",
  );
  await expect(page.getByTestId("coverage-case-status")).not.toContainText(
    escalationCase.id,
  );
  await expect(page.getByTestId("coverage-case-status")).not.toContainText(
    learner.name,
  );
  await expect(page.getByTestId("coverage-case-status")).not.toContainText(
    /SLA|deadline/i,
  );
});

test("mixed no-replacement and expired classes remain in the existing stuck queue", async ({
  page,
}) => {
  await mockedMap(page, {
    classCount: 2,
    queueState: "No Replacement",
    queueCases: [
      { ...escalationCase, status: "expired" },
      { ...escalationCase, id: "case-2", schedule_id: 102 },
    ],
  });
  await page.getByTestId("global-stuck").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "101",
  );
});

const breachedCase = {
  id: "case-breached-1",
  learner_id: learnerId,
  learner_name: learner.name,
  schedule_id: 101,
  previous_instructor_id: source,
  original_instructor_name: "Unavailable",
  current_instructor_id: source,
  current_instructor_name: "Unavailable",
  date: oldSlot.date,
  start_time: oldSlot.start_time,
  end_time: oldSlot.end_time,
  status: "no_replacement",
  opened_at: "2029-12-30T10:00:00Z",
  sla_deadline: "2029-12-31T10:00:00Z",
  open_seconds: 2 * 86400,
  overdue_seconds: 86400,
  sla_breached: true,
};
const withinSlaCase = {
  ...breachedCase,
  id: "case-within-sla",
  schedule_id: 102,
  open_seconds: 3600,
  overdue_seconds: 0,
  sla_breached: false,
};

test("Breached SLA report shows only cases whose configured SLA has elapsed, most overdue first, without exposing the case id", async ({
  page,
}) => {
  const moreOverdue = {
    ...breachedCase,
    id: "case-breached-2",
    learner_name: "Second Learner",
    schedule_id: 103,
    overdue_seconds: 2 * 86400,
  };
  await mockedMap(page, {
    empty: true,
    getStuckProjection: () => ({
      evaluated_at: "2030-01-01T00:00:00Z",
      policy: { reallocation_sla_hours: 24 },
      learners: [],
      cases: [breachedCase, withinSlaCase, moreOverdue],
    }),
  });
  await page.getByTestId("global-breached").click();
  const panel = page.getByRole("region", { name: "Breached SLA", exact: true });
  await expect(page.getByTestId("global-breached")).toHaveText(
    "Breached SLA (2)",
  );
  const rows = panel.getByTestId("breached-sla-case");
  await expect(rows).toHaveCount(2);
  // Most overdue first.
  await expect(rows.nth(0)).toContainText("Second Learner");
  await expect(rows.nth(1)).toContainText(learner.name);
  await expect(rows.nth(1).getByTestId("breached-sla-overdue")).toContainText(
    "1d 0h",
  );
  await expect(panel).not.toContainText(breachedCase.id);
  await expect(panel).not.toContainText(withinSlaCase.schedule_id.toString());
});

test("Breached SLA learner search filters while typing without changing case totals, overdue order or backend requests", async ({
  page,
}) => {
  await page.clock.install();
  const second = {
    ...breachedCase,
    id: "case-search-second",
    learner_id: "20000000-0000-4000-8000-000000000002",
    learner_name: "Second Learner",
    schedule_id: 103,
    overdue_seconds: 1.5 * 86400,
  };
  const anotherClass = {
    ...breachedCase,
    id: "case-search-another-class",
    schedule_id: 104,
    overdue_seconds: 2 * 86400,
  };
  const requests = await mockedMap(page, {
    empty: true,
    getStuckProjection: () => ({
      evaluated_at: "2030-01-01T00:00:00Z",
      policy: { reallocation_sla_hours: 24 },
      learners: [],
      cases: [breachedCase, second, anotherClass, withinSlaCase],
    }),
  });
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  await page.getByTestId("global-breached").click();
  const panel = page.getByTestId("breached-sla-panel");
  const rows = panel.getByTestId("breached-sla-case");
  const input = panel.getByRole("searchbox", { name: "Search learner name" });
  const clear = panel.getByRole("button", { name: "Clear learner search" });
  const heading = panel.getByRole("heading", { name: "Breached SLA (3)" });
  await expect(rows).toHaveCount(3);
  await expect(heading).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Search", exact: true }),
  ).toHaveCount(0);
  const widths = await input.evaluate((element) => {
    const parent = element.parentElement!;
    const style = getComputedStyle(parent);
    return {
      input: element.getBoundingClientRect().width,
      available:
        parent.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight),
    };
  });
  expect(widths.input).toBeCloseTo(widths.available, 1);
  const before = requests.length;
  await input.fill("  aFFeCTed LEARNER  ");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByTestId("breached-sla-overdue")).toHaveText(
    "2d 0h overdue",
  );
  await expect(rows.nth(1).getByTestId("breached-sla-overdue")).toHaveText(
    "1d 0h overdue",
  );
  await expect(panel.getByRole("status")).toHaveText("Showing 2 of 3 cases");
  await expect(heading).toBeVisible();
  await expect(page.getByTestId("global-breached")).toHaveText(
    "Breached SLA (3)",
  );
  await expect(clear).toBeVisible();
  expect(
    await input.evaluate((element) => element.getBoundingClientRect().width),
  ).toBe(widths.input);
  await input.fill("Unavailable"); // Trainer names are not learner-name matches.
  await expect(rows).toHaveCount(0);
  await expect(panel.getByRole("status")).toHaveText(
    "No learners match your search.",
  );
  await clear.click();
  await expect(input).toHaveValue("");
  await expect(rows).toHaveCount(3);
  await input.fill("  ");
  await expect(rows).toHaveCount(3);
  await expect(panel.getByRole("status")).toHaveCount(0);
  await input.fill("second");
  await expect(rows).toHaveCount(1);
  await expect(rows.getByTestId("breached-sla-learner")).toHaveText(
    "Second Learner",
  );
  await input.press("Enter");
  await expect(rows).toHaveCount(1);
  expect(requests.length).toBe(before);
  await panel.getByRole("button", { name: "Close Breached SLA" }).click();
  await page.getByTestId("global-breached").click();
  await expect(input).toHaveValue("");
  await expect(rows).toHaveCount(3);
  await input.fill("second");
  await page.getByTestId("global-affected").click();
  await page.getByTestId("global-breached").click();
  await expect(input).toHaveValue("");
  await expect(rows).toHaveCount(3);
});

test("Breached SLA learner search follows refreshed cases without retaining resolved matches", async ({
  page,
}) => {
  await page.clock.install();
  let refreshed = false;
  const second = {
    ...breachedCase,
    id: "case-search-refresh",
    learner_name: "Second Learner",
    schedule_id: 103,
  };
  await mockedMap(page, {
    empty: true,
    getStuckProjection: () => ({
      evaluated_at: "2030-01-01T00:00:00Z",
      policy: { reallocation_sla_hours: 24 },
      learners: [],
      cases: refreshed
        ? [second, withinSlaCase]
        : [breachedCase, second, withinSlaCase],
    }),
  });
  await page.getByTestId("global-breached").click();
  const panel = page.getByTestId("breached-sla-panel");
  const input = panel.getByRole("searchbox", { name: "Search learner name" });
  await expect(panel.getByTestId("breached-sla-case")).toHaveCount(2);
  await input.fill("affected");
  await expect(panel.getByTestId("breached-sla-case")).toHaveCount(1);
  refreshed = true;
  await page.clock.runFor(21000);
  await expect(
    panel.getByRole("heading", { name: "Breached SLA (1)" }),
  ).toBeVisible();
  await expect(panel.getByTestId("breached-sla-case")).toHaveCount(0);
  await expect(input).toHaveValue("affected");
  await expect(panel.getByRole("status")).toHaveText(
    "No learners match your search.",
  );
  await panel.getByRole("button", { name: "Clear learner search" }).click();
  await expect(panel.getByTestId("breached-sla-learner")).toHaveText(
    "Second Learner",
  );
});

test("Breached SLA report is empty when every open case is still within SLA", async ({
  page,
}) => {
  await mockedMap(page, {
    empty: true,
    getStuckProjection: () => ({
      evaluated_at: "2030-01-01T00:00:00Z",
      policy: { reallocation_sla_hours: 24 },
      learners: [],
      cases: [withinSlaCase],
    }),
  });
  await page.getByTestId("global-breached").click();
  await expect(page.getByTestId("global-breached")).toHaveText(
    "Breached SLA (0)",
  );
  await expect(
    page.getByText("No open reallocation case is past its SLA."),
  ).toBeVisible();
  const panel = page.getByTestId("breached-sla-panel");
  await panel
    .getByRole("searchbox", { name: "Search learner name" })
    .fill("someone");
  await expect(panel.getByRole("status")).toHaveText(
    "No open reallocation case is past its SLA.",
  );
});

test("Breached SLA report never shows a resolved or reallocated case", async ({
  page,
}) => {
  await mockedMap(page, {
    empty: true,
    getStuckProjection: () => ({
      evaluated_at: "2030-01-01T00:00:00Z",
      policy: { reallocation_sla_hours: 24 },
      learners: [],
      // The canonical SQL projection only ever returns pending/awaiting_
      // acceptance/no_replacement/rejected/expired cases; resolved/reallocated
      // cases are excluded at the source. This asserts the UI trusts that
      // and never re-derives "breached" itself from a wider case list.
      cases: [],
    }),
  });
  await page.getByTestId("global-breached").click();
  await expect(page.getByTestId("global-breached")).toHaveText(
    "Breached SLA (0)",
  );
  await expect(page.getByTestId("breached-sla-case")).toHaveCount(0);
});

test("Breached SLA report and the coverage panel are mutually exclusive", async ({
  page,
}) => {
  await mockedMap(page, {
    empty: true,
    getStuckProjection: () => ({
      evaluated_at: "2030-01-01T00:00:00Z",
      policy: { reallocation_sla_hours: 24 },
      learners: [],
      cases: [breachedCase],
    }),
  });
  await page.getByTestId("global-breached").click();
  await expect(
    page.getByRole("region", { name: "Breached SLA", exact: true }),
  ).toBeVisible();
  await page.getByTestId("global-no_replacement").click();
  await expect(page.getByTestId("breached-sla-panel")).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "No Replacement Found", exact: true }),
  ).toBeVisible();
  await page.getByTestId("global-breached").click();
  await expect(page.getByTestId("breached-sla-panel")).toBeVisible();
  await expect(page.getByTestId("trainer-reallocation-content")).toHaveCount(0);
});

test("Breached SLA report falls back to the existing discovery retry on a failed fetch", async ({
  page,
}) => {
  let shouldFail = true;
  await mockedMap(page, {
    empty: true,
    backendFailure: null,
    getFailingInstructorIds: () => (shouldFail ? [source] : []),
    getStuckProjection: () => ({
      evaluated_at: "2030-01-01T00:00:00Z",
      policy: { reallocation_sla_hours: 24 },
      learners: [],
      cases: [breachedCase],
    }),
  });
  await page.getByTestId("global-breached").click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByTestId("breached-sla-case")).toHaveCount(0);
  await page
    .getByTestId("breached-sla-panel")
    .getByRole("searchbox", { name: "Search learner name" })
    .fill("affected");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(
    page.getByText("No learners match your search.", { exact: true }),
  ).toHaveCount(0);
  shouldFail = false;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByTestId("breached-sla-case")).toHaveCount(1);
});

test("missing separate choices shows candidates at the exact DB-saved class timing", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    availabilitySource: "scheduled_class",
    replacementSlots: [
      {
        date: oldSlot.date,
        start_time: oldSlot.start_time,
        end_time: oldSlot.end_time,
        preferred: false,
      },
    ],
  });
  await selectLearner(page);
  await page.getByRole("button", { name: /Replacement · 1.8 km/ }).click();
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(1);
  await expect(page.getByTestId("replacement-slot-time")).toContainText(
    "10:00 AM",
  );
  await expect(page.getByTestId("replacement-slot-time")).toContainText(
    "11:00 AM",
  );
  await expect(page.getByText(/selected availability missing/)).toHaveCount(0);
  expect(
    requests.some((r) =>
      ["assign", "prepareDecision", "respondDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

for (const hold of [
  { status: "completed" },
  { status: "paused", pause_reason: "payment" },
  { payment_locked: true },
])
  test(`completed/held classes cannot populate any active affected queue: ${JSON.stringify(hold)}`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, { getScheduleState: () => hold });
    await expect(page.getByTestId("global-affected")).toHaveText(
      "Affected Learners (0)",
    );
    await expect(page.getByTestId("global-pending")).toHaveText(
      "Reallocation Pending (0)",
    );
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (0)",
    );
    await page.getByTestId("global-affected").click();
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
    expect(requests.filter((r) => r.action === "search")).toHaveLength(0);
  });

test("historical audit labels alone cannot fabricate a completed reallocation", async ({
  page,
}) => {
  await mockedMap(page, {
    getScheduleState: () => ({ status: "completed" }),
    withHistory: true,
  });
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (0)",
  );
  await expect(page.getByTestId("global-reallocated")).toHaveText(
    "Reallocated (0)",
  );
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "History", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId("reallocation-history-entry")).toHaveCount(0);
  await expect(
    page.getByText(/No learners have a completed reassignment/),
  ).toBeVisible();
});

test("a new payment pause removes a selected learner, counts and old-trainer overlay on refresh", async ({
  page,
}) => {
  await page.clock.install();
  let paused = false;
  await mockedMap(page, {
    getScheduleState: () =>
      paused ? { status: "paused", pause_reason: "payment" } : {},
  });
  await selectLearner(page);
  await expect(page.getByTestId("reallocation-learner-detail")).toBeVisible();
  paused = true;
  await page.clock.fastForward(20001);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (0)",
  );
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
});

test("zero eligible replacements stay only in No Replacement Found, including counts and class selectors", async ({
  page,
}) => {
  const requests = await mockedMap(page, { empty: true });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-no_replacement").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "101",
  );
  expect(requests.filter((r) => r.action === "search")).toHaveLength(1);
  expect(
    requests.some((r) =>
      ["assign", "reschedule", "overrideAssign"].includes(String(r.action)),
    ),
  ).toBe(false);
});

test("mixed affected classes appear only in the queue matching each class search result", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    classCount: 2,
    getSearchEmpty: (id) => id === 102,
  });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (1)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  for (const [view, id] of [
    ["pending", "101"],
    ["no_replacement", "102"],
  ] as const) {
    await page.getByTestId(`global-${view}`).click();
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    await expect(page.getByTestId("trainer-learner-row")).toContainText(
      "1 affected class",
    );
    await page.getByTestId("trainer-learner-row").click();
    const selector = page.getByLabel("Affected class", { exact: true });
    await expect(selector).toHaveValue(id);
    await expect(selector.locator("option:not([disabled])")).toHaveCount(1);
    await expect(page.getByText(/The class selector only shows/)).toHaveCount(
      0,
    );
    const breakdown = page.getByTestId("coverage-class-breakdown");
    await expect(breakdown).toContainText(
      "Total affected classes with this trainer: 2",
    );
    await expect(breakdown).toContainText("Showing 1 of 2");
    await expect(breakdown.locator('[data-schedule-id="101"]')).toContainText(
      "Reallocation Pending",
    );
    await expect(breakdown.locator('[data-schedule-id="102"]')).toContainText(
      "No Replacement Found",
    );
  }
  await page.getByTestId("global-affected").click();
  await page.getByTestId("trainer-learner-row").click();
  await expect(
    page
      .getByLabel("Affected class", { exact: true })
      .locator("option:not([disabled])"),
  ).toHaveCount(2);
  expect(
    requests.filter((r) => r.action === "search" && r.scheduleId === 101),
  ).toHaveLength(1);
  expect(
    requests.filter((r) => r.action === "search" && r.scheduleId === 102),
  ).toHaveLength(1);
});

test("fresh replacement results move counts and lists between Pending and No Replacement without stale-case overlap", async ({
  page,
}) => {
  await page.clock.install();
  let noMatches = true;
  await mockedMap(page, {
    getSearchEmpty: () => noMatches,
    queueCases: [escalationCase],
  });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  noMatches = false;
  await page.clock.fastForward(30001);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (1)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (0)",
  );
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  noMatches = true;
  await page.clock.fastForward(30001);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
});

test("a class that loses its replacement leaves Pending without leaking into another class selector", async ({
  page,
}) => {
  await page.clock.install();
  let firstHasNoMatch = false;
  await mockedMap(page, {
    classCount: 3,
    getSearchEmpty: (id) => id === 102 || (id === 101 && firstHasNoMatch),
  });
  await selectLearner(page);
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "101",
  );
  firstHasNoMatch = true;
  await page.clock.fastForward(30001);
  const selector = page.getByLabel("Affected class", { exact: true });
  await expect(selector).toHaveValue("103");
  await expect(selector.locator("option:not([disabled])")).toHaveCount(1);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (1)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
});

test("a four-class learner keeps the failed fourth appointment visible and Retry restores all four options", async ({
  page,
}) => {
  let failures = [104];
  await mockedMap(page, {
    classCount: 4,
    remainingClasses: 4,
    getFailingScheduleIds: () => failures,
    getScheduleState: (id) => ({ date: `2030-01-0${id - 99}` }),
  });
  await selectLearner(page);
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "Classes remaining: 4 lesson hours",
  );
  const breakdown = page.getByTestId("coverage-class-breakdown");
  await expect(breakdown).toContainText(
    "Total affected classes with this trainer: 4",
  );
  await expect(breakdown).toContainText(
    "Showing 3 of 4 in Reallocation Pending",
  );
  await expect(breakdown.locator('[data-schedule-id="104"]')).toContainText(
    "2030-01-05 · 10:00–11:00 IST",
  );
  await expect(breakdown.locator('[data-schedule-id="104"]')).toContainText(
    "Not verified",
  );
  const selector = page.getByLabel("Affected class", { exact: true });
  await expect(selector.locator("option:not([disabled])")).toHaveCount(3);
  const warning = page.getByTestId("coverage-incomplete");
  await expect(warning).toContainText("Results incomplete");
  await warning.locator("summary").click();
  await expect(warning.getByTestId("coverage-unverified-class")).toHaveCount(1);
  await expect(warning.getByTestId("coverage-unverified-class")).toContainText(
    "2030-01-05",
  );
  failures = [];
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(selector.locator("option:not([disabled])")).toHaveCount(4);
  await expect(breakdown).toContainText(
    "Showing 4 of 4 in Reallocation Pending",
  );
  await expect(page.getByTestId("coverage-incomplete")).toHaveCount(0);
});

test("a learner with every search failing is still listed in the unverified appointments, not a false empty queue", async ({
  page,
}) => {
  await mockedMap(page, {
    classCount: 2,
    getFailingScheduleIds: () => [101, 102],
  });
  await page.getByTestId("global-pending").click();
  const warning = page.getByTestId("coverage-incomplete");
  await expect(warning).toContainText("2 affected class(es) not verified");
  await warning.locator("summary").click();
  await expect(warning.getByTestId("coverage-unverified-class")).toHaveCount(2);
  await expect(
    warning.getByTestId("coverage-unverified-class").first(),
  ).toContainText("Affected Learner");
  await expect(
    page.getByText("No learners are awaiting reallocation", { exact: false }),
  ).toHaveCount(0);
});

test("a failed refresh marks cached eligibility unverified and hides the old candidate slots until Retry succeeds", async ({
  page,
}) => {
  await page.clock.install();
  let failures: number[] = [];
  await mockedMap(page, {
    classCount: 2,
    getFailingScheduleIds: () => failures,
  });
  await selectLearner(page, "Affected Learners");
  await expect(page.getByTestId("replacement-instructor")).toHaveCount(1);
  failures = [101];
  await page.clock.fastForward(30001);
  await expect(
    page
      .getByTestId("coverage-class-breakdown")
      .locator('[data-schedule-id="101"]'),
  ).toContainText("Not verified");
  await expect(page.getByTestId("replacement-instructor")).toHaveCount(0);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (—)",
  );
  failures = [];
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByTestId("replacement-instructor")).toHaveCount(1);
  await expect(page.getByTestId("coverage-incomplete")).toHaveCount(0);
});

test("a failed refresh exposes a saved no-replacement class as unverified rather than a fresh zero-match result", async ({
  page,
}) => {
  await page.clock.install();
  let failures: number[] = [];
  await mockedMap(page, {
    classCount: 2,
    getSearchEmpty: (id) => id === 101,
    getFailingScheduleIds: () => failures,
  });
  await selectLearner(page, "Affected Learners");
  const first = page
    .getByTestId("coverage-class-breakdown")
    .locator('[data-schedule-id="101"]');
  await expect(first).toContainText("No Replacement Found");
  failures = [101];
  await page.clock.fastForward(30001);
  await expect(first).toContainText("Not verified");
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (—)",
  );
  failures = [];
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(first).toContainText("No Replacement Found");
  await expect(page.getByTestId("coverage-incomplete")).toHaveCount(0);
});

test("failed replacement searches do not fabricate Pending counts and Retry reuses the class query", async ({
  page,
}) => {
  let failures = [101];
  const requests = await mockedMap(page, {
    empty: true,
    getFailingScheduleIds: () => failures,
  });
  await page.getByTestId("global-affected").click();
  await expect(page.getByRole("alert")).toContainText(
    "Replacement search failed locally",
  );
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (—)",
  );
  const before = requests.filter((r) => r.action === "affected").length;
  failures = [];
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  expect(requests.filter((r) => r.action === "affected")).toHaveLength(before);
  expect(requests.filter((r) => r.action === "search")).toHaveLength(2);
});

test("incomplete replacement searches enter neither Pending nor No Replacement", async ({
  page,
}) => {
  await mockedMap(page, { empty: true, marketSearchComplete: false });
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (1)",
  );
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (—)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (—)",
  );
  await selectLearner(page, "Affected Learners");
  await expect(
    page.getByText("Replacement eligibility could not be fully checked."),
  ).toBeVisible();
});

const searchableLearnerSections = [
  ["affected", "Affected Learners"],
  ["pending", "Reallocation Pending"],
  ["reallocated", "Reallocated"],
  ["stuck", "Stuck Learners"],
  ["no_replacement", "No Replacement Found"],
] as const;

for (const [view, label] of searchableLearnerSections)
  test(`${label} learner search fills the row without a Search button and filters while typing`, async ({
    page,
  }) => {
    await page.clock.install();
    const requests = await mockedMap(page, {
      learnerCount: 3,
      queueState: view === "stuck" ? "Stuck" : "Reallocation Required",
      empty: view === "no_replacement",
      getCoverageStage: () =>
        view === "reallocated" ? "reallocated" : "pending",
    });
    await page.getByTestId(`global-${view}`).click();
    const panel = page.getByRole("region", { name: label, exact: true });
    const heading = panel.getByRole("heading", {
      name: `${label} (3)`,
      exact: true,
    });
    const rows = panel.getByTestId("trainer-learner-row");
    const input = panel.getByRole("searchbox", { name: "Search learner name" });
    const search = panel.getByRole("button", { name: "Search", exact: true });
    const clear = panel.getByRole("button", {
      name: "Clear learner search",
      exact: true,
    });
    await expect(heading).toBeVisible();
    await expect(search).toHaveCount(0);
    await expect(rows).toHaveCount(3);
    const widths = await input.evaluate((element) => {
      const parent = element.parentElement!;
      const style = getComputedStyle(parent);
      return {
        input: element.getBoundingClientRect().width,
        available:
          parent.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight),
      };
    });
    expect(widths.input).toBeCloseTo(widths.available, 1);
    const before = requests.length;
    await input.fill("  aFFeCteD LEARNER 2  ");
    await expect(rows).toHaveCount(1);
    // Clearing is inset in the field, never a second column that shrinks it.
    await expect(clear).toBeVisible();
    expect(
      await input.evaluate((element) => element.getBoundingClientRect().width),
    ).toBe(widths.input);
    const inputBounds = (await input.boundingBox())!;
    const clearBounds = (await clear.boundingBox())!;
    expect(clearBounds.x + clearBounds.width).toBeLessThanOrEqual(
      inputBounds.x + inputBounds.width + 1,
    );
    await expect(rows.getByTestId("trainer-learner-name")).toHaveText(
      "Affected Learner 2",
    );
    await expect(panel.getByRole("status")).toHaveText(
      "Showing 1 of 3 learners",
    );
    await expect(heading).toBeVisible();
    await expect(page.getByTestId(`global-${view}`)).toHaveText(`${label} (3)`);

    await input.fill("Nobody with this name");
    await expect(rows).toHaveCount(0);
    await expect(panel.getByRole("status")).toHaveText(
      "No learners match your search.",
    );
    await expect(heading).toBeVisible();
    await clear.click();
    await expect(input).toHaveValue("");
    await expect(rows).toHaveCount(3);
    await expect(
      panel.getByText("No learners match your search.", { exact: true }),
    ).toHaveCount(0);

    await input.fill("learner ");
    await input.pressSequentially("2");
    await expect(rows).toHaveCount(1);
    await expect(rows.getByTestId("trainer-learner-name")).toHaveText(
      "Affected Learner 2",
    );
    await input.press("Backspace");
    await expect(rows).toHaveCount(3);
    await input.pressSequentially("3");
    await expect(rows.getByTestId("trainer-learner-name")).toHaveText(
      "Affected Learner 3",
    );
    await input.fill("");
    await expect(rows).toHaveCount(3);
    await input.fill("  ");
    await expect(rows).toHaveCount(3);
    await expect(panel.getByRole("status")).toHaveCount(0);
    await input.fill("learner 2");
    await expect(rows).toHaveCount(1); // Enter is not needed to apply the filter.
    await input.press("Enter");
    await expect(rows).toHaveCount(1);
    expect(requests.length).toBe(before); // Keystrokes never call another API.
    await rows.click();
    await expect(
      panel
        .getByTestId("reallocation-learner-detail")
        .getByTestId("trainer-learner-name"),
    ).toHaveText("Affected Learner 2");
    await expect(input).toHaveCount(0);
    await panel
      .getByRole("button", { name: `Back to ${label}`, exact: true })
      .click();
    await expect(input).toHaveValue("learner 2");
    await expect(rows).toHaveCount(1);
    await clear.click();
    await expect(rows).toHaveCount(3);
    expect(
      requests.some(
        (r) =>
          !["affected", "search", "overrideSearch"].includes(String(r.action)),
      ),
    ).toBe(false);
  });

test("learner search resets between all five sections and instructor scopes", async ({
  page,
}) => {
  await mockedMap(page, { learnerCount: 3 });
  for (const [view, label] of searchableLearnerSections) {
    await page.getByTestId(`global-${view}`).click();
    const panel = page.getByRole("region", { name: label, exact: true });
    const input = panel.getByRole("searchbox", { name: "Search learner name" });
    await expect(input).toHaveValue("");
    await input.fill("no such learner");
  }
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page.getByTestId("info-card-affected-learners").click();
  const scoped = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(
    scoped.getByRole("searchbox", { name: "Search learner name" }),
  ).toHaveValue("");
  await expect(scoped.getByTestId("trainer-learner-row")).toHaveCount(3);
});

test("learner search in empty sections preserves genuine empty states instead of reporting hidden learners", async ({
  page,
}) => {
  await mockedMap(page, { active: true });
  const emptyMessages = {
    affected: "No learners have affected upcoming classes",
    pending: "No learners are awaiting reallocation",
    reallocated:
      "No learners have a completed reassignment with a scheduled class",
    stuck: "No stuck learners",
    no_replacement: "No learners are awaiting a replacement escalation",
  };
  for (const [view, label] of searchableLearnerSections) {
    await page.getByTestId(`global-${view}`).click();
    const panel = page.getByRole("region", { name: label, exact: true });
    await expect(
      panel.getByRole("heading", { name: `${label} (0)`, exact: true }),
    ).toBeVisible();
    await panel
      .getByRole("searchbox", { name: "Search learner name" })
      .fill("someone");
    await expect(
      panel.getByText(emptyMessages[view], { exact: false }),
    ).toBeVisible();
    await expect(
      panel.getByText("No learners match your search.", { exact: true }),
    ).toHaveCount(0);
  }
});

test("learner search counts people once while preserving separate instructor rows", async ({
  page,
}) => {
  await mockedMap(page, {
    learnerCount: 2,
    extraContexts: [extraContext(1, "on_break", "SAME_INSTRUCTOR", true)],
  });
  await page.getByTestId("global-affected").click();
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(
    panel.getByRole("heading", { name: "Affected Learners (2)", exact: true }),
  ).toBeVisible();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(3);
  await panel
    .getByRole("searchbox", { name: "Search learner name" })
    .fill("affected learner");
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(panel.getByRole("status")).toHaveText("Showing 2 of 2 learners");
});

test("learner search follows refreshed queue membership without retaining a removed learner", async ({
  page,
}) => {
  await page.clock.install();
  let refreshed = false;
  await mockedMap(page, {
    learnerCount: 3,
    getCurrentScheduleIds: () => (refreshed ? [101, 121] : null),
  });
  await page.getByTestId("global-pending").click();
  const panel = page.getByRole("region", {
    name: "Reallocation Pending",
    exact: true,
  });
  const input = panel.getByRole("searchbox", { name: "Search learner name" });
  await expect(
    panel.getByRole("heading", {
      name: "Reallocation Pending (3)",
      exact: true,
    }),
  ).toBeVisible();
  await input.fill("learner 2");
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(1);
  refreshed = true;
  await page.clock.runFor(21000);
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(panel.getByRole("status")).toHaveText(
    "No learners match your search.",
  );
  await expect(
    panel.getByRole("heading", {
      name: "Reallocation Pending (2)",
      exact: true,
    }),
  ).toBeVisible();
  await expect(input).toHaveValue("learner 2");
  await panel
    .getByRole("button", { name: "Clear learner search", exact: true })
    .click();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(2);
});

test("all learner sections show counts from their existing filters, not class or case totals", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    learnerCount: 2,
    classCount: 3,
    getSearchEmpty: (id) => id === 101,
    queueState: "Stuck",
    queueCases: [
      {
        id: "stuck-no-replacement",
        schedule_id: 101,
        status: "expired",
        escalation_reason: "no_replacement:no_available_slot",
        no_replacement: true,
      },
    ],
  });
  const sections = [
    ["affected", "Affected Learners", 2],
    ["pending", "Reallocation Pending", 2],
    ["reallocated", "Reallocated", 0],
    ["stuck", "Stuck Learners", 2],
    ["no_replacement", "No Replacement Found", 1],
  ] as const;
  for (const [view, label, count] of sections) {
    const button = page.getByTestId(`global-${view}`);
    await expect(button).toHaveText(`${label} (${count})`);
    await button.click();
    await expect(
      page.getByRole("heading", { name: `${label} (${count})`, exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(count);
  }
  expect(requests.filter((r) => r.action === "affected")).toHaveLength(2);
  expect(requests.filter((r) => r.action === "search")).toHaveLength(6);
  expect(
    requests.some((r) => !["affected", "search"].includes(String(r.action))),
  ).toBe(false);
});

test("merged map preserves coverage and distance tools without overlapping their active panels", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await page.getByTestId("info-card-measure").click();
  await expect(page.getByTestId("measure-card")).toBeVisible();
  await expect(page.getByTestId("measure-from")).toContainText("Unavailable");
  await expect(page.getByTestId("trainer-reallocation-content")).toHaveCount(0);
  await page.getByTestId("measure-coords-input").fill("12.04, 77.03");
  await page.getByTestId("measure-coords-set").click();
  await expect(page.getByTestId("measure-straight")).toContainText("km");
  await page.getByTestId("global-breached").click();
  await expect(page.getByTestId("measure-card")).toHaveCount(0);
  await expect(page.getByTestId("breached-sla-panel")).toBeVisible();
  expect(
    requests.some((r) =>
      ["assign", "overrideAssign", "reschedule"].includes(String(r.action)),
    ),
  ).toBe(false);
});

test("merged map keeps the service-area editor separate and protects it from coverage navigation", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    serviceAreaRows: [
      {
        id: "service-test",
        kind: "serviceable",
        name: "Test white area",
        coordinates: ring,
      },
    ],
  });
  await page.getByTestId("global-pending").click();
  await page.getByTestId("service-area-edit-open").click();
  await expect(page.getByTestId("service-area-list")).toBeVisible();
  await expect(page.getByTestId("service-area-row-service-test")).toContainText(
    "Test white area",
  );
  await expect(page.getByTestId("global-pending")).toBeDisabled();
  await expect(page.getByTestId("global-breached")).toBeDisabled();
  await page.getByTestId("service-area-close").click();
  await expect(page.getByTestId("global-pending")).toBeEnabled();
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  expect(
    requests.every((r) => ["affected", "search"].includes(String(r.action))),
  ).toBe(true);
});

test("merged map preserves separate Places behavior for header pin and sidebar filter", async ({
  page,
}) => {
  await mockedMap(page);
  const header = page.getByRole("textbox", {
    name: "Search an address",
    exact: true,
  });
  await expect(header).toHaveAttribute("data-test-places-attached", "true");
  await header.dispatchEvent("test-place-picked");
  await expect(page.getByTestId("pin-matches")).toContainText("Test address");
  await expect(page.getByTestId("location-filter-toggle")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await page.getByTestId("location-filter-toggle").click();
  const filter = page.getByRole("textbox", {
    name: "Search a location",
    exact: true,
  });
  await expect(filter).toHaveAttribute("data-test-places-attached", "true");
  await filter.dispatchEvent("test-place-picked");
  await expect(
    page.getByRole("button", { name: "Clear location filter" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear location filter" }).click();
  await expect(page.getByTestId("location-filter-toggle")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

test("map exposes the existing coverage and escalation queues, the Breached SLA report, and never the old Reallocation action", async ({
  page,
}) => {
  await mockedMap(page);
  const actions = page.getByTestId("global-learner-actions");
  await expect(actions.getByRole("button")).toHaveText([
    "Breached SLA (0)",
    "Escalation Queue",
    "Affected Learners (1)",
    "Reallocation Pending (1)",
    "Reallocated (0)",
    "Stuck Learners (0)",
    "No Replacement Found (0)",
  ]);
  await expect(
    page.getByRole("button", { name: "Reallocation", exact: true }),
  ).toHaveCount(0);
  await page.getByTestId("global-reallocated").click();
  await expect(
    page.getByRole("region", { name: "Reallocated", exact: true }),
  ).toContainText(
    "No learners have a completed reassignment with a scheduled class",
  );
});

test("Pending moves to Reallocated only after a committed assignment and scheduled class is fetched", async ({
  page,
}) => {
  await page.clock.install();
  let stage: "pending" | "reallocated" = "pending";
  const requests = await mockedMap(page, { getCoverageStage: () => stage });
  await selectLearner(page);
  const candidate = page.getByRole("button", { name: /Replacement · 1.8 km/ });
  await candidate.click();
  await expect(page.getByTestId("replacement-slots")).toBeVisible();
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  const searches = requests.filter((r) => r.action === "search").length;
  stage = "reallocated";
  await page.clock.fastForward(20001);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("global-reallocated")).toHaveText(
    "Reallocated (1)",
  );
  await expect(
    page.getByRole("region", { name: "Reallocation Pending", exact: true }),
  ).toContainText("No learners are awaiting reallocation");
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("coverage-progress-status")).toHaveText(
    "Reallocated",
  );
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("confirmed-reallocations")).toContainText(
    "Replacement",
  );
  await expect(page.getByLabel("Scheduled class", { exact: true })).toHaveValue(
    "101",
  );
  await expect(page.getByTestId("confirmed-reallocations")).toContainText(
    "12:00 PM",
  );
  await expect(
    page.getByRole("heading", {
      name: "Eligible replacement instructors",
      exact: true,
    }),
  ).toHaveCount(0);
  expect(requests.filter((r) => r.action === "search").length).toBe(searches);
  expect(
    requests.some((r) =>
      ["assign", "prepareDecision", "respondDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("partial reassignment stays Pending and searches only the remaining affected class", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    classCount: 2,
    getCoverageStage: () => "partial",
  });
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await page.getByTestId("global-pending").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("confirmed-reallocations")).toContainText(
    "1 class(es) still need reallocation",
  );
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "102",
  );
  await expect
    .poll(() =>
      requests.some((r) => r.action === "search" && r.scheduleId === 102),
    )
    .toBe(true);
  expect(
    requests.some((r) => r.action === "search" && r.scheduleId === 101),
  ).toBe(false);
});

test("Affected overview retains completed learners and scoped details without offering another assignment", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    active: true,
    getCoverageStage: () => "reallocated",
  });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page.getByTestId("info-card-affected-learners").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("coverage-progress-status")).toHaveText(
    "Reallocated",
  );
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("reallocated-trainer-name")).toHaveText(
    "Replacement",
  );
  await expect(page.getByTestId("trainer-current-name")).toHaveText(
    "Unavailable",
  );
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveCount(
    0,
  );
  expect(requests.some((r) => r.action === "search")).toBe(false);
});

for (const view of [
  "affected",
  "pending",
  "reallocated",
  "stuck",
  "no_replacement",
])
  test(`${view} never displays the history or its button`, async ({ page }) => {
    await mockedMap(page, {
      withHistory: true,
      queueState: "Stuck",
      empty: view === "no_replacement",
      getCoverageStage: () =>
        view === "reallocated" ? "reallocated" : "pending",
      queueCases: [{ ...escalationCase, status: "expired" }],
    });
    await page.getByTestId(`global-${view}`).click();
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "History", exact: true }),
    ).toHaveCount(0);
    await expect(page.getByTestId("reallocation-history")).toHaveCount(0);
    await expect(
      page.getByText("Existing history", { exact: true }),
    ).toHaveCount(0);
    await page.getByTestId("trainer-learner-row").click();
    await expect(page.getByTestId("reallocation-history")).toHaveCount(0);
  });
test("Reallocated opens the completed learner list directly with saved new instructor and class details, never audit logs", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    learnerCount: 2,
    withHistory: true,
    historyOverrides: {
      status: "no_replacement",
      new_instructor_name: "Unknown",
      reason: "no_replacement:technical_failure_trace",
    },
    getCoverageStage: () => "reallocated",
  });
  await page.getByTestId("global-reallocated").click();
  const panel = page.getByRole("region", { name: "Reallocated", exact: true });
  await expect(
    panel.getByRole("heading", { name: "Reallocated (2)", exact: true }),
  ).toBeVisible();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(2);
  await expect(
    panel.getByRole("button", { name: "History", exact: true }),
  ).toHaveCount(0);
  await expect(panel.getByTestId("reallocation-history")).toHaveCount(0);
  await expect(panel).not.toContainText("technical_failure_trace");
  await panel
    .getByRole("searchbox", { name: "Search learner name" })
    .fill("learner 2");
  const row = panel.getByTestId("trainer-learner-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("New trainer: Replacement");
  await row.click();
  await expect(panel.getByTestId("reallocated-trainer-name")).toHaveText(
    "Replacement",
  );
  await expect(
    panel.getByLabel("Scheduled class", { exact: true }),
  ).toHaveValue("111");
  await expect(panel.getByTestId("confirmed-reallocations")).toContainText(
    "12:00 PM",
  );
  await expect(
    panel.getByRole("button", { name: "Reschedule Class", exact: true }),
  ).toHaveCount(0);
  await panel
    .getByRole("button", { name: "Back to Reallocated", exact: true })
    .click();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(
    panel.getByRole("searchbox", { name: "Search learner name" }),
  ).toHaveValue("learner 2");
  expect(
    requests.some(
      (r) => !["affected", "affectedBatch"].includes(String(r.action)),
    ),
  ).toBe(false);
});

test("failed no-replacement history never becomes a completed learner in Reallocated", async ({
  page,
}) => {
  await mockedMap(page, {
    empty: true,
    classCount: 3,
    withHistory: true,
    historyOverrides: {
      status: "no_replacement",
      new_instructor_name: "Unknown",
      reason: 'no_replacement:{"trainer_unavailable":92}',
    },
  });
  await page.getByTestId("global-reallocated").click();
  const panel = page.getByRole("region", { name: "Reallocated", exact: true });
  await expect(
    panel.getByRole("heading", { name: "Reallocated (0)", exact: true }),
  ).toBeVisible();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(
    panel.getByText(/No learners have a completed reassignment/),
  ).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "History", exact: true }),
  ).toHaveCount(0);
  await expect(panel).not.toContainText("Unknown");
  await expect(panel).not.toContainText("trainer_unavailable");
  await page.getByTestId("global-no_replacement").click();
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "3 affected classes",
  );
});

test("Reallocated has retryable read errors instead of treating failed reads as completion", async ({
  page,
}) => {
  await mockedMap(page, {
    backendFailure: {
      status: 503,
      body: { error: "Progress read unavailable" },
    },
  });
  await page.getByTestId("global-reallocated").click();
  const panel = page.getByRole("region", { name: "Reallocated", exact: true });
  await expect(panel.getByRole("alert")).toContainText(
    "Progress read unavailable",
  );
  await expect(
    panel.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(0);
});

test("coverage permission foundation: direct map URL denies coverage but preserves ordinary polygon access", async ({
  page,
}) => {
  const requests = await mockedMap(page, { coveragePermissions: [] });
  await expect(page).toHaveURL(/\/admin\/instructor-zone-map$/);
  await expect(page.getByText("Access Denied", { exact: true })).toBeVisible();
  await expect(page.getByTestId("global-learner-actions")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Notification History", exact: true }),
  ).toHaveCount(0);
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await expect(page.getByTestId("info-card-affected-learners")).toHaveCount(0);
  await expect(
    page.getByLabel("Edit Unavailable service area", { exact: true }),
  ).toBeVisible();
  expect(requests).toHaveLength(0);
});

test("coverage permission foundation: view-only admin can read queues but cannot mount reassignment actions", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    coveragePermissions: ["trainer_coverage_view"],
  });
  await selectLearner(page);
  const panel = page.getByRole("region", {
    name: "Reallocation Pending",
    exact: true,
  });
  await expect(
    panel.getByText("Eligible Replacement Instructors", { exact: true }),
  ).toBeVisible();
  await expect(panel.getByText("Access Denied", { exact: true })).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Reschedule Class", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId("global-no_replacement")).toHaveCount(0);
  expect(writesOf(requests)).toHaveLength(0);
});

test("coverage permission foundation: reassign capability admits the existing reschedule screen", async ({
  page,
}) => {
  await mockedMap(page, {
    coveragePermissions: ["trainer_coverage_view", "trainer_coverage_reassign"],
  });
  await selectLearner(page);
  const panel = page.getByRole("region", {
    name: "Reallocation Pending",
    exact: true,
  });
  await expect(
    panel.getByRole("button", { name: "Reschedule Class", exact: true }),
  ).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Reschedule Class", exact: true }),
  ).toBeDisabled();
});

test("coverage permission foundation: escalation capability admits existing resolution independently of normal reassignment", async ({
  page,
}) => {
  const requests = await escalatedMap(page, {
    coveragePermissions: [
      "trainer_coverage_view",
      "trainer_coverage_escalations",
    ],
    overrideCandidates: [nearOverride],
  });
  await selectLearner(page, "No Replacement Found");
  const resolution = page.getByTestId("escalation-resolution");
  await expect(resolution).toBeVisible();
  await expect(
    resolution.getByRole("button", { name: "Confirm Manual Override" }),
  ).toBeDisabled();
  expect(requests.some((r) => r.action === "overrideSearch")).toBe(true);
  expect(writesOf(requests)).toHaveLength(0);
});

test("coverage permission foundation: super admin bypasses all four keys", async ({
  page,
}) => {
  await mockedMap(page, { coveragePermissions: [], superAdmin: true });
  await expect(page.getByTestId("global-no_replacement")).toBeVisible();
  await selectLearner(page);
  await expect(
    page.getByRole("button", { name: "Reschedule Class", exact: true }),
  ).toBeVisible();
});

for (const path of [
  "/admin/trainer-coverage",
  "/admin/trainer-coverage/reassign",
  "/admin/trainer-coverage/escalations",
  "/admin/trainer-coverage/config",
]) {
  test(`coverage permission foundation: reserved route ${path} does not invent a future screen`, async ({
    page,
  }) => {
    await mockedMap(page, { coveragePermissions: [] });
    await page.goto(path);
    await expect(
      page.getByRole("heading", { name: "Page not found", exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("global-learner-actions")).toHaveCount(0);
  });
}

test("notification history overlay opens in the map header and preserves search, selection and map instance", async ({
  page,
}) => {
  const requests = await mockedMap(page, { active: true });
  const historyReads: Record<string, unknown>[] = [];
  const records = Array.from({ length: 31 }, (_, index) => ({
    id: `history-${index}`,
    learner_id: index % 2 === 0 ? learnerId : null,
    instructor_id: index % 2 === 1 ? replacement : null,
    learner:
      index % 2 === 0 ? { id: learnerId, name: "History learner" } : null,
    instructor:
      index % 2 === 1
        ? { id_instructor: replacement, name: "History trainer" }
        : null,
    message_type:
      index % 2 === 0 ? "REASSIGNMENT_CUSTOMER" : "REASSIGNMENT_TRAINER",
    channel: "whatsapp",
    related_schedule_id: 101,
    schedule: {
      id: 101,
      date: oldSlot.date,
      start_time: oldSlot.start_time,
      end_time: oldSlot.end_time,
    },
    status: ["pending", "sent", "failed"][index % 3],
    created_at: "2030-01-01T10:00:00Z",
    sent_at: index % 3 === 1 ? "2030-01-01T10:01:00Z" : null,
    error_message: index % 3 === 2 ? "Synthetic provider failure" : null,
    provider_ref: index % 3 === 1 ? "synthetic-history-reference" : null,
  }));
  await page.route("**/functions/v1/notification-history", async (route) => {
    expect(route.request().method()).toBe("POST");
    const body = route.request().postDataJSON();
    historyReads.push(body);
    const rows = records.filter(
      (row) =>
        (body.status === "all" || row.status === body.status) &&
        (body.recipient === "all" ||
          (body.recipient === "learner"
            ? row.learner_id
            : row.instructor_id)) &&
        (!body.search ||
          (row.learner?.name ?? row.instructor?.name ?? "").includes(
            body.search,
          )),
    );
    await route.fulfill({
      json: {
        rows: rows.slice(body.page * 25, body.page * 25 + 25),
        page: body.page,
        page_size: 25,
        has_next: rows.length > body.page * 25 + 25,
      },
    });
  });
  const trigger = page.getByRole("button", {
    name: "Notification History",
    exact: true,
  });
  await expect(
    page
      .locator("header")
      .getByRole("button", { name: "Notification History", exact: true }),
  ).toBeVisible();
  expect(historyReads).toHaveLength(0);
  await page
    .getByLabel("Filter instructors", { exact: true })
    .fill("Unavailable");
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page
    .getByLabel("Search an address", { exact: true })
    .fill("12.02, 77.01");
  const originalMap = await page.evaluateHandle(() => window.__coverageMap);
  const addressBox = await page
    .getByLabel("Search an address", { exact: true })
    .boundingBox();
  const buttonBox = await trigger.boundingBox();
  expect(buttonBox!.x).toBeGreaterThanOrEqual(
    addressBox!.x + addressBox!.width,
  );
  await trigger.click();
  const dialog = page.getByRole("dialog", {
    name: "Notification History",
    exact: true,
  });
  await expect(dialog.getByRole("table")).toBeVisible();
  await expect(
    dialog.getByLabel("Notification history viewer", { exact: true }),
  ).toHaveCount(1);
  await expect(dialog.locator("tbody tr")).toHaveCount(25);
  for (const label of [
    "Message type",
    "Recipient",
    "Related class (IST)",
    "Status",
    "Created (IST)",
    "Sent (IST)",
    "Error",
    "Provider reference",
  ])
    await expect(
      dialog.getByRole("columnheader", { name: label, exact: true }),
    ).toBeVisible();
  await expect(
    dialog.getByText("Synthetic provider failure", { exact: true }).first(),
  ).toBeVisible();
  await expect(
    dialog.getByText("synthetic-history-reference", { exact: true }).first(),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await expect(dialog.locator("tbody tr")).toHaveCount(6);
  await dialog.getByLabel("Status", { exact: true }).selectOption("failed");
  await expect(dialog.locator("tbody tr")).toHaveCount(10);
  await dialog
    .getByLabel("Recipient type", { exact: true })
    .selectOption("instructor");
  await expect(dialog.locator("tbody tr")).toHaveCount(5);
  await dialog
    .getByLabel("Learner or instructor name, ID or phone", { exact: true })
    .fill("History trainer");
  await dialog.getByRole("button", { name: "Search", exact: true }).click();
  await expect.poll(() => historyReads.at(-1)?.search).toBe("History trainer");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page).toHaveURL(/\/admin\/instructor-zone-map$/);
  await expect(
    page.getByLabel("Search an address", { exact: true }),
  ).toHaveValue("12.02, 77.01");
  await expect(
    page.getByLabel("Filter instructors", { exact: true }),
  ).toHaveValue("Unavailable");
  await expect(page.getByTestId("info-card")).toContainText("Unavailable");
  expect(
    await page.evaluate(
      (original) => window.__coverageMap === original,
      originalMap,
    ),
  ).toBe(true);
  expect(
    requests.every((r) =>
      ["affected", "affectedBatch"].includes(String(r.action)),
    ),
  ).toBe(true);
  expect(historyReads.every((body) => !Object.hasOwn(body, "action"))).toBe(
    true,
  );
});

test("notification history overlay preserves unsaved polygon points and undo history", async ({
  page,
}) => {
  const requests = await mockedMap(page, { blankInstructor: true });
  await page.route("**/functions/v1/notification-history", (route) =>
    route.fulfill({
      json: { rows: [], page: 0, page_size: 25, has_next: false },
    }),
  );
  await page
    .getByLabel("Draw Hari_Janeesh service area", { exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => typeof window.__coverageMapClick))
    .toBe("function");
  await page.evaluate(() => window.__coverageMapClick?.(12.01, 77.01));
  await expect(page.getByTestId("zone-undo")).toBeEnabled();
  await expect(page.getByTestId("zone-edit-discard")).toBeEnabled();
  await page
    .getByRole("button", { name: "Notification History", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Notification History",
    exact: true,
  });
  await expect(
    dialog.getByText("No notifications match these filters.", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(
    page.getByText("Editing service area — Hari_Janeesh", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("zone-edit-discard")).toBeEnabled();
  await expect(page.getByTestId("zone-undo")).toBeEnabled();
  await page.getByTestId("zone-undo").click();
  await expect(page.getByTestId("zone-undo")).toBeDisabled();
  expect(
    requests.every((r) =>
      ["affected", "affectedBatch", "search"].includes(String(r.action)),
    ),
    JSON.stringify(requests),
  ).toBe(true);
});

test("notification history filters retain rows and keep modal geometry and scroll stable through delayed and empty results", async ({
  page,
}) => {
  await mockedMap(page, { active: true });
  const records = Array.from({ length: 31 }, (_, index) => ({
    id: `stable-history-${index}`,
    learner_id: index === 1 ? null : learnerId,
    instructor_id: index === 1 ? replacement : null,
    learner: index === 1 ? null : { id: learnerId, name: "History learner" },
    instructor:
      index === 1
        ? { id_instructor: replacement, name: "History trainer" }
        : null,
    message_type:
      index === 1 ? "REASSIGNMENT_TRAINER" : "REASSIGNMENT_CUSTOMER",
    channel: "whatsapp",
    related_schedule_id: 101,
    schedule: {
      id: 101,
      date: oldSlot.date,
      start_time: oldSlot.start_time,
      end_time: oldSlot.end_time,
    },
    status: index === 2 ? "failed" : index === 1 ? "sent" : "pending",
    created_at: "2030-01-01T10:00:00Z",
    sent_at: null,
    error_message: index === 2 ? "Synthetic provider failure" : null,
    provider_ref: null,
  }));
  let delay = false,
    pending = 0;
  let complete = () => {};
  await page.route("**/functions/v1/notification-history", async (route) => {
    const body = route.request().postDataJSON();
    if (delay) {
      pending++;
      await new Promise<void>((resolve) => {
        complete = resolve;
      });
      pending--;
    }
    const filtered = records.filter(
      (row) =>
        (body.status === "all" || row.status === body.status) &&
        (body.recipient === "all" ||
          (body.recipient === "learner" ? row.learner_id : row.instructor_id)),
    );
    await route.fulfill({
      json: {
        rows: filtered.slice(0, 25),
        page: 0,
        page_size: 25,
        has_next: filtered.length > 25,
      },
    });
  });
  await page
    .getByRole("button", { name: "Notification History", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Notification History",
    exact: true,
  });
  const results = dialog.getByRole("region", {
    name: "Notification results",
    exact: true,
  });
  await expect(dialog.locator("tbody tr")).toHaveCount(25);
  await page.evaluate(() => document.fonts.ready);
  await results.evaluate((element) => {
    element.scrollTop = 80;
  });
  const originalDialog = await dialog.elementHandle();
  const originalResults = await results.elementHandle();
  const originalTable = await dialog.getByRole("table").elementHandle();
  const frame = () =>
    page.evaluate(() => {
      const modal = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const viewer = document.querySelector<HTMLElement>(
        '[aria-label="Notification history viewer"]',
      )!;
      const region = document.querySelector<HTMLElement>(
        '[aria-label="Notification results"]',
      )!;
      const bounds = (element: HTMLElement) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      return {
        modal: bounds(modal),
        results: bounds(region),
        resultWidth: region.clientWidth,
        status: bounds(document.getElementById("status-filter")!),
        recipient: bounds(document.getElementById("recipient-filter")!),
        windowScroll: [window.scrollX, window.scrollY],
        modalScroll: modal.scrollTop,
        viewerScroll: viewer.scrollTop,
      };
    });
  try {
    for (const [label, value, oldCount, newCount] of [
      ["Status", "failed", 25, 1],
      ["Recipient type", "instructor", 1, 0],
    ] as const) {
      const control = dialog.getByLabel(label, { exact: true });
      await control.focus();
      const before = await frame();
      const scroll = await results.evaluate((element) => element.scrollTop);
      delay = true;
      await control.selectOption(value);
      await expect.poll(() => pending).toBe(1);
      await expect(
        dialog.getByText("Updating history…", { exact: true }),
      ).toBeVisible();
      await expect(dialog.locator("tbody tr")).toHaveCount(oldCount);
      await expect(
        dialog.getByText("Loading notification history…", { exact: true }),
      ).toHaveCount(0);
      await expect(
        dialog.getByRole("navigation", {
          name: "Notification history pages",
          exact: true,
        }),
      ).toBeVisible();
      expect(await frame()).toEqual(before);
      expect(await results.evaluate((element) => element.scrollTop)).toBe(
        scroll,
      );
      expect(
        await dialog.evaluate(
          (element, original) => element === original,
          originalDialog,
        ),
      ).toBe(true);
      expect(
        await results.evaluate(
          (element, original) => element === original,
          originalResults,
        ),
      ).toBe(true);
      expect(
        await dialog
          .getByRole("table")
          .evaluate((element, original) => element === original, originalTable),
      ).toBe(true);
      await expect(control).toBeFocused();
      delay = false;
      complete();
      await expect(
        dialog.getByText("Updating history…", { exact: true }),
      ).toHaveCount(0);
      await expect(dialog.locator("tbody tr")).toHaveCount(newCount);
      if (newCount === 0)
        await expect(
          dialog.getByText("No notifications match these filters.", {
            exact: true,
          }),
        ).toBeVisible();
      expect(await frame()).toEqual(before);
      expect(
        await dialog.evaluate(
          (element, original) => element === original,
          originalDialog,
        ),
      ).toBe(true);
      await expect(control).toBeFocused();
    }
  } finally {
    delay = false;
    complete();
  }
  await expect(page).toHaveURL(/\/admin\/instructor-zone-map$/);
});

test("notification history overlay fits mobile and denies unauthorized reads without leaving the map", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockedMap(page);
  await page.route("**/functions/v1/notification-history", (route) =>
    route.fulfill({
      status: 403,
      json: { error: "Trainer Operations access required" },
    }),
  );
  const trigger = page.getByRole("button", {
    name: "Notification History",
    exact: true,
  });
  await expect(trigger).toBeInViewport();
  await expect(
    page.getByLabel("Search an address", { exact: true }),
  ).toBeInViewport();
  await trigger.click();
  const dialog = page.getByRole("dialog", {
    name: "Notification History",
    exact: true,
  });
  await expect(dialog.getByRole("alert")).toContainText(
    "Trainer Operations access required",
  );
  await expect(dialog.getByRole("table")).toHaveCount(0);
  const bounds = await dialog.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await page.mouse.click(2, 2);
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/admin\/instructor-zone-map$/);
});

test("global views surface roster failures instead of claiming there are no learners", async ({
  page,
}) => {
  await mockedMap(page, { rosterFailure: true });
  await page.getByTestId("global-affected").click();
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  // Preserve the existing roster query's retry/backoff policy.
  await expect(panel.getByRole("alert")).toContainText("Local roster failed", {
    timeout: 15000,
  });
  await expect(
    panel.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(panel.getByText(/No pending-response/)).toHaveCount(0);
});

// Phase 3.4: actual map/component integration; all API reads intercepted.
test("escalation queue integration preserves the map and opens the existing selected coverage case", async ({
  page,
}) => {
  const id = "30000000-0000-4000-8000-000000000070";
  await mockedMap(page, {
    queueCases: [
      {
        id,
        schedule_id: oldSlot.id,
        status: "pending",
        escalation_reason: null,
      },
    ],
  });
  const row = {
    id,
    learner_id: learnerId,
    learner_name: learner.name,
    source_instructor_id: source,
    previous_trainer_name: "Unavailable",
    schedule_id: oldSlot.id,
    class_date: oldSlot.date,
    start_time: oldSlot.start_time,
    end_time: oldSlot.end_time,
    class_status: "booked",
    level: 2,
    owner: { name: "Configured Austin", role: "Operations Manager" },
    status: "pending",
    unresolved: true,
    no_replacement: false,
    reason: "Existing canonical case",
    created_at: "2029-12-30T00:00:00Z",
    age_seconds: 200000,
    escalated_to_level_at: "2030-01-01T00:00:00Z",
    next_level: 3,
    next_due_at: "2030-01-01T00:00:00Z",
    next_due_seconds: -1000,
  };
  const reads: Record<string, unknown>[] = [];
  await page.route("**/functions/v1/trainer-reallocation", async (route) => {
    const body = route.request().postDataJSON();
    if (!["escalationQueue", "escalationCase"].includes(body.action))
      return route.fallback();
    reads.push(body);
    await route.fulfill({
      json:
        body.action === "escalationCase"
          ? { row, can_resolve: false, schedule: oldSlot }
          : {
              rows: [row],
              page: 0,
              page_size: 25,
              has_next: false,
              level: body.level,
              evaluated_at: "2030-01-01T00:00:00Z",
            },
    });
  });
  await page
    .getByLabel("Search an address", { exact: true })
    .fill("12.02, 77.01");
  const originalMap = await page.evaluateHandle(() => window.__coverageMap);
  await page.getByTestId("global-escalation-queue").click();
  await expect(page.getByTestId("escalation-queue-case")).toHaveCount(1);
  await expect(
    page.getByText("Configured Austin · Operations Manager", { exact: true }),
  ).toBeVisible();
  await page.getByLabel("Escalation level", { exact: true }).selectOption("l2");
  await expect.poll(() => reads.at(-1)?.level).toBe("l2");
  await page.getByRole("button", { name: "Review case", exact: true }).click();
  await expect(page.getByTestId("escalation-case-review")).toBeVisible();
  await page
    .getByRole("button", {
      name: "Open existing coverage workflow",
      exact: true,
    })
    .click();
  await expect(page.getByTestId("escalation-queue-panel")).toBeHidden();
  await expect(page.getByTestId("trainer-reallocation-content")).toBeVisible();
  await expect(page.getByTestId("trainer-reallocation-content")).toContainText(
    "Current trainer",
  );
  await expect(
    page.getByLabel("Search an address", { exact: true }),
  ).toHaveValue("12.02, 77.01");
  expect(
    await page.evaluate(
      (original) => window.__coverageMap === original,
      originalMap,
    ),
  ).toBe(true);
  await expect(page).toHaveURL(/\/admin\/instructor-zone-map$/);
  await page
    .getByRole("button", { name: "Close Affected Learners", exact: true })
    .click();
  await expect(page.getByTestId("escalation-queue-panel")).toBeVisible();
  await expect(
    page.getByLabel("Escalation level", { exact: true }),
  ).toHaveValue("l2");
});
test("escalation queue integration denies a view-only admin without fetching queue data", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    coveragePermissions: ["trainer_coverage_view"],
  });
  await expect(page.getByTestId("global-affected")).toBeVisible();
  await expect(page.getByTestId("global-escalation-queue")).toHaveCount(0);
  expect(
    requests.some((r) =>
      ["escalationQueue", "escalationCase"].includes(String(r.action)),
    ),
  ).toBe(false);
  await expect(
    page.getByRole("button", { name: "Notification History", exact: true }),
  ).toBeVisible();
});

test("bulk reallocation entry: selected trainer opens one multi-learner workspace and commits through existing actions without remounting the map", async ({
  page,
}) => {
  const requests = await mockedMap(page, { learnerCount: 3 });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page
    .getByLabel("Search an address", { exact: true })
    .fill("12.02, 77.01");
  const map = await page.evaluateHandle(() => window.__coverageMap);
  await page.getByTestId("info-card-bulk-reallocate").click();
  const dialog = page.getByRole("dialog", {
    name: "Bulk Reallocate — Unavailable",
    exact: true,
  });
  await expect(dialog.getByTestId("bulk-row")).toHaveCount(3);
  await expect(dialog.getByTestId("bulk-suggestion")).toHaveCount(3);
  await dialog
    .getByLabel("Shared reassignment reason")
    .fill("Reviewed multiple learners for this trainer");
  await dialog
    .getByRole("button", {
      name: "Apply reason to unfinished rows",
      exact: true,
    })
    .click();
  await dialog
    .getByRole("button", { name: "Confirm all valid row choices", exact: true })
    .click();
  await dialog
    .getByRole("button", {
      name: "Review selected assignments (3)",
      exact: true,
    })
    .click();
  await expect(dialog.getByTestId("bulk-reviewed-row")).toHaveCount(3);
  await dialog
    .getByRole("button", {
      name: "Commit 3 valid reviewed assignments",
      exact: true,
    })
    .click();
  await expect(dialog.getByTestId("bulk-summary")).toContainText(
    "3 completed · 0 need attention",
  );
  expect(requests.filter((r) => r.action === "reschedule")).toHaveLength(3);
  expect(
    new Set(
      requests
        .filter((r) => r.action === "reschedule")
        .map((r) => r.scheduleId),
    ).size,
  ).toBe(3);
  await dialog
    .getByRole("button", { name: "Close bulk workspace", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByLabel("Search an address", { exact: true }),
  ).toHaveValue("12.02, 77.01");
  expect(await page.evaluate((old) => window.__coverageMap === old, map)).toBe(
    true,
  );
  await expect(
    page.getByRole("button", { name: "Notification History", exact: true }),
  ).toBeVisible();
});
test("bulk reallocation entry: view-only user cannot open bulk, while existing individual/map access stays intact", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    coveragePermissions: ["trainer_coverage_view"],
  });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await expect(page.getByTestId("info-card-bulk-reallocate")).toHaveCount(0);
  await expect(page.getByTestId("info-card-affected-learners")).toBeVisible();
  expect(requests.some((r) => r.action === "reschedule")).toBe(false);
});
