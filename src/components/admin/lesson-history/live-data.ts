import { supabase } from "@/lib/supabaseClient";

import type {
  CalendarBlock,
  CalendarLookup,
  CalendarResult,
  HistoryData,
  HistoryEvent,
  Lesson,
  Person,
  Purchase,
  Slot,
} from "./model";
import { minuteOfDay } from "./model";

export interface LiveCustomer {
  id: string;
  name: string;
  phone: string;
  pickUpLocation?: string;
  unlinkedHoldKey?: { phone?: string; name?: string };
}

type LookupMaps = {
  instructors: Map<string, string>;
  kamsByInstructor: Map<string, string>;
  courses: Map<string, { name: string; totalLessons: number; price: number }>;
  reasons: Map<string, string>;
};

const sb = supabase as any;

const hhmm = (t?: string | null) => (t ? String(t).slice(0, 5) : "");
const digitsOnly = (s?: string | null) => String(s ?? "").replace(/\D/g, "");
const isTentativeFlag = (v: unknown) => v === true || v === "true";

export function formatRoleTeam(role?: string | null): string | undefined {
  switch ((role ?? "").trim().toLowerCase()) {
    case "sales":
      return "Sales";
    case "ops":
    case "operations":
      return "Ops";
    case "staff":
      return "Staff";
    case "instructor":
      return "Instructor";
    case "customer":
    case "learner":
      return "Customer";
    default:
      return undefined;
  }
}

export function formatSourceScreen(source?: string | null): string | undefined {
  const s = (source ?? "").trim().toLowerCase();
  if (!s || s === "unknown" || s === "direct_status_write") return undefined;
  const map: Record<string, string> = {
    sales_dashboard: "Sales Dashboard",
    add_tentative_form: "Add Tentative form",
    instructor_calendar: "Instructor Management",
    schedule_management: "Schedule Management",
    ops_console: "Schedule Management",
    ops_direct: "Schedule Management",
    ops_request_fulfillment: "Schedule Management",
    manual_completion: "Schedule Management (Manual)",
    trainer_reallocation: "Trainer Reallocation",
    existing_reallocation: "Trainer Reallocation",
    leave_management: "Leave Management",
    leave_replacement: "Leave Management",
    tentative_edit: "Tentative edit",
    booking_slot_change: "Booking flow",
    daily_closeout: "Daily closeout",
    instructor_app: "Instructor app",
    customer_app: "Customer app",
    legacy_baseline: "Before history started",
    cratio: "Sales CRM (Cratio)",
  };
  return (
    map[s] ??
    s
      .split("_")
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
      .join(" ")
  );
}

function makePerson(
  name?: string | null,
  role?: string | null,
): Person | undefined {
  const clean = name?.trim();
  if (!clean) return undefined;
  const team = formatRoleTeam(role);
  return team ? { name: clean, team } : { name: clean };
}

function mapCausedBy(
  party?: string | null,
): HistoryEvent["causedBy"] | undefined {
  switch ((party ?? "").trim().toLowerCase()) {
    case "learner":
    case "customer":
      return "Customer";
    case "instructor":
      return "Instructor";
    case "operations":
    case "ops":
      return "Ops";
    case "system":
      return "System";
    default:
      return undefined;
  }
}

function mapAskedBy(
  initiator?: string | null,
  customerName?: string,
  instructorName?: string,
): string | undefined {
  switch ((initiator ?? "").trim().toLowerCase()) {
    case "learner":
    case "customer":
      return customerName || "Customer";
    case "instructor":
      return instructorName || "Instructor";
    case "operations":
    case "ops":
      return "Ops";
    default:
      return undefined;
  }
}

function pickInitiator(
  requestInitiator?: string | null,
  initiator?: string | null,
): string | undefined {
  const req = requestInitiator?.trim();
  if (req && req.toLowerCase() !== "unknown") return req;
  const init = initiator?.trim();
  if (init && init.toLowerCase() !== "unknown") return init;
  return undefined;
}

function inferCausedBy(
  matchedCe: Record<string, any> | undefined,
  eventName: string,
  newD: Record<string, any>,
): HistoryEvent["causedBy"] | undefined {
  if (matchedCe) return mapCausedBy(matchedCe.responsible_party);
  if (
    eventName === "Paused" &&
    String(newD.pause_reason ?? "").trim().toLowerCase() === "payment"
  ) {
    return "Customer";
  }
  return undefined;
}

function normalizeStatus(
  status?: string | null,
  isTentative?: boolean | null,
  deleted?: boolean,
): string {
  const s = (status ?? "").trim().toLowerCase();
  if (deleted) {
    return isTentative && (!s || s === "hold" || s === "tentative")
      ? "hold removed"
      : "deleted";
  }
  if (isTentative && (!s || s === "hold" || s === "tentative")) return "hold";
  if (!s || s === "booked" || s === "confirmed" || s === "active")
    return "upcoming";
  if (s === "reschedule_requested") return "upcoming";
  return s;
}

function formatCourseTitle(raw?: string | null): string {
  if (!raw) return "Course";
  if (raw === "Comprehensive/Beginner's course") return "Beginner's";
  return raw.replace(/^Mini Course - /i, "");
}

function slotFromRow(
  row: Record<string, any> | null | undefined,
  instructors: Map<string, string>,
): Slot | undefined {
  if (!row) return undefined;
  const date = row.date ? String(row.date).slice(0, 10) : "";
  const start = hhmm(row.start_time);
  const end = hhmm(row.end_time);
  const instructorId = row.instructor_id ? String(row.instructor_id) : "";
  const instructor =
    instructors.get(instructorId) ||
    row.Instructor?.name ||
    (instructorId ? `Instructor (${instructorId.slice(0, 6)})` : "Unassigned");
  if (!date || !start || !end) return undefined;
  return { date, start, end, instructor };
}

function splitPauseReason(
  reason?: string | null,
  notes?: string | null,
): { reason?: string; additionalContext?: string } {
  const r = reason?.trim();
  const n = notes?.trim();
  if (r?.toLowerCase() === "payment") {
    return {
      reason: "Payment pending",
      additionalContext: n && n.toLowerCase() !== "payment" ? n : undefined,
    };
  }
  const label = r?.toLowerCase() === "other" ? "Other" : r;
  return {
    reason: label || undefined,
    additionalContext:
      n && (!label || n.toLowerCase() !== label.toLowerCase()) ? n : undefined,
  };
}

function splitChangeReason(
  reasonId: string | null | undefined,
  reasonNote: string | null | undefined,
  reasons: Map<string, string>,
): { reason?: string; additionalContext?: string } {
  const label = reasonId ? reasons.get(reasonId)?.trim() : undefined;
  const raw = reasonNote?.trim() ?? "";
  let note = raw;
  const structured =
    /^[a-z][a-z0-9_]*\nResponsible party: [a-z]+(?:\nContext: ([\s\S]*))?$/.exec(
      raw,
    );
  if (structured) {
    note = structured[1]?.trim() ?? "";
  } else {
    const legacyLead = /^([a-z][a-z0-9_]*)\n([\s\S]+)$/.exec(raw);
    if (legacyLead) note = legacyLead[2].trim();
  }
  return {
    reason: label || undefined,
    additionalContext:
      note && (!label || note.toLowerCase() !== label.toLowerCase())
        ? note
        : undefined,
  };
}

function resolveAuditEventReasons(
  matchedCe: Record<string, any> | undefined,
  eventName: string,
  newD: Record<string, any>,
  reasons: Map<string, string>,
): { reason?: string; additionalContext?: string } {
  const changeReasons = splitChangeReason(
    matchedCe?.reason_id,
    matchedCe?.reason_note,
    reasons,
  );
  if (changeReasons.reason || changeReasons.additionalContext) {
    return changeReasons;
  }
  if (eventName === "Paused") {
    return splitPauseReason(newD.pause_reason, newD.pause_notes);
  }
  return {};
}

function intervalsOverlap(
  aStart: string,
  aEnd: string,
  bStart: string,
  bEnd: string,
): boolean {
  const s1 = minuteOfDay(aStart);
  const e1 = minuteOfDay(aEnd);
  const s2 = minuteOfDay(bStart);
  const e2 = minuteOfDay(bEnd);
  if (
    !Number.isFinite(s1) ||
    !Number.isFinite(e1) ||
    !Number.isFinite(s2) ||
    !Number.isFinite(e2)
  ) {
    return false;
  }
  return s1 < e2 && s2 < e1;
}

function blockTimeWindow(block: Record<string, any> | null | undefined) {
  if (!block) return { start: "00:00", end: "24:00" };
  const allDay =
    block.all_day === true ||
    block.all_day === "true" ||
    block.range_all_day === true ||
    block.range_all_day === "true";
  const start = hhmm(
    block.booked_start_time || block.start_time || block.range_start_time,
  );
  const end = hhmm(
    block.booked_end_time || block.end_time || block.range_end_time,
  );
  if (allDay || !start || !end) return { start: "00:00", end: "24:00" };
  return { start, end };
}

function blockMatchesDate(
  block: Record<string, any> | null | undefined,
  dateIso: string,
): boolean {
  if (!block || !dateIso) return false;
  if (block.booked_date === dateIso || block.date === dateIso) return true;
  if (
    block.start_date &&
    block.end_date &&
    dateIso >= String(block.start_date) &&
    dateIso <= String(block.end_date)
  ) {
    return true;
  }
  const d = new Date(`${dateIso}T12:00:00+05:30`);
  if (Number.isNaN(d.getTime())) return false;
  const dow = new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    timeZone: "Asia/Kolkata",
  })
    .format(d)
    .toLowerCase();
  if (
    typeof block.day_of_week === "string" &&
    block.day_of_week.trim().toLowerCase() === dow
  ) {
    return true;
  }
  if (
    Array.isArray(block.days_of_week) &&
    block.days_of_week.some(
      (item: unknown) => String(item).trim().toLowerCase() === dow,
    )
  ) {
    return true;
  }
  return false;
}

