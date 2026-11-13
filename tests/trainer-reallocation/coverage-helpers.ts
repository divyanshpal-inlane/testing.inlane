import { expect, type Route, test } from "@playwright/test";
import { loadEnv } from "vite";

declare global {
  interface Window {
    __coverageMapObjects: { options: Record<string, unknown>; map: unknown }[];
    __coverageMap: unknown;
    __coveragePan: { lat: number; lng: number };
    __coverageMapClick?: (lat: number, lng: number) => void;
    __coverageRouteRequests?: unknown[];
  }
}

export const apiHostname = new URL(
  loadEnv("development", process.cwd(), "VITE_SUPABASE_URL").VITE_SUPABASE_URL,
).hostname;

export const project = apiHostname.split(".")[0];

export const storageKey = `sb-${project}-auth-token`;

export const source = "10000000-0000-4000-8000-000000000001";

export const replacement = "10000000-0000-4000-8000-000000000002";

export const learnerId = "20000000-0000-4000-8000-000000000001";

export const ring = [
  { lat: 11.9, lng: 76.9 },
  { lat: 12.1, lng: 76.9 },
  { lat: 12.1, lng: 77.1 },
  { lat: 11.9, lng: 77.1 },
];

export const learner = {
  id: learnerId,
  name: "Affected Learner",
  enabled: true,
  pick_up_location: "Test pickup",
  area: "Test area",
  address_lat: 12,
  address_lng: 77,
  remaining_classes: 6,
};

export const oldSlot = {
  id: 101,
  learner_id: learnerId,
  instructor_id: source,
  date: "2030-01-02",
  start_time: "10:00:00",
  end_time: "11:00:00",
  status: "booked",
};

export const newSlot = {
  date: "2030-01-02",
  start_time: "12:00",
  end_time: "13:00",
  preferred: true,
};

// A manual override keeps the class exactly where it is.
export const fallbackSlot = {
  date: oldSlot.date,
  start_time: oldSlot.start_time,
  end_time: oldSlot.end_time,
  preferred: false,
};

export type EscalationCandidate = {
  id: string;
  name: string;
  distanceKm: number | null;
  address?: string | null;
  slots: (typeof newSlot)[];
  compatibility: string;
  inServiceArea?: boolean;
};

