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
  if (deleted) return isTentative ? "hold removed" : "deleted";
  if (isTentative) return "hold";
  const s = (status ?? "").trim().toLowerCase();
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

function pauseReasonText(
  reason?: string | null,
  notes?: string | null,
): string | undefined {
  const r = reason?.trim();
  const n = notes?.trim();
  if (r?.toLowerCase() === "payment") {
    return n && n.toLowerCase() !== "payment"
      ? `Payment pending (${n})`
      : "Payment pending";
  }
  const label = r?.toLowerCase() === "other" ? "Other" : r;
  if (label && n && label.toLowerCase() !== n.toLowerCase()) {
    return `${label}: ${n}`;
  }
  return label || n || undefined;
}

function changeReasonText(
  reasonId: string | null | undefined,
  reasonNote: string | null | undefined,
  reasons: Map<string, string>,
): string | undefined {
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
  if (label && note && label.toLowerCase() !== note.toLowerCase()) {
    return `${label}: ${note}`;
  }
  return label || note || undefined;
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
    results.set(row.id, {
      id: row.id,
      name: row.name || "Unnamed customer",
      phone: row.phone || "",
      pickUpLocation: row.pick_up_location || undefined,
    });
  }

  // Also surface unlinked tentative holds (Schedule.learner_id IS NULL) matching the search
  const { data: unlinkedHolds } = await sb
    .from("Schedule")
    .select("id, tentative_details, leadName")
    .eq("isTentative", true)
    .is("learner_id", null)
    .order("created_at", { ascending: false })
    .limit(250);

  for (const hold of unlinkedHolds ?? []) {
    const td = (hold.tentative_details ?? {}) as Record<string, any>;
    const holdName = String(td.name || hold.leadName || "").trim();
    const holdPhone = String(td.phone || "").trim();
    const holdDigits = digitsOnly(holdPhone);
    const matched =
      (digits.length >= 3 && holdDigits.includes(digits.slice(-10))) ||
      (!isNumericQuery &&
        holdName.toLowerCase().includes(q.toLowerCase()));
    if (!matched) continue;
    const key = holdDigits
      ? `unlinked:phone:${holdDigits.slice(-10)}`
      : `unlinked:name:${holdName.toLowerCase()}`;
    if (!results.has(key)) {
      results.set(key, {
        id: key,
        name: holdName ? `${holdName} (Unlinked hold)` : "Unlinked hold",
        phone: holdPhone,
        unlinkedHoldKey: { phone: holdDigits.slice(-10), name: holdName },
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
  if (isTentative) {
    return { event: "Hold changed", slotMoved, instrChanged };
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

    const dedupAudit = new Map<string, any>();
    for (const row of [...(audNewRes.data ?? []), ...(audOldRes.data ?? [])]) {
      dedupAudit.set(row.id, row);
    }
    auditRows = [...dedupAudit.values()].sort((a, b) =>
      String(a.changed_at).localeCompare(String(b.changed_at)),
    );
  } else {
    // Unlinked holds without learner_id
    const { data: holdRows } = await sb
      .from("Schedule")
      .select("*, Lesson(id, number)")
      .eq("isTentative", true)
      .is("learner_id", null)
      .order("date", { ascending: true });
    const targetDigits = customer.unlinkedHoldKey?.phone || "";
    const targetName = (customer.unlinkedHoldKey?.name || "").toLowerCase();
    schedules = (holdRows ?? []).filter((h: any) => {
      const td = (h.tentative_details ?? {}) as Record<string, any>;
      if (targetDigits) return digitsOnly(td.phone).endsWith(targetDigits);
      return String(td.name || h.leadName || "").trim().toLowerCase() === targetName;
    });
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
    if (String(p.status ?? "").toLowerCase() === "completed") {
      completedPaymentsByEnr.set(
        enrId,
        (completedPaymentsByEnr.get(enrId) ?? 0) + Number(p.amount ?? 0),
      );
    }
  }

  const hasNonDemoCourse = enrollments.some((e) => {
    const course = e.course_id ? lookups.courses.get(e.course_id) : undefined;
    const isTopup = e.progress?.type === "topup";
    const isDemo = course?.name?.toLowerCase().includes("demo");
    return !isTopup && !isDemo && e.status !== "cancelled";
  });

  const nonTopupCourseNames = enrollments
    .filter((e) => e.progress?.type !== "topup" && e.course_id)
    .map((e) => lookups.courses.get(e.course_id)?.name)
    .filter((n): n is string => !!n && !n.toLowerCase().includes("demo"));

  const purchases: Purchase[] = enrollments.map((e) => {
    const course = e.course_id ? lookups.courses.get(e.course_id) : undefined;
    const isTopup = e.progress?.type === "topup";
    const isDemo = !!course?.name?.toLowerCase().includes("demo");
    const paid = completedPaymentsByEnr.get(e.id) ?? 0;
    const linkedPay = e.payment_id ? paymentById.get(e.payment_id) : undefined;
    const agreed = Number(
      e.amount ??
        totalAmountByEnr.get(e.id) ??
        course?.price ??
        paid,
    );
    const bought = isTopup
      ? Number(e.progress?.total_hours ?? 0)
      : Number(course?.totalLessons ?? 0);

    let name = course?.name || "Course";
    if (isTopup) {
      name =
        nonTopupCourseNames.length === 1
          ? `Top-up (${nonTopupCourseNames[0]})`
          : "Top-up";
    } else if (isDemo) {
      name = "Demo";
    }

    const soldBy =
      makePerson(e.created_by_actor_name, e.created_by_actor_role) ??
      makePerson(linkedPay?.recorded_by, undefined);

    return {
      id: e.id,
      customerId: customer.id,
      name,
      soldAt: e.created_at,
      soldBy,
      agreed,
      paid,
      bought,
      excludedFromBought: isDemo && hasNonDemoCourse ? true : undefined,
    };
  });

  // Also surface standalone completed Demo payment if there is no enrollment row for it
  const demoEnrollmentExists = purchases.some((p) => p.name === "Demo");
  if (!demoEnrollmentExists) {
    const demoPay = payments.find(
      (p) => p.payment_type === "demo" && p.status === "completed",
    );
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

    // Resolve purchaseId (enrollment_id first, else single matching course_id enrollment)
    let purchaseId: string | undefined = s.enrollment_id || undefined;
    if (!purchaseId && s.course_id) {
      const matching = enrollments.filter((e) => e.course_id === s.course_id);
      if (matching.length === 1) purchaseId = matching[0].id;
    } else if (!purchaseId && String(s.status).toLowerCase() === "topup") {
      const topups = enrollments.filter((e) => e.progress?.type === "topup");
      if (topups.length === 1) purchaseId = topups[0].id;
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

      const reason =
        changeReasonText(
          matchedCe?.reason_id,
          matchedCe?.reason_note,
          lookups.reasons,
        ) ||
        (info.event === "Paused"
          ? pauseReasonText(newD.pause_reason, newD.pause_notes)
          : undefined);

      const targetData = row.action === "delete" ? oldD : newD;
      const targetSlot = after ?? before;
      const targetInstrId = targetData.instructor_id
        ? String(targetData.instructor_id)
        : undefined;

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
        actor: makePerson(row.actor_name, row.actor_role),
        source: formatSourceScreen(matchedCe?.source || row.source),
        askedBy: matchedCe
          ? mapAskedBy(
              pickInitiator(matchedCe.request_initiator, matchedCe.initiator),
              customer.name,
              before?.instructor,
            )
          : undefined,
        reason,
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
        reason: changeReasonText(
          ce.reason_id,
          ce.reason_note,
          lookups.reasons,
        ),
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
      const salesAgentName =
        typeof td.sales_agent === "string" ? td.sales_agent.trim() : "";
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
        actor: salesAgentName
          ? { name: salesAgentName, team: "Sales" }
          : undefined,
        source: isTentative
          ? formatSourceScreen(s.created_by_source || "sales_dashboard")
          : formatSourceScreen(s.created_by_source),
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
        const pReason = pauseReasonText(s.pause_reason, s.pause_notes);
        if (pReason) {
          lessonEvents.push({
            id: `legacy-pause-${sid}`,
            lessonId,
            customerId: customer.id,
            purchaseId,
            at: s.created_at,
            event: "Paused",
            after: slot,
            reason: pReason,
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
        reason: ns.note || ns.resolution || undefined,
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

    lessons.push({
      id: lessonId,
      customerId: customer.id,
      purchaseId,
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

  let auditQuery = sb
    .from("schedule_audit_log")
    .select("*")
    .order("changed_at", { ascending: false })
    .limit(120);
  if (filters.customerId && !filters.customerId.startsWith("unlinked:")) {
    auditQuery = auditQuery.or(
      `new_data->>learner_id.eq.${filters.customerId},old_data->>learner_id.eq.${filters.customerId}`,
    );
  } else if (instrId) {
    auditQuery = auditQuery.or(
      `new_data->>instructor_id.eq.${instrId},old_data->>instructor_id.eq.${instrId}`,
    );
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
  const scheduleFallbackTentative = new Map<number, boolean>();
  const unlinkedNames = new Map<string, string>();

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

    const lid = String(newD.learner_id || oldD.learner_id || "");
    const holdName = String(
      newD.tentative_details?.name ||
        oldD.tentative_details?.name ||
        newD.leadName ||
        oldD.leadName ||
        "",
    ).trim();
    const customerKey = lid || (holdName ? `unlinked:sched:${sid}` : "");
    if (lid) learnerIds.add(lid);
    else if (customerKey && holdName) {
      unlinkedNames.set(customerKey, `${holdName} (Unlinked hold)`);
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

    events.push({
      id: `all-aud-${row.id}`,
      lessonId: `sched-${row.schedule_id}`,
      customerId: customerKey || undefined,
      operationId: matchedCe?.operation_id ?? undefined,
      at: row.changed_at,
      event: info.event,
      before: beforeSlot,
      after: afterSlot,
      actor: makePerson(row.actor_name, row.actor_role),
      source: formatSourceScreen(matchedCe?.source || row.source),
      reason:
        changeReasonText(
          matchedCe?.reason_id,
          matchedCe?.reason_note,
          lookups.reasons,
        ) ||
        (info.event === "Paused"
          ? pauseReasonText(newD.pause_reason, newD.pause_notes)
          : undefined),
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
      reason: changeReasonText(ce.reason_id, ce.reason_note, lookups.reasons),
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

  const [learnerRes, schedRes] = await Promise.all([
    learnerIds.size > 0
      ? supabase
          .from("Learner")
          .select("id, name")
          .in("id", [...learnerIds])
      : Promise.resolve({ data: [] }),
    scheduleIds.size > 0
      ? sb
          .from("Schedule")
          .select("id, isTentative, enrollment_id, course_id, status, Lesson(number)")
          .in("id", [...scheduleIds])
      : Promise.resolve({ data: [] }),
  ]);

  for (const l of learnerRes.data ?? []) {
    customers.set(l.id, l.name || "Customer");
  }

  const enrollmentIds = new Set<string>();
  const schedMap = new Map<number, any>();
  for (const s of schedRes.data ?? []) {
    schedMap.set(Number(s.id), s);
    if (s.enrollment_id) enrollmentIds.add(String(s.enrollment_id));
  }

  const enrCourseById = new Map<string, { courseName: string; isTopup: boolean }>();
  if (enrollmentIds.size > 0) {
    const { data: enrRows } = await sb
      .from("enrollment")
      .select("id, course_id, progress")
      .in("id", [...enrollmentIds]);
    for (const e of enrRows ?? []) {
      const course = e.course_id ? lookups.courses.get(e.course_id) : undefined;
      const isTopup = e.progress?.type === "topup";
      const isDemo = !!course?.name?.toLowerCase().includes("demo");
      const courseName = isTopup
        ? "Top-up"
        : isDemo
          ? "Demo"
          : course?.name || "Course";
      enrCourseById.set(String(e.id), { courseName, isTopup });
    }
  }

  for (const sid of scheduleIds) {
    const lessonKey = `sched-${sid}`;
    const s = schedMap.get(sid);
    const enrInfo = s?.enrollment_id
      ? enrCourseById.get(String(s.enrollment_id))
      : undefined;
    const fallbackCourseId = s?.course_id || scheduleFallbackCourse.get(sid);
    const fallbackCourse = fallbackCourseId
      ? lookups.courses.get(fallbackCourseId)
      : undefined;
    const courseName =
      enrInfo?.courseName ||
      (fallbackCourse
        ? fallbackCourse.name.toLowerCase().includes("demo")
          ? "Demo"
          : fallbackCourse.name
        : undefined);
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