let cachedLookups: Promise<LookupMaps> | null = null;

export async function fetchLookupMaps(): Promise<LookupMaps> {
  if (cachedLookups) return cachedLookups;
  cachedLookups = (async () => {
    const [instrRes, kamRes, kamLinkRes, courseRes, reasonRes] =
      await Promise.all([
        supabase.from("Instructor").select("id_instructor, name"),
        supabase.from("KAM").select("id, name"),
        supabase.from("kam_instructor").select("kam_id, instructor_id"),
        supabase.from("Courses").select("id, name, total_lessons, price"),
        supabase.from("cancel_reasons").select("id, display_name"),
      ]);

    const instructors = new Map<string, string>();
    for (const row of instrRes.data ?? []) {
      instructors.set(row.id_instructor, row.name || "Unnamed instructor");
    }

    const kamNames = new Map<string, string>();
    for (const row of kamRes.data ?? []) {
      kamNames.set(row.id, row.name || "KAM");
    }

    const kamsByInstructor = new Map<string, string>();
    for (const row of kamLinkRes.data ?? []) {
      const name = kamNames.get(row.kam_id);
      if (name) kamsByInstructor.set(row.instructor_id, name);
    }

    const courses = new Map<
      string,
      { name: string; totalLessons: number; price: number }
    >();
    for (const row of courseRes.data ?? []) {
      courses.set(row.id, {
        name: formatCourseTitle(row.name),
        totalLessons: Number(row.total_lessons ?? 0),
        price: Number(row.price ?? 0),
      });
    }

    const reasons = new Map<string, string>();
    for (const row of reasonRes.data ?? []) {
      reasons.set(row.id, row.display_name);
    }

    return { instructors, kamsByInstructor, courses, reasons };
  })();
  return cachedLookups;
}

export async function searchLiveCustomers(
  query: string,
): Promise<LiveCustomer[]> {
  const q = query.trim();
  if (!q) return [];
  const digits = digitsOnly(q);
  const isNumericQuery = /^[\d\s+()-]+$/.test(q);
  const results = new Map<string, LiveCustomer>();
  const learnerByPhone10 = new Map<string, LiveCustomer>();

  const registerLearner = (row: any) => {
    const cust: LiveCustomer = {
      id: row.id,
      name: row.name || "Unnamed customer",
      phone: row.phone || "",
      pickUpLocation: row.pick_up_location || undefined,
    };
    results.set(row.id, cust);
    const p10 = digitsOnly(row.phone).slice(-10);
    if (p10.length >= 10) learnerByPhone10.set(p10, cust);
  };

  let learnerQuery = supabase
    .from("Learner")
    .select("id, name, phone, pick_up_location")
    .limit(25);

  if (isNumericQuery && digits.length >= 3) {
    const tail = digits.slice(-10);
    learnerQuery = learnerQuery.ilike("phone", `%${tail}%`);
  } else if (digits.length >= 3) {
    const tail = digits.slice(-10);
    learnerQuery = learnerQuery.or(
      `name.ilike.%${q}%,phone.ilike.%${tail}%`,
    );
  } else {
    learnerQuery = learnerQuery.ilike("name", `%${q}%`);
  }

  const { data: learners, error } = await learnerQuery;
  if (error) throw error;

  for (const row of learners ?? []) {
    registerLearner(row);
  }

  // Also check unlinked tentative holds (Schedule.learner_id IS NULL):
  // - If a hold belongs to an existing Learner (via tentative_details.phone or enrollment_id),
  //   surface that real Learner once instead of creating a duplicate "(Unlinked hold)" option.
  let holdQuery = sb
    .from("Schedule")
    .select("id, tentative_details, leadName")
    .eq("isTentative", true)
    .is("learner_id", null)
    .order("created_at", { ascending: false })
    .limit(500);

  if (isNumericQuery && digits.length >= 3) {
    holdQuery = holdQuery.ilike(
      "tentative_details->>phone",
      `%${digits.slice(-10)}%`,
    );
  } else if (!isNumericQuery) {
    const safeQ = q.replace(/[%_]/g, "\\$&");
    holdQuery = holdQuery.ilike("tentative_details->>name", `%${safeQ}%`);
  }

  const { data: unlinkedHolds } = await holdQuery;

  const matchedHolds: Array<{
    holdName: string;
    holdPhone: string;
    holdPhone10: string;
    enrId: string;
    learnerId: string;
  }> = [];

  for (const hold of unlinkedHolds ?? []) {
    const td = (hold.tentative_details ?? {}) as Record<string, any>;
    const holdName = String(td.name || hold.leadName || "").trim();
    const holdPhone = String(td.phone || "").trim();
    const holdDigits = digitsOnly(holdPhone);
    const holdPhone10 = holdDigits.length >= 10 ? holdDigits.slice(-10) : holdDigits;
    const matched =
      (digits.length >= 3 && holdDigits.includes(digits.slice(-10))) ||
      (!isNumericQuery &&
        holdName.toLowerCase().includes(q.toLowerCase()));
    if (!matched) continue;
    matchedHolds.push({
      holdName,
      holdPhone,
      holdPhone10,
      enrId: typeof td.enrollment_id === "string" ? td.enrollment_id.trim() : "",
      learnerId: typeof td.learner_id === "string" ? td.learner_id.trim() : "",
    });
  }

  // Resolve any matched unlinked holds against real Learner rows (by enrollment_id, learner_id, or 10-digit phone)
  const extraEnrIds = [
    ...new Set(matchedHolds.map((h) => h.enrId).filter(Boolean)),
  ];
  const resolvedEnrIds = new Set<string>();
  const extraPhones10 = [
    ...new Set(
      matchedHolds
        .map((h) => h.holdPhone10)
        .filter((p) => p.length >= 10 && !learnerByPhone10.has(p)),
    ),
  ];

  const extraLearnerIds = new Set<string>(
    matchedHolds
      .map((h) => h.learnerId)
      .filter((id) => /^[0-9a-f-]{36}$/i.test(id) && !results.has(id)),
  );
  if (extraEnrIds.length > 0) {
    const { data: enrRows } = await sb
      .from("enrollment")
      .select("id, learner_id")
      .in("id", extraEnrIds);
    for (const er of enrRows ?? []) {
      if (er.learner_id) {
        resolvedEnrIds.add(String(er.id));
        if (!results.has(er.learner_id)) extraLearnerIds.add(String(er.learner_id));
      }
    }
  }

  if (extraLearnerIds.size > 0) {
    const { data: extraById } = await supabase
      .from("Learner")
      .select("id, name, phone, pick_up_location")
      .in("id", [...extraLearnerIds]);
    for (const row of extraById ?? []) registerLearner(row);
  }

  if (extraPhones10.length > 0) {
    const phoneOr = extraPhones10
      .slice(0, 20)
      .map((p) => `phone.ilike.%${p}`)
      .join(",");
    const { data: extraByPhone } = await supabase
      .from("Learner")
      .select("id, name, phone, pick_up_location")
      .or(phoneOr);
    for (const row of extraByPhone ?? []) registerLearner(row);
  }

  const learnerCountByExactName = new Map<string, number>();
  for (const cust of results.values()) {
    const clean = cust.name.trim().toLowerCase();
    if (clean) {
      learnerCountByExactName.set(
        clean,
        (learnerCountByExactName.get(clean) ?? 0) + 1,
      );
    }
  }

  for (const h of matchedHolds) {
    if (
      (h.learnerId && results.has(h.learnerId)) ||
      (h.holdPhone10.length >= 10 && learnerByPhone10.has(h.holdPhone10)) ||
      (h.enrId && resolvedEnrIds.has(h.enrId)) ||
      (!h.holdPhone10 &&
        !h.enrId &&
        !h.learnerId &&
        learnerCountByExactName.get(h.holdName.toLowerCase()) === 1)
    ) {
      continue;
    }
    const key = h.holdPhone10
      ? `unlinked:phone:${h.holdPhone10}`
      : `unlinked:name:${h.holdName.toLowerCase()}`;
    if (!results.has(key)) {
      results.set(key, {
        id: key,
        name: h.holdName ? `${h.holdName} (Unlinked hold)` : "Unlinked hold",
        phone: h.holdPhone,
        unlinkedHoldKey: { phone: h.holdPhone10, name: h.holdName },
      });
    }
  }

  return [...results.values()];
}

function auditRowEventName(
  row: Record<string, any>,
): { event: string; slotMoved: boolean; instrChanged: boolean } {
  const action = String(row.action ?? "").toLowerCase();
  const oldD = (row.old_data ?? {}) as Record<string, any>;
  const newD = (row.new_data ?? {}) as Record<string, any>;
  const wasTentative = isTentativeFlag(oldD.isTentative);
  const isTentative = isTentativeFlag(newD.isTentative);

  if (action === "insert") {
    return {
      event: isTentative ? "Held" : "Confirmed",
      slotMoved: false,
      instrChanged: false,
    };
  }
  if (action === "delete") {
    return {
      event: wasTentative ? "Hold removed" : "Deleted",
      slotMoved: false,
      instrChanged: false,
    };
  }

  const slotMoved =
    oldD.date !== newD.date ||
    hhmm(oldD.start_time) !== hhmm(newD.start_time) ||
    hhmm(oldD.end_time) !== hhmm(newD.end_time);
  const instrChanged = oldD.instructor_id !== newD.instructor_id;

  if (wasTentative && !isTentative) {
    return { event: "Confirmed", slotMoved, instrChanged };
  }

  if (oldD.status !== newD.status) {
    const nextStatus = String(newD.status ?? "").toLowerCase();
    const prevStatus = String(oldD.status ?? "").toLowerCase();
    if (nextStatus === "paused")
      return { event: "Paused", slotMoved, instrChanged };
    if (prevStatus === "paused" && nextStatus === "booked" && !slotMoved && !instrChanged)
      return { event: "Resumed", slotMoved: false, instrChanged: false };
    if (nextStatus === "ongoing")
      return { event: "Started", slotMoved: false, instrChanged: false };
    if (nextStatus === "completed")
      return { event: "Completed", slotMoved: false, instrChanged: false };
    if (nextStatus === "cancelled")
      return { event: "Cancelled", slotMoved: false, instrChanged: false };
    if (nextStatus === "missed")
      return { event: "Missed", slotMoved: false, instrChanged: false };
    if (nextStatus === "no-show")
      return { event: "No-show", slotMoved: false, instrChanged: false };
    if (nextStatus === "reschedule_requested")
      return { event: "Reschedule requested", slotMoved: false, instrChanged: false };
  }

  if (isTentative) {
    return { event: "Hold changed", slotMoved, instrChanged };
  }

  if (slotMoved && instrChanged) {
    return {
      event: "Slot and instructor changed",
      slotMoved: true,
      instrChanged: true,
    };
  }
  if (instrChanged)
    return { event: "Instructor changed", slotMoved: false, instrChanged: true };
  if (slotMoved)
    return { event: "Rescheduled", slotMoved: true, instrChanged: false };

  return { event: "Updated", slotMoved: false, instrChanged: false };
}

