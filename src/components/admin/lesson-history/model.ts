// UI contract only. A future read adapter must supply verified historical values.
export type CalendarResult =
  | "Free"
  | "Blocked"
  | "Double booked"
  | "We can't confirm";
export type Person = { name: string; team?: string };
export type Slot = {
  date: string;
  start: string;
  end: string;
  instructor: string;
};
export type CalendarBlock = {
  id: string;
  label: string;
  start: string;
  end: string;
  kind: "booked" | "hold" | "unavailable";
  addedAt?: string;
  addedBy?: Person;
  timing?: "before" | "after";
};
export type CalendarLookup = {
  instructorId: string;
  instructorName: string;
  date: string;
  at: string;
  inclusive?: boolean;
  scheduleId?: number;
  startTime?: string;
  endTime?: string;
};
export type HistoryEvent = {
  id: string;
  lessonId?: string;
  customerId?: string;
  purchaseId?: string;
  operationId?: string;
  at: string;
  event: string;
  before?: Slot;
  after?: Slot;
  actor?: Person;
  source?: string;
  askedBy?: string;
  reason?: string;
  additionalContext?: string;
  causedBy?: "Customer" | "Instructor" | "Ops" | "System";
  calendar?: { result: CalendarResult; blocks: CalendarBlock[]; note?: string };
  calendarLookup?: CalendarLookup;
  slotLabel?: string;
  legacy?: boolean;
};
export type Lesson = {
  id: string;
  customerId: string;
  purchaseId?: string;
  courseName?: string;
  number?: string;
  status: string;
  slot?: Slot;
  kam?: string;
  pickup?: string;
  heldBy?: Person;
  heldSource?: string;
  confirmedBy?: Person;
  confirmedSource?: string;
  neverHeld?: boolean;
  legacy?: boolean;
};
export type Purchase = {
  id: string;
  customerId: string;
  name: string;
  soldAt: string;
  soldBy?: Person;
  agreed: number;
  paid: number;
  bought: number;
  excludedFromBought?: boolean;
};
export type HistoryData = {
  customers: { id: string; name: string; phone: string }[];
  purchases: Purchase[];
  lessons: Lesson[];
  events: HistoryEvent[];
};
export const personName = (person?: Person) =>
  person
    ? `${person.name}${person.team ? ` (${person.team})` : ""}`
    : "Not identified";
export const dateLabel = (date: string) => {
  if (!date) return "—";
  const parsed = new Date(date.length === 10 ? `${date}T12:00:00+05:30` : date);
  if (Number.isNaN(parsed.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "Asia/Kolkata",
  }).format(parsed);
};
export const timestampLabel = (date: string) => {
  if (!date) return "—";
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return "—";
  return `${dateLabel(date)}, ${new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }).format(parsed)}`;
};
export const slotLabel = (slot?: Slot) =>
  slot ? `${dateLabel(slot.date)}, ${slot.start}–${slot.end}` : "—";
export function purchaseLabel(data: HistoryData, id?: string) {
  const purchase = data.purchases.find((p) => p.id === id);
  if (!purchase) return "—";
  return data.purchases.filter(
    (p) => p.customerId === purchase.customerId && p.name === purchase.name,
  ).length > 1
    ? `${purchase.name} · ${dateLabel(purchase.soldAt)}`
    : purchase.name;
}
export function changeCounts(events: HistoryEvent[]) {
  return {
    reschedules: events.filter((e) =>
      ["Rescheduled", "Slot and instructor changed"].includes(e.event),
    ).length,
    instructors: events.filter((e) =>
      ["Instructor changed", "Slot and instructor changed"].includes(e.event),
    ).length,
  };
}
export function minuteOfDay(time: string) {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return NaN;
  const hour = Number(match[1]),
    minute = Number(match[2]);
  return hour <= 24 && minute < 60 && (hour < 24 || minute === 0)
    ? hour * 60 + minute
    : NaN;
}
// All ticks and blocks use the SAME origin and duration. Never widen short blocks.
export function intervalPosition(
  start: string,
  end: string,
  from = 300,
  to = 1200,
) {
  const a = minuteOfDay(start),
    b = minuteOfDay(end);
  if (
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    b <= a ||
    to <= from ||
    b <= from ||
    a >= to
  )
    return null;
  return {
    left: ((Math.max(a, from) - from) / (to - from)) * 100,
    width: ((Math.min(b, to) - Math.max(a, from)) / (to - from)) * 100,
  };
}