export function extraContext(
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

export async function mockedMap(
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
    modulePermissions = ["schedule_management", "instructor_zone_map"],
    superAdmin = false,
    startPage = "map" as "map" | "schedule",
    revealNonActiveMapStatuses = true,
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
    schedulingRequests = [] as Record<string, unknown>[],
    instructorDetails = {} as Record<string, Record<string, unknown>>,
    instructorDetailsFailure = false,
    onInstructorDetailsRead = (_id: string) => {},
    calendarRows = [] as Record<string, unknown>[],
    learnerRows = [] as Record<string, unknown>[],
    learnerScheduleFailure = false,
    // Manual WhatsApp notification (assignment never sends; the button does).
    // Initial per-recipient state of every reallocated class.
    initialNotifications = { learner: "pending", instructor: "pending" } as {
      learner: string;
      instructor: string;
    },
    // Recipients whose next delivery attempt fails (read on every send).
    getNotificationFailures = () => [] as ("learner" | "instructor")[],
    // Server-side rejection of the send request (e.g. messaging disabled).
    getNotificationRejection = () => null as string | null,
    // Hold the send response until released (to observe the loading state).
    notificationGate = undefined as undefined | (() => Promise<void>),
    // Recipients whose abandoned attempt is proven delivered (closed as sent, not resent).
    getNotificationReconciled = () => [] as ("learner" | "instructor")[],
    // Recipients whose provider call does not answer in time (stay Sending).
    getNotificationUnconfirmed = () => [] as ("learner" | "instructor")[],
    onNotificationDelivery = (
      _scheduleId: number,
      _recipient: "learner" | "instructor",
    ) => {},
    onLearnerScheduleRead = (_id: string, _from: string, _to: string) => {},
    calendarFailure = false,
    calendarGate = undefined as undefined | (() => Promise<void>),
    onCalendarRead = (_id: string, _from: string, _to: string) => {},
    learnerPreferences = [] as { day_of_week: number; time_slot: string }[],
    requestStats = { new_today: 0, new_pending: 0, new_resolved_today: 0 },
    resolvedTodayRequests = [] as Record<string, unknown>[],
    queueCases = [] as {
      id: string;
      schedule_id: number;
      status: string;
      escalation_reason: string | null;
      no_replacement?: boolean;
      created_at?: string;
    }[],
    queueState = "Reallocation Required",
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
  // What Operations entered when saving each class (reason/party/context).
  const committedReasonByScheduleId = new Map<
    number,
    { reasonCode?: string; responsibleParty?: string; note?: string } | null
  >();
  const reasonLabels: Record<string, string> = {
    trainer_unavailable: "Trainer unavailable",
    no_available_slot: "No available slot",
    customer_timing_mismatch: "Customer timing mismatch",
  };
  // Persisted per-class notification state (survives page reloads like the DB).
  const notificationState = new Map<
    number,
    { learner: string; instructor: string }
  >();
  const notificationsFor = (scheduleId: number) => {
    if (!notificationState.has(scheduleId))
      notificationState.set(scheduleId, { ...initialNotifications });
    return notificationState.get(scheduleId)!;
  };
  const detailsFor = (
    scheduleId: number,
    previous: { date: string; start_time: string; end_time: string },
  ) => {
    const entered = committedReasonByScheduleId.get(scheduleId);
    return {
      reason_code: entered?.reasonCode ?? "trainer_unavailable",
      reason_label:
        reasonLabels[entered?.reasonCode ?? "trainer_unavailable"] ?? null,
      responsible_party: entered?.responsibleParty ?? "unknown",
      context: entered?.note ?? null,
      actor_id: "30000000-0000-4000-8000-000000000001",
      occurred_at: "2030-01-01T00:00:00Z",
      previous_schedule: {
        date: previous.date,
        start_time: previous.start_time,
        end_time: previous.end_time,
      },
      notification_event_id: `event-${scheduleId}`,
      notifications: { ...notificationsFor(scheduleId) },
      // Start of every still-open claim (sending / stalled), like the database.
      notification_claimed_at: Object.fromEntries(
        Object.entries(notificationsFor(scheduleId))
          .filter(([, value]) => value === "sending" || value === "stalled")
          .map(([key]) => [key, "2030-01-01T00:00:00Z"]),
      ),
      notification_errors: Object.fromEntries(
        Object.entries(notificationsFor(scheduleId))
          .filter(([, value]) => value === "failed")
          .map(([key]) => [
            key,
            "WhatsApp delivery failed; see Notification History.",
          ]),
      ),
    };
  };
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
      reallocationStatus: queueState,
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
            details: detailsFor(s.id, s),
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
          details: detailsFor(committed.id, original),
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
        body: Record<string, unknown>,
        route: Pick<Route, "fulfill">,
      ) => {
        requests.push(body);
        if (getFailingInstructorIds().includes(String(body.instructorId)))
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
              // Every radius stage is searched; the search never stops early.
              searchedRadii: marketSearchComplete ? [3, 5, 8] : [],
              stage: "service-area",
              reasons: !marketSearchComplete
                ? { "Learner coordinates missing or invalid": 1 }
                : empty
                  ? { "No available slot": 1 }
                  : {},
              preferences:
                body.action === "alternatives"
                  ? [{ day_of_week: 3, time_slot: "12-15" }]
                  : learnerPreferences,
              requiresAcceptance: awaitsAcceptance,
              strictPreferences: false,
              availabilitySource,
              vehicleRequirement: "four_wheeler",
            },
          });
        }
        if (body.action === "sendReassignmentNotifications") {
          const rejection = getNotificationRejection();
          if (rejection)
            return route.fulfill({ status: 409, json: { error: rejection } });
          if (notificationGate) await notificationGate();
          const scheduleId = Number(body.scheduleId);
          const state = notificationsFor(scheduleId);
          const failures = getNotificationFailures();
          const attempted: string[] = [];
          const reconciled: string[] = [];
          const unconfirmed: string[] = [];
          // Mirrors the database claim: a Sent recipient and a fresh Sending claim
          // are never attempted; pending, failed and stalled recipients are.
          for (const recipient of ["learner", "instructor"] as const) {
            if (state[recipient] === "sent" || state[recipient] === "sending")
              continue;
            if (
              state[recipient] === "stalled" &&
              getNotificationReconciled().includes(recipient)
            ) {
              state[recipient] = "sent";
              reconciled.push(recipient);
              continue;
            }
            attempted.push(recipient);
            onNotificationDelivery(scheduleId, recipient);
            if (getNotificationUnconfirmed().includes(recipient)) {
              state[recipient] = "sending";
              unconfirmed.push(recipient);
              continue;
            }
            state[recipient] = failures.includes(recipient) ? "failed" : "sent";
          }
          return route.fulfill({
            json: {
              eventId: `event-${scheduleId}`,
              notifications: { ...state },
              errors: Object.fromEntries(
                Object.entries(state)
                  .filter(([, value]) => value === "failed")
                  .map(([key]) => [
                    key,
                    "WhatsApp delivery failed; see Notification History.",
                  ]),
              ),
              attempted,
              reconciled,
              unconfirmed,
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
          committedReasonByScheduleId.set(
            body.scheduleId as number,
            (body.changeReason as {
              reasonCode?: string;
              responsibleParty?: string;
              note?: string;
            }) ?? null,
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
              preferences: learnerPreferences,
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
                  let data: { error?: string; message?: string } | undefined;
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
                    ? { instructorId, error: data?.error ?? data?.message }
                    : { instructorId, data };
                }),
            )),
          );
        }
        return route.fulfill({ json: { results } });
      }
      return handle(body, route);
    }
    // Both header stats and scheduling health are read-only RPCs.
    if (url.pathname.endsWith("/rpc/scheduling_request_stats"))
      return route.fulfill({ json: requestStats });
    if (url.pathname.endsWith("/rpc/get_phase0_scheduling_health"))
      return route.fulfill({
        json: {
          closeout_enabled: true,
          integrity_issues: {},
          alerts: [],
          runs: [],
        },
      });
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
        throw new Error(
          `Unexpected direct database write: ${route.request().method()} ${url.pathname}`,
        );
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
          json: modulePermissions.map((permission) => ({ permission })),
        });
      if (table === "cancel_reasons")
        return route.fulfill({
          json: [
            {
              code: "trainer_unavailable",
              display_name: "Trainer unavailable",
              category: "reassignment",
            },
            {
              code: "no_available_slot",
              display_name: "No available slot",
              category: "reassignment",
            },
            {
              code: "customer_timing_mismatch",
              display_name: "Customer timing mismatch",
              category: "reassignment",
            },
          ],
        });
      if (table === "reschedule_requests")
        return route.fulfill({
          json:
            url.searchParams.get("status") === "eq.completed" &&
            url.searchParams.get("type") === "eq.new"
              ? resolvedTodayRequests
              : schedulingRequests,
        });
      if (table === "Schedule") {
        const instructorId =
          url.searchParams.get("instructor_id")?.replace("eq.", "") ?? "";
        const ranges = url.searchParams.getAll("date");
        const from =
          ranges.find((value) => value.startsWith("gte."))?.slice(4) ?? "";
        const to =
          ranges.find((value) => value.startsWith("lte."))?.slice(4) ?? "";
        const learnerFilter = url.searchParams.get("learner_id");
        if (learnerFilter) {
          const id = learnerFilter.replace("eq.", "");
          onLearnerScheduleRead(id, from, to);
          if (learnerScheduleFailure)
            return route.fulfill({
              status: 503,
              json: { message: "Learner schedule read failed" },
            });
          return route.fulfill({
            json: learnerRows.filter(
              (row) =>
                row.learner_id === id &&
                String(row.date) >= from &&
                String(row.date) <= to,
            ),
          });
        }
        onCalendarRead(instructorId, from, to);
        await calendarGate?.();
        if (calendarFailure)
          return route.fulfill({
            status: 503,
            json: { message: "Timetable read failed" },
          });
        return route.fulfill({
          json: calendarRows.filter(
            (row) =>
              row.instructor_id === instructorId &&
              String(row.date) >= from &&
              String(row.date) <= to,
          ),
        });
      }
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
      if (
        table === "Instructor" &&
        url.searchParams.get("id_instructor")?.startsWith("eq.")
      ) {
        const id = url.searchParams.get("id_instructor")!.slice(3);
        onInstructorDetailsRead(id);
        if (instructorDetailsFailure)
          return route.fulfill({
            status: 503,
            json: { message: "Instructor details failed" },
          });
        const entry = roster.find((row) => row.id_instructor === id);
        return route.fulfill({
          json: [
            {
              id_instructor: id,
              address: null,
              latitude: 12.01,
              longitude: 77,
              radius: 7,
              areas: ["Test area"],
              status: "active",
              enabled: true,
              car_make: "Synthetic car",
              car_mode: "automatic",
              unavailability: [],
              ...entry,
              ...instructorDetails[id],
            },
          ],
        });
      }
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
        element: HTMLElement;
        constructor(element: HTMLElement) {
          this.element = element;
          window.__coverageMap = this;
        }
        getDiv() {
          return this.element;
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
          LatLng: class {
            constructor(
              public latitude: number,
              public longitude: number,
            ) {}
          },
          TravelMode: { DRIVING: "DRIVING" },
          DirectionsService: class {
            route(
              request: unknown,
              callback: (data: unknown, status: string) => void,
            ) {
              (window.__coverageRouteRequests ??= []).push(request);
              callback(
                {
                  routes: [
                    {
                      legs: [
                        {
                          distance: { text: "3.4 km" },
                          duration: { text: "10 mins" },
                        },
                      ],
                    },
                  ],
                },
                "OK",
              );
            }
          },
          DirectionsRenderer: class {
            setMap() {}
            setDirections() {}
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
  if (startPage === "schedule") {
    // Coverage now lives below the request list inside Reschedule Requests.
    await page.goto("/admin/schedules");
    await page.getByRole("tab", { name: /^Reschedule Requests/ }).click();
    await expect(page.getByTestId("global-affected")).toBeVisible();
    return requests;
  }
  await page.goto("/admin/instructor-zone-map");
  // Fixture workflows deliberately reveal non-active instructors. Production
  // retains main's active-only default, tested separately without this setup.
  if (revealNonActiveMapStatuses && !rosterFailure) {
    for (const label of ["On Break", "Inactive"]) {
      const toggle = page.getByRole("switch", {
        name: `Show ${label} instructors`,
        exact: true,
      });
      await expect(toggle).toBeVisible();
      if ((await toggle.getAttribute("aria-checked")) !== "true")
        await toggle.click();
    }
  }
  if (rosterFailure)
    await expect(page.getByTestId("global-pending")).toBeVisible();
  else
    await expect(
      page.locator('button[title="Zoom to Unavailable"]'),
    ).toBeVisible();
  return requests;
}

export async function openLearnerView(
  page: import("@playwright/test").Page,
  testId: string,
) {
  const control = page.getByTestId(testId);
  if ((await control.getAttribute("aria-expanded")) !== "true")
    await control.click();
}

export async function selectReplacement(
  page: import("@playwright/test").Page,
  name: string | RegExp = /Replacement · 1.8 km/,
) {
  const picker = page.getByRole("combobox", {
    name: "Select replacement instructor",
    exact: true,
  });
  await picker.or(page.getByRole("button", { name })).first().waitFor();
  if (await picker.count()) {
    await picker.click();
    await page
      .getByRole("option", {
        name:
          name instanceof RegExp
            ? new RegExp(name.source.replaceAll(" ·", ".*"), name.flags)
            : name,
      })
      .click();
  } else {
    await page.getByRole("button", { name }).click();
  }
}

export async function expectReplacement(
  page: import("@playwright/test").Page,
  name: string | RegExp = /Replacement · 1.8 km/,
) {
  const picker = page.getByRole("combobox", {
    name: "Select replacement instructor",
    exact: true,
  });
  await picker.or(page.getByRole("button", { name })).first().waitFor();
  if (await picker.count()) {
    await picker.click();
    await expect(
      page.getByRole("option", {
        name:
          name instanceof RegExp
            ? new RegExp(name.source.replaceAll(" ·", ".*"), name.flags)
            : name,
      }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  } else await expect(page.getByRole("button", { name })).toBeVisible();
}

export async function selectLearner(
  page: import("@playwright/test").Page,
  view = "Reallocation Pending",
) {
  if (page.url().includes("/admin/schedules")) {
    // Schedule Management: pick the view's tab, then the learner row.
    await openLearnerView(
      page,
      // Affected Learners is an overview only; classes are worked from the
      // Reallocation Pending / No Replacement Found tabs.
      view === "No Replacement Found"
        ? "global-no_replacement"
        : "global-pending",
    );
    await page
      .getByRole("button", {
        name: /Affected Learner.*Current trainer: Unavailable/,
      })
      .click();
    return;
  }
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

export const escalationCase = {
  id: "case-1",
  schedule_id: 101,
  status: "no_replacement",
  escalation_reason: "no_replacement:no_available_slot",
  no_replacement: true,
};

export const nearOverride: EscalationCandidate = {
  id: replacement,
  name: "Near Fallback",
  distanceKm: 0.4,
  address: "4 Church Street, Bengaluru",
  slots: [fallbackSlot],
  compatibility: "Outside normal service area (manual override) · active",
  inServiceArea: false,
};

export const farOverride: EscalationCandidate = {
  id: "10000000-0000-4000-8000-000000000003",
  name: "Far Fallback",
  distanceKm: 7.3,
  address: null,
  slots: [fallbackSlot],
  compatibility: "Verified service area · active",
  inServiceArea: true,
};

export const escalatedMap = (
  page: import("@playwright/test").Page,
  options: Parameters<typeof mockedMap>[1] = {},
) =>
  mockedMap(page, {
    empty: true,
    queueCases: [{ ...escalationCase }],
    queueState: "No Replacement",
    ...options,
  });

export const writesOf = (requests: Record<string, unknown>[]) =>
  requests.filter((r) =>
    ["overrideAssign", "escalationReschedule", "reschedule", "assign"].includes(
      String(r.action),
    ),
  );

export const searchableLearnerSections = [
  ["affected", "Affected Learners"],
  ["pending", "Reallocation Pending"],
  ["reallocated", "Reallocated"],
  ["no_replacement", "No Replacement Found"],
] as const;

// The same three controls Reschedule Requests use: a required reason, the
// responsible party (defaults to Unknown) and optional additional context.
export async function chooseChangeReason(
  scope: import("@playwright/test").Page | import("@playwright/test").Locator,
  {
    code = "trainer_unavailable",
    party,
    context,
  }: { code?: string; party?: string; context?: string } = {},
) {
  await scope.getByLabel("Change reason", { exact: true }).selectOption(code);
  if (party)
    await scope
      .getByLabel("Responsible party", { exact: true })
      .selectOption(party);
  if (context !== undefined)
    await scope.getByLabel("Change context", { exact: true }).fill(context);
}