function expectedChangeEventKind(eventName: string): string | null {
  switch (eventName) {
    case "Rescheduled":
      return "reschedule";
    case "Instructor changed":
      return "reassignment";
    case "Slot and instructor changed":
      return "reassignment_reschedule";
    case "Missed":
      return "outcome";
    default:
      return null;
  }
}

function findMatchingChangeEvent(
  candidates: any[],
  usedIds: Set<string>,
  auditChangedAt: string,
  eventName: string,
) {
  const kind = expectedChangeEventKind(eventName);
  if (!kind) return undefined;
  const tAudit = new Date(auditChangedAt).getTime();
  return candidates.find((ce) => {
    if (usedIds.has(ce.id) || ce.event_kind !== kind) return false;
    const tCe = new Date(ce.occurred_at).getTime();
    return Math.abs(tAudit - tCe) <= 60_000;
  });
}

function isCalendarEligibleEvent(eventName: string): boolean {
  return [
    "Held",
    "Hold changed",
    "Confirmed",
    "Rescheduled",
    "Instructor changed",
    "Slot and instructor changed",
  ].includes(eventName);
}

function describeEnrollmentCourse(
  e: any,
  courses: LookupMaps["courses"],
  nonTopupCourseNames: string[] = [],
): {
  name: string;
  bought: number;
  isTopup: boolean;
  isDemo: boolean;
  isCustom: boolean;
  isRtoOnly: boolean;
} {
  const course = e.course_id ? courses.get(e.course_id) : undefined;
  const progressType = String(e.progress?.type ?? "").toLowerCase();
  const isTopup = progressType === "topup";
  const isDemo =
    progressType === "demo" || !!course?.name?.toLowerCase().includes("demo");
  const isCustom = progressType === "custom";
  const isRtoOnly = e.case_type === "rto_only";

  const bought = isTopup
    ? Number(e.progress?.total_hours ?? 0)
    : isDemo
      ? Number(course?.totalLessons ?? e.progress?.total_hours ?? 1) || 1
      : isCustom
        ? Number(e.progress?.total_hours ?? 0)
        : isRtoOnly
          ? 0
          : Number(course?.totalLessons || e.progress?.total_hours || 0);

  let name = course?.name || "Course";
  if (isTopup) {
    name =
      nonTopupCourseNames.length === 1
        ? `Top-up (${nonTopupCourseNames[0]})`
        : "Top-up";
  } else if (isDemo) {
    name = "Demo";
  } else if (isCustom) {
    const mods = Array.isArray(e.progress?.selected_modules)
      ? e.progress.selected_modules
          .map((m: any) =>
            typeof m === "string" ? m : m?.name || m?.label || "",
          )
          .filter(Boolean)
      : [];
    name =
      mods.length > 0
        ? `Custom (${mods.slice(0, 2).join(", ")}${mods.length > 2 ? ` +${mods.length - 2}` : ""})`
        : "Custom";
  } else if (isRtoOnly) {
    name = "RTO";
  }

  return { name, bought, isTopup, isDemo, isCustom, isRtoOnly };
}

function resolveAuditEventActor(
  row: Record<string, any>,
  eventName: string,
  rowTd: Record<string, any>,
): Person | undefined {
  const fromRow = makePerson(row.actor_name, row.actor_role);
  if (fromRow) return fromRow;
  if (eventName !== "Held") return undefined;

  const creatorName =
    typeof rowTd.created_by_name === "string"
      ? rowTd.created_by_name.trim()
      : "";
  const creatorRole =
    typeof rowTd.created_by_role === "string"
      ? rowTd.created_by_role.trim()
      : "";
  if (creatorName) {
    return makePerson(creatorName, creatorRole || "ops");
  }

  const salesName =
    typeof rowTd.sales_agent === "string" && rowTd.sales_agent.trim()
      ? rowTd.sales_agent.trim()
      : typeof rowTd.leadName === "string"
        ? rowTd.leadName.trim()
        : "";
  return salesName ? makePerson(salesName, "sales") : undefined;
}

function resolveAuditEventSource(
  row: Record<string, any>,
  matchedCe: Record<string, any> | undefined,
  eventName: string,
  rowTd: Record<string, any>,
): string | undefined {
  if (matchedCe?.source) return formatSourceScreen(matchedCe.source);
  if (
    eventName === "Held" &&
    typeof rowTd.created_by_source === "string" &&
    rowTd.created_by_source.trim()
  ) {
    return formatSourceScreen(rowTd.created_by_source);
  }
  return formatSourceScreen(row.source);
}

function buildHoldFilters(
  p10: string,
  enrIds: string[],
  learnerId?: string,
) {
  const scheduleOr: string[] = [];
  const auditOr: string[] = [];
  if (p10.length >= 10) {
    scheduleOr.push(`tentative_details->>phone.ilike.*${p10}*`);
    auditOr.push(`new_data->tentative_details->>phone.ilike.*${p10}*`);
    auditOr.push(`old_data->tentative_details->>phone.ilike.*${p10}*`);
  }
  const cleanEnrIds = enrIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (cleanEnrIds.length > 0) {
    const inList = `(${cleanEnrIds.join(",")})`;
    scheduleOr.push(`tentative_details->>enrollment_id.in.${inList}`);
    scheduleOr.push(`enrollment_id.in.${inList}`);
    auditOr.push(`new_data->tentative_details->>enrollment_id.in.${inList}`);
    auditOr.push(`old_data->tentative_details->>enrollment_id.in.${inList}`);
    auditOr.push(`new_data->>enrollment_id.in.${inList}`);
    auditOr.push(`old_data->>enrollment_id.in.${inList}`);
  }
  if (learnerId && /^[0-9a-f-]{36}$/i.test(learnerId)) {
    scheduleOr.push(`tentative_details->>learner_id.eq.${learnerId}`);
    auditOr.push(`new_data->tentative_details->>learner_id.eq.${learnerId}`);
    auditOr.push(`old_data->tentative_details->>learner_id.eq.${learnerId}`);
  }
  return { scheduleOr, auditOr };
}

export async function loadLiveCustomerHistory(
  customer: LiveCustomer,
): Promise<HistoryData> {
  const lookups = await fetchLookupMaps();
  const isUnlinkedOnly = customer.id.startsWith("unlinked:");

  let enrollments: any[] = [];
  let payments: any[] = [];
  let schedules: any[] = [];
  let changeEvents: any[] = [];
  let reschedReqs: any[] = [];
  let auditRows: any[] = [];

  if (!isUnlinkedOnly) {
    const [enrRes, payRes, schRes, ceRes, rrRes, audNewRes, audOldRes] =
      await Promise.all([
        sb
          .from("enrollment")
          .select("*")
          .eq("learner_id", customer.id)
          .order("created_at", { ascending: true }),
        sb
          .from("payment")
          .select("*")
          .eq("learner_id", customer.id)
          .order("created_at", { ascending: true }),
        sb
          .from("Schedule")
          .select("*, Lesson(id, number)")
          .eq("learner_id", customer.id)
          .order("date", { ascending: true })
          .order("start_time", { ascending: true }),
        sb
          .from("schedule_change_event")
          .select("*")
          .eq("learner_id", customer.id)
          .order("occurred_at", { ascending: true })
          .then((r: any) => (r.error ? { data: [] } : r)),
        sb
          .from("reschedule_requests")
          .select("*")
          .eq("learner_id", customer.id)
          .order("created_at", { ascending: true })
          .then((r: any) => (r.error ? { data: [] } : r)),
        sb
          .from("schedule_audit_log")
          .select("*")
          .eq("new_data->>learner_id", customer.id)
          .order("changed_at", { ascending: true })
          .then((r: any) => (r.error ? { data: [] } : r)),
        sb
          .from("schedule_audit_log")
          .select("*")
          .eq("old_data->>learner_id", customer.id)
          .order("changed_at", { ascending: true })
          .then((r: any) => (r.error ? { data: [] } : r)),
      ]);

    enrollments = enrRes.data ?? [];
    payments = payRes.data ?? [];
    schedules = schRes.data ?? [];
    changeEvents = ceRes.data ?? [];
    reschedReqs = rrRes.data ?? [];

    // Also fetch Sales Dashboard / Instructor Management tentative holds where
    // Schedule.learner_id is NULL (linked via tentative_details.enrollment_id,
    // tentative_details.learner_id, phone, or phoneless exact-name fallback),
    // plus their schedule_audit_log rows so active & deleted holds both appear.
    const enrIds = enrollments.map((e) => String(e.id)).filter(Boolean);
    const p10 = digitsOnly(customer.phone).slice(-10);
    const { scheduleOr, auditOr } = buildHoldFilters(p10, enrIds, customer.id);
    const cleanName = customer.name.trim();
    const safeNamePattern = cleanName.replace(/[%_]/g, "\\$&");

    const isPhonelessNameMatch = (td: Record<string, any> | undefined) => {
      if (!td) return false;
      const tdPhone = String(td.phone ?? "").trim();
      const tdLid = String(td.learner_id ?? "").trim();
      const tdEnr = String(td.enrollment_id ?? "").trim();
      if (tdPhone || tdLid || tdEnr) return false;
      return String(td.name ?? "").trim().toLowerCase() === cleanName.toLowerCase();
    };

    const [holdSchRes, holdAudRes, nameHoldSchRes, nameHoldAudNewRes, nameHoldAudOldRes] =
      await Promise.all([
        scheduleOr.length > 0
          ? sb
              .from("Schedule")
              .select("*, Lesson(id, number)")
              .is("learner_id", null)
              .or(scheduleOr.join(","))
              .order("date", { ascending: true })
              .order("start_time", { ascending: true })
              .then((r: any) => (r.error ? { data: [] } : r))
          : Promise.resolve({ data: [] }),
        auditOr.length > 0
          ? sb
              .from("schedule_audit_log")
              .select("*")
              .or(auditOr.join(","))
              .order("changed_at", { ascending: true })
              .then((r: any) => (r.error ? { data: [] } : r))
          : Promise.resolve({ data: [] }),
        cleanName.length >= 3
          ? sb
              .from("Schedule")
              .select("*, Lesson(id, number)")
              .is("learner_id", null)
              .eq("isTentative", true)
              .is("tentative_details->>phone", null)
              .ilike("tentative_details->>name", safeNamePattern)
              .then((r: any) => (r.error ? { data: [] } : r))
          : Promise.resolve({ data: [] }),
        cleanName.length >= 3
          ? sb
              .from("schedule_audit_log")
              .select("*")
              .is("new_data->>learner_id", null)
              .ilike("new_data->tentative_details->>name", safeNamePattern)
              .then((r: any) => (r.error ? { data: [] } : r))
          : Promise.resolve({ data: [] }),
        cleanName.length >= 3
          ? sb
              .from("schedule_audit_log")
              .select("*")
              .is("old_data->>learner_id", null)
              .ilike("old_data->tentative_details->>name", safeNamePattern)
              .then((r: any) => (r.error ? { data: [] } : r))
          : Promise.resolve({ data: [] }),
      ]);

    const matchingPhonelessSch = (nameHoldSchRes.data ?? []).filter((s: any) =>
      isPhonelessNameMatch(s.tentative_details),
    );
    const matchingPhonelessAud = [
      ...(nameHoldAudNewRes.data ?? []),
      ...(nameHoldAudOldRes.data ?? []),
    ].filter((r: any) =>
      isPhonelessNameMatch(
        r.new_data?.tentative_details ?? r.old_data?.tentative_details,
      ),
    );

    const mergedSched = new Map<number, any>();
    for (const s of [
      ...schedules,
      ...(holdSchRes.data ?? []),
      ...matchingPhonelessSch,
    ]) {
      const sid = Number(s.id);
      if (sid && !mergedSched.has(sid)) mergedSched.set(sid, s);
    }
    schedules = [...mergedSched.values()].sort((a, b) =>
      `${a.date || ""} ${a.start_time || ""}`.localeCompare(
        `${b.date || ""} ${b.start_time || ""}`,
      ),
    );

    const dedupAudit = new Map<string, any>();
    for (const row of [
      ...(audNewRes.data ?? []),
      ...(audOldRes.data ?? []),
      ...(holdAudRes.data ?? []),
      ...matchingPhonelessAud,
    ]) {
      dedupAudit.set(row.id, row);
    }
    auditRows = [...dedupAudit.values()].sort((a, b) =>
      String(a.changed_at).localeCompare(String(b.changed_at)),
    );
  } else {
    // Unlinked holds without learner_id — filter directly at DB level so holds beyond 1,000 rows are never cut off
    const targetDigits = customer.unlinkedHoldKey?.phone || "";
    const targetNameRaw = (customer.unlinkedHoldKey?.name || "").trim();
    const targetName = targetNameRaw.toLowerCase();
    const safeTargetPattern = targetNameRaw.replace(/[%_]/g, "\\$&");
    const { auditOr } = buildHoldFilters(targetDigits, []);

    const matchesUnlinkedRow = (td: Record<string, any> | undefined, leadName?: unknown) => {
      if (targetDigits) {
        return digitsOnly(td?.phone).endsWith(targetDigits);
      }
      const rowName = String(td?.name || leadName || "").trim().toLowerCase();
      return Boolean(targetName && rowName === targetName);
    };

    const [
      holdByPhoneRes,
      holdByNameRes,
      holdByLeadRes,
      holdAudRes,
      audByNameNewRes,
      audByNameOldRes,
    ] = await Promise.all([
      targetDigits
        ? sb
            .from("Schedule")
            .select("*, Lesson(id, number)")
            .eq("isTentative", true)
            .is("learner_id", null)
            .ilike("tentative_details->>phone", `%${targetDigits}%`)
            .order("date", { ascending: true })
            .then((r: any) => (r.error ? { data: [] } : r))
        : Promise.resolve({ data: [] }),
      !targetDigits && safeTargetPattern
        ? sb
            .from("Schedule")
            .select("*, Lesson(id, number)")
            .eq("isTentative", true)
            .is("learner_id", null)
            .ilike("tentative_details->>name", safeTargetPattern)
            .order("date", { ascending: true })
            .then((r: any) => (r.error ? { data: [] } : r))
        : Promise.resolve({ data: [] }),
      !targetDigits && safeTargetPattern
        ? sb
            .from("Schedule")
            .select("*, Lesson(id, number)")
            .eq("isTentative", true)
            .is("learner_id", null)
            .ilike("leadName", safeTargetPattern)
            .order("date", { ascending: true })
            .then((r: any) => (r.error ? { data: [] } : r))
        : Promise.resolve({ data: [] }),
      auditOr.length > 0
        ? sb
            .from("schedule_audit_log")
            .select("*")
            .or(auditOr.join(","))
            .order("changed_at", { ascending: true })
            .then((r: any) => (r.error ? { data: [] } : r))
        : Promise.resolve({ data: [] }),
      !targetDigits && safeTargetPattern
        ? sb
            .from("schedule_audit_log")
            .select("*")
            .is("new_data->>learner_id", null)
            .ilike("new_data->tentative_details->>name", safeTargetPattern)
            .order("changed_at", { ascending: true })
            .then((r: any) => (r.error ? { data: [] } : r))
        : Promise.resolve({ data: [] }),
      !targetDigits && safeTargetPattern
        ? sb
            .from("schedule_audit_log")
            .select("*")
            .is("old_data->>learner_id", null)
            .ilike("old_data->tentative_details->>name", safeTargetPattern)
            .order("changed_at", { ascending: true })
            .then((r: any) => (r.error ? { data: [] } : r))
        : Promise.resolve({ data: [] }),
    ]);

    const dedupHoldSched = new Map<number, any>();
    for (const h of [
      ...(holdByPhoneRes.data ?? []),
      ...(holdByNameRes.data ?? []),
      ...(holdByLeadRes.data ?? []),
    ]) {
      const td = (h.tentative_details ?? {}) as Record<string, any>;
      if (!matchesUnlinkedRow(td, h.leadName)) continue;
      const sid = Number(h.id);
      if (sid && !dedupHoldSched.has(sid)) dedupHoldSched.set(sid, h);
    }
    schedules = [...dedupHoldSched.values()].sort((a, b) =>
      `${a.date || ""} ${a.start_time || ""}`.localeCompare(
        `${b.date || ""} ${b.start_time || ""}`,
      ),
    );

    const dedupHoldAud = new Map<string, any>();
    for (const row of holdAudRes.data ?? []) {
      dedupHoldAud.set(row.id, row);
    }
    for (const row of [
      ...(audByNameNewRes.data ?? []),
      ...(audByNameOldRes.data ?? []),
    ]) {
      const td = (row.new_data?.tentative_details ??
        row.old_data?.tentative_details) as Record<string, any> | undefined;
      const lead = row.new_data?.leadName ?? row.old_data?.leadName;
      if (matchesUnlinkedRow(td, lead) && !String(td?.phone ?? "").trim()) {
        dedupHoldAud.set(row.id, row);
      }
    }
    auditRows = [...dedupHoldAud.values()].sort((a, b) =>
      String(a.changed_at).localeCompare(String(b.changed_at)),
    );
  }

  // Ensure we also load audit rows for any current schedule_id (e.g. a hold created before learner_id was assigned!)
  const currentScheduleIds = schedules.map((s) => Number(s.id)).filter(Boolean);
  if (currentScheduleIds.length > 0) {
    const [extraAud, noShowRes] = await Promise.all([
      sb
        .from("schedule_audit_log")
        .select("*")
        .in("schedule_id", currentScheduleIds)
        .order("changed_at", { ascending: true })
        .then((r: any) => (r.error ? { data: [] } : r)),
      sb
        .from("schedule_no_show")
        .select("*")
        .in("schedule_id", currentScheduleIds)
        .order("created_at", { ascending: true })
        .then((r: any) => (r.error ? { data: [] } : r)),
    ]);

    const merged = new Map<string, any>();
    for (const row of [...auditRows, ...(extraAud.data ?? [])]) {
      merged.set(row.id, row);
    }
    auditRows = [...merged.values()].sort((a, b) =>
      String(a.changed_at).localeCompare(String(b.changed_at)),
    );
    var noShowRows: any[] = noShowRes.data ?? [];
  } else {
    var noShowRows: any[] = [];
  }

  // Group payments by enrollment (handles both enrollment.payment_id and payment.enrollment_id + parent_payment_id)
  const completedPaymentsByEnr = new Map<string, number>();
  const totalAmountByEnr = new Map<string, number>();
  const paymentById = new Map<string, any>();
  for (const p of payments) paymentById.set(p.id, p);

  const enrollmentByPaymentId = new Map<string, string>();
  for (const e of enrollments) {
    if (e.payment_id) enrollmentByPaymentId.set(e.payment_id, e.id);
  }
  for (const p of payments) {
    let enrId: string | undefined =
      p.enrollment_id || enrollmentByPaymentId.get(p.id);
    if (!enrId && p.parent_payment_id) {
      const parent = paymentById.get(p.parent_payment_id);
      enrId = parent?.enrollment_id || (parent ? enrollmentByPaymentId.get(parent.id) : undefined);
    }
    if (!enrId) continue;
    if (p.total_amount && !totalAmountByEnr.has(enrId)) {
      totalAmountByEnr.set(enrId, Number(p.total_amount));
    }
    const payStatus = String(p.status ?? "").toLowerCase();
    if (payStatus === "completed" || payStatus === "upgraded") {
      completedPaymentsByEnr.set(
        enrId,
        (completedPaymentsByEnr.get(enrId) ?? 0) + Number(p.amount ?? 0),
      );
    }
  }

  const hasNonDemoCourse = enrollments.some((e) => {
    const info = describeEnrollmentCourse(e, lookups.courses);
    return !info.isTopup && !info.isDemo && !info.isRtoOnly && e.status !== "cancelled";
  });

  const nonTopupCourseNames = enrollments
    .filter((e) => e.progress?.type !== "topup" && e.course_id)
    .map((e) => lookups.courses.get(e.course_id)?.name)
    .filter((n): n is string => !!n && !n.toLowerCase().includes("demo"));

  const purchases: Purchase[] = enrollments.map((e) => {
    const course = e.course_id ? lookups.courses.get(e.course_id) : undefined;
    const info = describeEnrollmentCourse(e, lookups.courses, nonTopupCourseNames);
    const paid = completedPaymentsByEnr.get(e.id) ?? 0;
    const linkedPay = e.payment_id ? paymentById.get(e.payment_id) : undefined;
    const agreed = Number(
      e.amount ??
        totalAmountByEnr.get(e.id) ??
        course?.price ??
        paid,
    );

    const linkedHold = schedules.find(
      (s) =>
        (s.enrollment_id === e.id || s.tentative_details?.enrollment_id === e.id) &&
        typeof s.tentative_details?.sales_agent === "string" &&
        s.tentative_details.sales_agent.trim(),
    );

    const soldBy =
      makePerson(e.created_by_actor_name, e.created_by_actor_role) ??
      makePerson(linkedPay?.recorded_by, undefined) ??
      makePerson(linkedHold?.tentative_details?.sales_agent, "sales");

    return {
      id: e.id,
      customerId: customer.id,
      name: info.name,
      soldAt: e.created_at,
      soldBy,
      agreed,
      paid,
      bought: info.bought,
      excludedFromBought: info.isDemo && hasNonDemoCourse ? true : undefined,
    };
  });

  // Also surface standalone completed/upgraded Demo payment if there is no enrollment row for it
  const demoEnrollmentExists = purchases.some((p) => p.name === "Demo");
  if (!demoEnrollmentExists) {
    const demoPay = payments.find((p) => {
      const st = String(p.status ?? "").toLowerCase();
      return (
        p.payment_type === "demo" &&
        (st === "completed" || st === "upgraded")
      );
    });
    if (demoPay) {
      purchases.push({
        id: `demo-pay-${demoPay.id}`,
        customerId: customer.id,
        name: "Demo",
        soldAt: demoPay.created_at,
        soldBy: makePerson(demoPay.recorded_by, undefined),
        agreed: Number(demoPay.total_amount ?? demoPay.amount ?? 0),
        paid: Number(demoPay.amount ?? 0),
        bought: 1,
        excludedFromBought: hasNonDemoCourse ? true : undefined,
      });
    }
  }

  // Group audit rows and change events by schedule_id
  const auditBySchedule = new Map<number, any[]>();
  for (const row of auditRows) {
    const sid = Number(row.schedule_id);
    if (!sid) continue;
    auditBySchedule.set(sid, [...(auditBySchedule.get(sid) ?? []), row]);
  }
  const changeEventsBySchedule = new Map<number, any[]>();
  for (const ev of changeEvents) {
    const sid = Number(ev.schedule_id);
    if (!sid) continue;
    changeEventsBySchedule.set(sid, [
      ...(changeEventsBySchedule.get(sid) ?? []),
      ev,
    ]);
  }
  const noShowBySchedule = new Map<number, any[]>();
  for (const ns of noShowRows) {
    const sid = Number(ns.schedule_id);
    if (!sid) continue;
    noShowBySchedule.set(sid, [...(noShowBySchedule.get(sid) ?? []), ns]);
  }

  // Reconstruct deleted schedules from schedule_audit_log so "Deleted does not mean gone"
  const liveById = new Map<number, any>();
  for (const s of schedules) liveById.set(Number(s.id), s);

  const deletedEntries: any[] = [];
  for (const [sid, rows] of auditBySchedule.entries()) {
    if (liveById.has(sid)) continue;
    const last = rows[rows.length - 1];
    const snap = (last.old_data || last.new_data || {}) as Record<string, any>;
    deletedEntries.push({
      ...snap,
      id: sid,
      _deleted: true,
    });
  }

  const allScheduleItems = [...schedules, ...deletedEntries];
  const lessons: Lesson[] = [];
  const events: HistoryEvent[] = [];

  for (const s of allScheduleItems) {
    const sid = Number(s.id);
    const lessonId = `sched-${sid}`;
    const td = (s.tentative_details ?? {}) as Record<string, any>;
    const slot = slotFromRow(s, lookups.instructors);
    const currentInstrId = s.instructor_id ? String(s.instructor_id) : "";
    const kam = currentInstrId
      ? lookups.kamsByInstructor.get(currentInstrId)
      : undefined;
    const isTentative = isTentativeFlag(s.isTentative);
    const isDeleted = Boolean(s._deleted);
    const status = normalizeStatus(s.status, isTentative, isDeleted);

    // Resolve purchaseId (enrollment_id, tentative_details.enrollment_id, course_id, or single matching hold service)
    let purchaseId: string | undefined =
      s.enrollment_id ||
      (typeof td.enrollment_id === "string" && td.enrollment_id
        ? td.enrollment_id
        : undefined) ||
      undefined;
    if (!purchaseId && s.course_id) {
      const matching = enrollments.filter((e) => e.course_id === s.course_id);
      if (matching.length === 1) purchaseId = matching[0].id;
    } else if (!purchaseId && String(s.status).toLowerCase() === "topup") {
      const topups = enrollments.filter((e) => e.progress?.type === "topup");
      if (topups.length === 1) purchaseId = topups[0].id;
    } else if (!purchaseId && isTentative) {
      const rawHoldLabel = String(
        td.course_name || td.service_label || td.course || "",
      ).trim();
      if (rawHoldLabel) {
        const formatted = formatCourseTitle(rawHoldLabel).toLowerCase();
        const byLabel = purchases.filter(
          (p) =>
            p.name.toLowerCase() === formatted ||
            p.name.toLowerCase() === rawHoldLabel.toLowerCase(),
        );
        if (byLabel.length === 1) purchaseId = byLabel[0].id;
      }
      if (!purchaseId) {
        const activePurchases = purchases.filter((p) => !p.excludedFromBought);
        if (activePurchases.length === 1) purchaseId = activePurchases[0].id;
        else if (purchases.length === 1) purchaseId = purchases[0].id;
      }
    }
    const purchase = purchases.find((p) => p.id === purchaseId);
    const lessonNumRaw = s.Lesson?.number ?? s.lesson_number;
    const prefix = purchase?.name.startsWith("Top-up")
      ? "T"
      : purchase?.name === "Demo"
        ? "D"
        : "L";
    const lessonNum =
      lessonNumRaw != null
        ? `${prefix}${lessonNumRaw}`
        : isTentative
          ? undefined
          : undefined;

    const sAudit = auditBySchedule.get(sid) ?? [];
    const sChanges = changeEventsBySchedule.get(sid) ?? [];
    const sNoShows = noShowBySchedule.get(sid) ?? [];

    const hasInsertAudit = sAudit.some((r) => r.action === "insert");
    const isLegacy = !hasInsertAudit;

    const lessonEvents: HistoryEvent[] = [];
    const usedChangeIds = new Set<string>();

    for (const row of sAudit) {
      const info = auditRowEventName(row);
      const oldD = (row.old_data ?? {}) as Record<string, any>;
      const newD = (row.new_data ?? {}) as Record<string, any>;
      const before = row.action === "insert" ? undefined : slotFromRow(oldD, lookups.instructors);
      const after = row.action === "delete" ? undefined : slotFromRow(newD, lookups.instructors);
      const matchedCe =
        row.action === "update"
          ? findMatchingChangeEvent(sChanges, usedChangeIds, row.changed_at, info.event)
          : undefined;
      if (matchedCe) usedChangeIds.add(matchedCe.id);

      const { reason, additionalContext } = resolveAuditEventReasons(
        matchedCe,
        info.event,
        newD,
        lookups.reasons,
      );

      const targetData = row.action === "delete" ? oldD : newD;
      const targetSlot = after ?? before;
      const targetInstrId = targetData.instructor_id
        ? String(targetData.instructor_id)
        : undefined;

      const rowTd = (newD.tentative_details ??
        oldD.tentative_details ??
        td) as Record<string, any>;
      const actor = resolveAuditEventActor(row, info.event, rowTd);
      const source = resolveAuditEventSource(row, matchedCe, info.event, rowTd);

      lessonEvents.push({
        id: `audit-${row.id}`,
        lessonId,
        customerId: customer.id,
        purchaseId,
        operationId: matchedCe?.operation_id ?? undefined,
        at: row.changed_at,
        event: info.event,
        before,
        after,
        actor,
        source,
        askedBy: matchedCe
          ? mapAskedBy(
              pickInitiator(matchedCe.request_initiator, matchedCe.initiator),
              customer.name,
              before?.instructor,
            )
          : undefined,
        reason,
        additionalContext,
        causedBy: inferCausedBy(matchedCe, info.event, newD),
        calendarLookup:
          isCalendarEligibleEvent(info.event) &&
          targetInstrId &&
          targetSlot
            ? {
                instructorId: targetInstrId,
                instructorName: targetSlot.instructor,
                date: targetSlot.date,
                at: row.changed_at,
                inclusive: false,
                scheduleId: sid,
                startTime: targetSlot.start,
                endTime: targetSlot.end,
              }
            : undefined,
      });
    }

    // Add pre-audit schedule_change_event rows that weren't paired with schedule_audit_log
    for (const ce of sChanges) {
      if (usedChangeIds.has(ce.id)) continue;
      const before = slotFromRow(ce.previous_schedule, lookups.instructors);
      const after = slotFromRow(ce.new_schedule, lookups.instructors);
      const eventName =
        ce.event_kind === "reassignment_reschedule"
          ? "Slot and instructor changed"
          : ce.event_kind === "reassignment"
            ? "Instructor changed"
            : ce.event_kind === "reschedule"
              ? "Rescheduled"
              : ce.new_schedule?.status === "missed"
                ? "Missed"
                : "Updated";

      const targetInstrId =
        ce.new_instructor_id ||
        ce.new_schedule?.instructor_id ||
        ce.previous_instructor_id;

      lessonEvents.push({
        id: `sce-${ce.id}`,
        lessonId,
        customerId: customer.id,
        purchaseId,
        operationId: ce.operation_id ?? undefined,
        at: ce.occurred_at,
        event: eventName,
        before,
        after,
        actor: makePerson(undefined, ce.initiator),
        source: formatSourceScreen(ce.source),
        askedBy: mapAskedBy(
          pickInitiator(ce.request_initiator, ce.initiator),
          customer.name,
          before?.instructor,
        ),
        ...splitChangeReason(ce.reason_id, ce.reason_note, lookups.reasons),
        causedBy: mapCausedBy(ce.responsible_party),
        legacy: true,
        calendarLookup:
          isCalendarEligibleEvent(eventName) &&
          targetInstrId &&
          (after ?? before)
            ? {
                instructorId: String(targetInstrId),
                instructorName: (after ?? before)!.instructor,
                date: (after ?? before)!.date,
                at: ce.occurred_at,
                inclusive: false,
                scheduleId: sid,
                startTime: (after ?? before)!.start,
                endTime: (after ?? before)!.end,
              }
            : undefined,
      });
    }

    // Add legacy baseline events for classes created before schedule_audit_log activation
    if (isLegacy && s.created_at) {
      const legacyInstr = slot?.instructor || "Instructor";
      const legacyEventName = isTentative ? "Held" : "Confirmed";
      const legacyActor = resolveAuditEventActor({}, legacyEventName, td);
      const legacySourceRaw =
        (isTentative &&
        typeof td.created_by_source === "string" &&
        td.created_by_source.trim()
          ? td.created_by_source
          : s.created_by_source) || (isTentative ? "sales_dashboard" : undefined);
      lessonEvents.push({
        id: `legacy-init-${sid}`,
        lessonId,
        customerId: customer.id,
        purchaseId,
        operationId:
          typeof td.batch_id === "string" && td.batch_id
            ? td.batch_id
            : undefined,
        at: s.created_at,
        event: legacyEventName,
        after: slot,
        actor: legacyActor,
        source: formatSourceScreen(legacySourceRaw),
        legacy: true,
        calendarLookup:
          currentInstrId && slot
            ? {
                instructorId: currentInstrId,
                instructorName: legacyInstr,
                date: slot.date,
                at: s.created_at,
                inclusive: false,
                scheduleId: sid,
                startTime: slot.start,
                endTime: slot.end,
              }
            : undefined,
      });

      if (s.started_at && !sAudit.some((r) => auditRowEventName(r).event === "Started")) {
        lessonEvents.push({
          id: `legacy-start-${sid}`,
          lessonId,
          customerId: customer.id,
          purchaseId,
          at: s.started_at,
          event: "Started",
          after: slot,
          actor: slot ? { name: slot.instructor, team: "Instructor" } : undefined,
          source: "Instructor app",
          legacy: true,
        });
      }
      if (s.ended_at && !sAudit.some((r) => auditRowEventName(r).event === "Completed")) {
        lessonEvents.push({
          id: `legacy-end-${sid}`,
          lessonId,
          customerId: customer.id,
          purchaseId,
          at: s.ended_at,
          event: "Completed",
          after: slot,
          actor: slot ? { name: slot.instructor, team: "Instructor" } : undefined,
          source: "Instructor app",
          legacy: true,
        });
      }
      if (status === "paused" && !sAudit.some((r) => auditRowEventName(r).event === "Paused")) {
        const pReason = splitPauseReason(s.pause_reason, s.pause_notes);
        if (pReason.reason || pReason.additionalContext) {
          lessonEvents.push({
            id: `legacy-pause-${sid}`,
            lessonId,
            customerId: customer.id,
            purchaseId,
            at: s.created_at,
            event: "Paused",
            after: slot,
            ...pReason,
            causedBy: s.pause_reason?.toLowerCase() === "payment" ? "Customer" : undefined,
            legacy: true,
          });
        }
      }
    }

    // Add no-show reports
    for (const ns of sNoShows) {
      lessonEvents.push({
        id: `noshow-${ns.id}`,
        lessonId,
        customerId: customer.id,
        purchaseId,
        at: ns.created_at || s.created_at,
        event: "No-show",
        after: slot,
        actor: makePerson(ns.reported_by, undefined),
        reason: ns.resolution || ns.note || undefined,
        additionalContext:
          ns.resolution && ns.note && ns.resolution !== ns.note
            ? ns.note
            : undefined,
        causedBy: mapCausedBy(ns.no_show_party),
      });
    }

    // Add reschedule requests tied to this schedule
    for (const rr of reschedReqs) {
      const origIds: number[] = Array.isArray(rr.original_schedule_ids)
        ? rr.original_schedule_ids.map(Number)
        : [];
      if (!origIds.includes(sid)) continue;
      lessonEvents.push({
        id: `req-${rr.id}-${sid}`,
        lessonId,
        customerId: customer.id,
        purchaseId,
        at: rr.created_at || s.created_at,
        event: "Reschedule requested",
        after: slot,
        askedBy: mapAskedBy(rr.initiator, customer.name, slot?.instructor),
        causedBy: mapCausedBy(rr.initiator),
        source: rr.initiator === "learner" ? "Customer app" : "Schedule Management",
      });
    }

    lessonEvents.sort((a, b) => a.at.localeCompare(b.at));

    const heldEv = lessonEvents.find((e) => e.event === "Held");
    const confirmedEv = lessonEvents.find((e) => e.event === "Confirmed");
    const rawHoldCourseLabel = String(
      td.course_name || td.service_label || td.course || "",
    ).trim();
    const fallbackCourseName = !purchase
      ? (s.course_id ? lookups.courses.get(String(s.course_id))?.name : undefined) ||
        (rawHoldCourseLabel ? formatCourseTitle(rawHoldCourseLabel) : undefined)
      : undefined;

    lessons.push({
      id: lessonId,
      customerId: customer.id,
      purchaseId,
      courseName: fallbackCourseName,
      number: lessonNum,
      status,
      slot,
      kam,
      pickup:
        (typeof td.pickup_location === "string" && td.pickup_location) ||
        (typeof td.address === "string" && td.address) ||
        customer.pickUpLocation,
      heldBy: heldEv?.actor,
      heldSource: heldEv?.source,
      confirmedBy: confirmedEv?.actor,
      confirmedSource: confirmedEv?.source,
      neverHeld: !heldEv && !isTentative,
      legacy: isLegacy,
    });

    events.push(...lessonEvents);
  }

  return {
    customers: [
      {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
      },
    ],
    purchases,
    lessons,
    events,
  };
}

export async function loadLiveAllChanges(filters: {
  instructorName?: string;
  customerId?: string;
}): Promise<{
  events: HistoryEvent[];
  customers: Map<string, string>;
  purchaseLabels: Map<string, string>;
  lessonLabels: Map<string, string>;
}> {
  const lookups = await fetchLookupMaps();
  const instrEntry = filters.instructorName
    ? [...lookups.instructors.entries()].find(
        ([, name]) => name === filters.instructorName,
      )
    : undefined;
  const instrId = instrEntry?.[0];

  let auditOrParts: string[] = [];
  if (filters.customerId && !filters.customerId.startsWith("unlinked:")) {
    auditOrParts.push(
      `new_data->>learner_id.eq.${filters.customerId}`,
      `old_data->>learner_id.eq.${filters.customerId}`,
    );
    const [custRes, enrListRes] = await Promise.all([
      supabase
        .from("Learner")
        .select("phone")
        .eq("id", filters.customerId)
        .maybeSingle(),
      sb
        .from("enrollment")
        .select("id")
        .eq("learner_id", filters.customerId),
    ]);
    const custPhone10 = digitsOnly(custRes.data?.phone).slice(-10);
    const custEnrIds = (enrListRes.data ?? []).map((e: any) => String(e.id));
    const { auditOr } = buildHoldFilters(
      custPhone10,
      custEnrIds,
      filters.customerId,
    );
    auditOrParts.push(...auditOr);
  } else if (instrId) {
    auditOrParts.push(
      `new_data->>instructor_id.eq.${instrId}`,
      `old_data->>instructor_id.eq.${instrId}`,
    );
  }

  let auditQuery = sb
    .from("schedule_audit_log")
    .select("*")
    .order("changed_at", { ascending: false })
    .limit(120);
  if (auditOrParts.length > 0) {
    auditQuery = auditQuery.or(auditOrParts.join(","));
  }

  let ceQuery = sb
    .from("schedule_change_event")
    .select("*")
    .order("occurred_at", { ascending: false })
    .limit(120);
  if (filters.customerId && !filters.customerId.startsWith("unlinked:")) {
    ceQuery = ceQuery.eq("learner_id", filters.customerId);
  } else if (instrId) {
    ceQuery = ceQuery.or(
      `previous_instructor_id.eq.${instrId},new_instructor_id.eq.${instrId}`,
    );
  }

  // Grey blocks are only shown in All changes when no customer is searched (PRD §3.6)
  const blockPromise = !filters.customerId
    ? (() => {
        let q = sb
          .from("instructor_availability_audit_log")
          .select("*")
          .neq("source", "legacy_baseline")
          .order("changed_at", { ascending: false })
          .limit(60);
        if (instrId) q = q.eq("instructor_id", instrId);
        return q.then((r: any) => (r.error ? { data: [] } : r));
      })()
    : Promise.resolve({ data: [] });

  const [audRes, ceRes, blkRes] = await Promise.all([
    auditQuery.then((r: any) => (r.error ? { data: [] } : r)),
    ceQuery.then((r: any) => (r.error ? { data: [] } : r)),
    blockPromise,
  ]);

  const learnerIds = new Set<string>();
  const scheduleIds = new Set<number>();
  const events: HistoryEvent[] = [];
  const usedChangeIds = new Set<string>();
  const ceList = ceRes.data ?? [];
  const scheduleFallbackCourse = new Map<number, string>();
  const scheduleFallbackCourseName = new Map<number, string>();
  const scheduleFallbackEnrId = new Map<number, string>();
  const scheduleFallbackTentative = new Map<number, boolean>();
  const unlinkedNames = new Map<string, string>();
  const pendingHoldEnrKeys = new Map<string, string>();
  const pendingHoldPhoneKeys = new Map<string, string>();

  for (const row of audRes.data ?? []) {
    const info = auditRowEventName(row);
    const oldD = (row.old_data ?? {}) as Record<string, any>;
    const newD = (row.new_data ?? {}) as Record<string, any>;
    const sid = Number(row.schedule_id);
    if (sid) scheduleIds.add(sid);
    const courseId = String(newD.course_id || oldD.course_id || "");
    if (sid && courseId) scheduleFallbackCourse.set(sid, courseId);
    const isTent = isTentativeFlag(newD.isTentative ?? oldD.isTentative);
    if (sid && isTent) scheduleFallbackTentative.set(sid, true);

    const td = (newD.tentative_details ??
      oldD.tentative_details ??
      {}) as Record<string, any>;
    const rawHoldEnrId = String(
      newD.enrollment_id || oldD.enrollment_id || td.enrollment_id || "",
    ).trim();
    if (sid && /^[0-9a-f-]{36}$/i.test(rawHoldEnrId)) {
      scheduleFallbackEnrId.set(sid, rawHoldEnrId);
    }
    const rawHoldCourse = String(
      td.course_name || td.service_label || td.course || "",
    ).trim();
    if (sid && rawHoldCourse) {
      scheduleFallbackCourseName.set(sid, formatCourseTitle(rawHoldCourse));
    }

    const rawHoldLearnerId = String(
      newD.learner_id || oldD.learner_id || td.learner_id || "",
    ).trim();
    const lid = /^[0-9a-f-]{36}$/i.test(rawHoldLearnerId)
      ? rawHoldLearnerId
      : "";
    const holdName = String(
      td.name || newD.leadName || oldD.leadName || "",
    ).trim();
    const holdPhone10 = digitsOnly(td.phone).slice(-10);
    const customerKey =
      lid ||
      (/^[0-9a-f-]{36}$/i.test(rawHoldEnrId)
        ? `unlinked:enr:${rawHoldEnrId}`
        : holdPhone10.length >= 10
          ? `unlinked:phone:${holdPhone10}`
          : holdName
            ? `unlinked:sched:${sid}`
            : "");
    if (lid) learnerIds.add(lid);
    else if (customerKey) {
      if (holdName) unlinkedNames.set(customerKey, `${holdName} (Unlinked hold)`);
      if (/^[0-9a-f-]{36}$/i.test(rawHoldEnrId)) {
        pendingHoldEnrKeys.set(customerKey, rawHoldEnrId);
      } else if (holdPhone10.length >= 10) {
        pendingHoldPhoneKeys.set(customerKey, holdPhone10);
      }
    }

    const schedChanges = ceList.filter(
      (ce: any) => Number(ce.schedule_id) === sid,
    );
    const matchedCe =
      row.action === "update"
        ? findMatchingChangeEvent(schedChanges, usedChangeIds, row.changed_at, info.event)
        : undefined;
    if (matchedCe) usedChangeIds.add(matchedCe.id);

    const targetData = row.action === "delete" ? oldD : newD;
    const targetInstrId = targetData.instructor_id
      ? String(targetData.instructor_id)
      : undefined;
    const beforeSlot =
      row.action === "insert"
        ? undefined
        : slotFromRow(oldD, lookups.instructors);
    const afterSlot =
      row.action === "delete"
        ? undefined
        : slotFromRow(newD, lookups.instructors);
    const targetSlot = afterSlot ?? beforeSlot;

    const actor = resolveAuditEventActor(row, info.event, td);
    const source = resolveAuditEventSource(row, matchedCe, info.event, td);

    events.push({
      id: `all-aud-${row.id}`,
      lessonId: `sched-${row.schedule_id}`,
      customerId: customerKey || undefined,
      operationId: matchedCe?.operation_id ?? undefined,
      at: row.changed_at,
      event: info.event,
      before: beforeSlot,
      after: afterSlot,
      actor,
      source,
      ...resolveAuditEventReasons(matchedCe, info.event, newD, lookups.reasons),
      causedBy: inferCausedBy(matchedCe, info.event, newD),
      calendarLookup:
        isCalendarEligibleEvent(info.event) && targetInstrId && targetSlot
          ? {
              instructorId: targetInstrId,
              instructorName: targetSlot.instructor,
              date: targetSlot.date,
              at: row.changed_at,
              inclusive: false,
              scheduleId: sid,
              startTime: targetSlot.start,
              endTime: targetSlot.end,
            }
          : undefined,
    });
  }

  for (const ce of ceList) {
    if (usedChangeIds.has(ce.id)) continue;
    const sid = Number(ce.schedule_id);
    if (sid) scheduleIds.add(sid);
    if (ce.learner_id) learnerIds.add(ce.learner_id);
    const eventName =
      ce.event_kind === "reassignment_reschedule"
        ? "Slot and instructor changed"
        : ce.event_kind === "reassignment"
          ? "Instructor changed"
          : ce.event_kind === "reschedule"
            ? "Rescheduled"
            : ce.new_schedule?.status === "missed"
              ? "Missed"
              : "Updated";
    const beforeSlot = slotFromRow(ce.previous_schedule, lookups.instructors);
    const afterSlot = slotFromRow(ce.new_schedule, lookups.instructors);
    const targetSlot = afterSlot ?? beforeSlot;
    const targetInstrId =
      ce.new_instructor_id ||
      ce.new_schedule?.instructor_id ||
      ce.previous_instructor_id;
    events.push({
      id: `all-sce-${ce.id}`,
      lessonId: `sched-${ce.schedule_id}`,
      customerId: ce.learner_id || undefined,
      operationId: ce.operation_id ?? undefined,
      at: ce.occurred_at,
      event: eventName,
      before: beforeSlot,
      after: afterSlot,
      actor: makePerson(undefined, ce.initiator),
      source: formatSourceScreen(ce.source),
      ...splitChangeReason(ce.reason_id, ce.reason_note, lookups.reasons),
      causedBy: mapCausedBy(ce.responsible_party),
      legacy: true,
      calendarLookup:
        isCalendarEligibleEvent(eventName) && targetInstrId && targetSlot
          ? {
              instructorId: String(targetInstrId),
              instructorName: targetSlot.instructor,
              date: targetSlot.date,
              at: ce.occurred_at,
              inclusive: false,
              scheduleId: sid,
              startTime: targetSlot.start,
              endTime: targetSlot.end,
            }
          : undefined,
    });
  }

  for (const blk of blkRes.data ?? []) {
    const instrName =
      lookups.instructors.get(blk.instructor_id) || "Instructor";
    const dataObj = (blk.new_data || blk.old_data || {}) as Record<string, any>;
    const win = blockTimeWindow(dataObj);
    const dateStr = String(
      dataObj.booked_date || dataObj.date || dataObj.start_date || "",
    );
    const labelRange =
      dataObj.start_date && dataObj.end_date
        ? `${dataObj.start_date} to ${dataObj.end_date}`
        : dateStr || dataObj.day_of_week || "Recurring";
    events.push({
      id: `blk-${blk.id}`,
      at: blk.changed_at,
      event:
        blk.action === "delete"
          ? "Grey block removed"
          : blk.action === "update"
            ? "Grey block changed"
            : "Grey block added",
      slotLabel: `${labelRange} · ${win.start === "00:00" && win.end === "24:00" ? "all day" : `${win.start}–${win.end}`}`,
      after: {
        date: dateStr || blk.changed_at.slice(0, 10),
        start: win.start,
        end: win.end,
        instructor: instrName,
      },
      actor: makePerson(blk.actor_name, blk.actor_role),
      source: formatSourceScreen(blk.source) || "Leave Management",
      reason: blk.reason || dataObj.reason || undefined,
    });
  }

  const customers = new Map<string, string>(unlinkedNames);
  const purchaseLabels = new Map<string, string>();
  const lessonLabels = new Map<string, string>();

  const pendingPhoneValues = [...new Set(pendingHoldPhoneKeys.values())];
  const pendingEnrValues = [...new Set(pendingHoldEnrKeys.values())];

  const [learnerRes, schedRes, holdEnrRes, holdLearnerRes] = await Promise.all([
    learnerIds.size > 0
      ? supabase
          .from("Learner")
          .select("id, name")
          .in("id", [...learnerIds])
      : Promise.resolve({ data: [] }),
    scheduleIds.size > 0
      ? sb
          .from("Schedule")
          .select("id, isTentative, enrollment_id, course_id, status, tentative_details, Lesson(number)")
          .in("id", [...scheduleIds])
      : Promise.resolve({ data: [] }),
    pendingEnrValues.length > 0
      ? sb
          .from("enrollment")
          .select("id, learner_id")
          .in("id", pendingEnrValues)
      : Promise.resolve({ data: [] }),
    pendingPhoneValues.length > 0
      ? supabase
          .from("Learner")
          .select("id, name, phone")
          .or(
            pendingPhoneValues
              .slice(0, 25)
              .map((p) => `phone.ilike.%${p}`)
              .join(","),
          )
      : Promise.resolve({ data: [] }),
  ]);

  for (const l of learnerRes.data ?? []) {
    customers.set(l.id, l.name || "Customer");
  }

  // Resolve real Learner names for holds whose Schedule.learner_id is NULL
  const resolvedKeyToLearner = new Map<string, { id: string; name: string }>();
  const enrToLearnerId = new Map<string, string>();
  const extraLearnerIds = new Set<string>();
  for (const er of holdEnrRes.data ?? []) {
    if (er.learner_id) {
      enrToLearnerId.set(String(er.id), String(er.learner_id));
      if (!customers.has(er.learner_id)) extraLearnerIds.add(String(er.learner_id));
    }
  }
  if (extraLearnerIds.size > 0) {
    const { data: extraLearners } = await supabase
      .from("Learner")
      .select("id, name")
      .in("id", [...extraLearnerIds]);
    for (const l of extraLearners ?? []) {
      customers.set(l.id, l.name || "Customer");
    }
  }
  const phone10ToLearner = new Map<string, { id: string; name: string }>();
  for (const l of holdLearnerRes.data ?? []) {
    const p10 = digitsOnly(l.phone).slice(-10);
    if (p10.length >= 10) {
      phone10ToLearner.set(p10, { id: l.id, name: l.name || "Customer" });
    }
  }
  for (const [custKey, enrId] of pendingHoldEnrKeys.entries()) {
    const lid = enrToLearnerId.get(enrId);
    const name = lid ? customers.get(lid) : undefined;
    if (lid && name) resolvedKeyToLearner.set(custKey, { id: lid, name });
  }
  for (const [custKey, p10] of pendingHoldPhoneKeys.entries()) {
    const match = phone10ToLearner.get(p10);
    if (match) {
      resolvedKeyToLearner.set(custKey, match);
      customers.set(match.id, match.name);
    }
  }
  if (resolvedKeyToLearner.size > 0) {
    for (const ev of events) {
      if (ev.customerId) {
        const resolved = resolvedKeyToLearner.get(ev.customerId);
        if (resolved) ev.customerId = resolved.id;
      }
    }
  }

  const enrollmentIds = new Set<string>(scheduleFallbackEnrId.values());
  const schedMap = new Map<number, any>();
  for (const s of schedRes.data ?? []) {
    schedMap.set(Number(s.id), s);
    const eid = s.enrollment_id || s.tentative_details?.enrollment_id;
    if (eid) enrollmentIds.add(String(eid));
  }

  const enrCourseById = new Map<string, { courseName: string; isTopup: boolean }>();
  if (enrollmentIds.size > 0) {
    const { data: enrRows } = await sb
      .from("enrollment")
      .select("id, course_id, progress, case_type")
      .in("id", [...enrollmentIds]);
    for (const e of enrRows ?? []) {
      const info = describeEnrollmentCourse(e, lookups.courses);
      enrCourseById.set(String(e.id), {
        courseName: info.name,
        isTopup: info.isTopup,
      });
    }
  }

  for (const sid of scheduleIds) {
    const lessonKey = `sched-${sid}`;
    const s = schedMap.get(sid);
    const effectiveEnrId =
      s?.enrollment_id ||
      s?.tentative_details?.enrollment_id ||
      scheduleFallbackEnrId.get(sid);
    const enrInfo = effectiveEnrId
      ? enrCourseById.get(String(effectiveEnrId))
      : undefined;
    const fallbackCourseId = s?.course_id || scheduleFallbackCourse.get(sid);
    const fallbackCourse = fallbackCourseId
      ? lookups.courses.get(fallbackCourseId)
      : undefined;
    const holdCourseFallback =
      scheduleFallbackCourseName.get(sid) ||
      (s?.tentative_details?.course_name || s?.tentative_details?.service_label
        ? formatCourseTitle(
            s.tentative_details.course_name || s.tentative_details.service_label,
          )
        : undefined);
    const courseName =
      enrInfo?.courseName ||
      (fallbackCourse
        ? fallbackCourse.name.toLowerCase().includes("demo")
          ? "Demo"
          : fallbackCourse.name
        : holdCourseFallback);
    if (courseName) {
      purchaseLabels.set(lessonKey, courseName);
    }

    const numRaw = s?.Lesson?.number;
    const isTent =
      isTentativeFlag(s?.isTentative) || scheduleFallbackTentative.get(sid);
    if (numRaw != null) {
      const prefix = enrInfo?.isTopup
        ? "T"
        : courseName === "Demo"
          ? "D"
          : "L";
      lessonLabels.set(lessonKey, `${prefix}${numRaw}`);
    } else if (isTent) {
      lessonLabels.set(lessonKey, "Hold");
    }
  }

  for (const ev of events) {
    if (ev.lessonId && !ev.purchaseId && purchaseLabels.has(ev.lessonId)) {
      ev.purchaseId = ev.lessonId;
    }
  }

  events.sort((a, b) => b.at.localeCompare(a.at));
  return { events, customers, purchaseLabels, lessonLabels };
}

export async function loadLiveCalendarSnapshot(
  lookup: CalendarLookup,
): Promise<{ result: CalendarResult; blocks: CalendarBlock[]; note?: string }> {
  const [rpcRes, afterBlocksRes] = await Promise.all([
    sb.rpc("reconstruct_calendar_at_timestamp", {
      p_instructor_id: lookup.instructorId,
      p_date: lookup.date,
      p_cutoff_time: lookup.at,
      p_inclusive: Boolean(lookup.inclusive),
    }),
    sb
      .from("instructor_availability_audit_log")
      .select("*")
      .eq("instructor_id", lookup.instructorId)
      .in("action", ["create", "update"])
      .gt("changed_at", lookup.at)
      .order("changed_at", { ascending: true })
      .then((r: any) => (r.error ? { data: [] } : r)),
  ]);

  if (rpcRes.error) {
    return {
      result: "We can't confirm",
      blocks: [],
      note: rpcRes.error.message,
    };
  }

  const payload = rpcRes.data as Record<string, any>;
  const coverage = payload?.coverage ?? {};
  const status = String(coverage.status ?? "unavailable");
  const notes: string[] = Array.isArray(coverage.notes) ? coverage.notes : [];

  const blocks: CalendarBlock[] = [];
  let hasBlockedOverlap = false;
  let hasBookingOverlap = false;

  const targetStart = lookup.startTime || "00:00";
  const targetEnd = lookup.endTime || "24:00";

  for (const cls of payload?.classes ?? []) {
    if (lookup.scheduleId && Number(cls.schedule_id) === lookup.scheduleId) {
      // A class never conflicts with its own hold (PRD §3.5).
      continue;
    }
    const start = hhmm(cls.start_time);
    const end = hhmm(cls.end_time);
    if (!start || !end) continue;
    const isHold = isTentativeFlag(cls.isTentative) || cls.status === "hold";
    if (intervalsOverlap(targetStart, targetEnd, start, end)) {
      hasBookingOverlap = true;
    }
    blocks.push({
      id: `cls-${cls.schedule_id}`,
      label: isHold ? "Existing hold" : "Booked lesson",
      start,
      end,
      kind: isHold ? "hold" : "booked",
      addedAt: cls.last_changed_at,
      addedBy: makePerson(cls.actor_name, cls.actor_role),
    });
  }

  for (const blk of payload?.blocks ?? []) {
    const start = blk.all_day ? "00:00" : hhmm(blk.start_time) || "00:00";
    const end = blk.all_day ? "24:00" : hhmm(blk.end_time) || "24:00";
    if (intervalsOverlap(targetStart, targetEnd, start, end)) {
      hasBlockedOverlap = true;
    }
    blocks.push({
      id: `blk-${blk.availability_block_id}`,
      label: blk.reason || (blk.type === "leave" ? "Leave" : "Unavailable"),
      start,
      end,
      kind: "unavailable",
      addedAt: blk.last_changed_at,
      addedBy: makePerson(blk.actor_name, blk.actor_role),
      timing: blk.source === "legacy_baseline" ? undefined : "before",
    });
  }

  // Blocks added AFTER this event (shown below the timeline, not drawn on it)
  for (const row of afterBlocksRes.data ?? []) {
    const dataObj = (row.new_data ?? {}) as Record<string, any>;
    if (!blockMatchesDate(dataObj, lookup.date)) continue;
    const win = blockTimeWindow(dataObj);
    blocks.push({
      id: `after-blk-${row.id}`,
      label: row.reason || dataObj.reason || "Unavailable",
      start: win.start,
      end: win.end,
      kind: "unavailable",
      addedAt: row.changed_at,
      addedBy: makePerson(row.actor_name, row.actor_role),
      timing: "after",
    });
  }

  let result: CalendarResult = "Free";
  if (status === "unavailable" || status === "uncertain") {
    result = "We can't confirm";
  } else if (hasBlockedOverlap) {
    result = "Blocked";
  } else if (hasBookingOverlap) {
    result = "Double booked";
  }

  return {
    result,
    blocks,
    note: notes.length > 0 ? notes.join(". ") : undefined,
  };
}
