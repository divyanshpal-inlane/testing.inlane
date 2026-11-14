import "@/components/admin/sales-dashboard/sales-dashboard.css";

import { useQuery } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clock,
} from "lucide-react";
import type { KeyboardEvent, RefObject } from "react";
import {
  Fragment,
  lazy,
  memo,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";

import {
  FindLearnerResult,
  FindLearnerSearch,
  type LookupTarget,
} from "@/components/admin/sales-dashboard/FindLearnerPanel";
import type { LocateStatus } from "@/components/admin/sales-dashboard/LocationSearch";
import { useOrderBudget } from "@/components/admin/sales-dashboard/orderBudget";
import { SendSlotsWhatsApp } from "@/components/admin/sales-dashboard/SendSlotsWhatsApp";
import {
  SlotCustomer,
  SlotLearnerActions,
} from "@/components/admin/sales-dashboard/SlotLearnerActions";
import type { ServiceChoice } from "@/components/admin/sales-dashboard/SlotServiceLink";
import type {
  CustomerFormValues,
  SlotPick,
} from "@/components/admin/sales-dashboard/TentativeBookingModal";
import {
  DEFAULT_CUSTOMER_FORM,
  NO_COURSE,
  TentativeBookingModal,
} from "@/components/admin/sales-dashboard/TentativeBookingModal";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useCanSeeCustomerPhone } from "@/hooks/useCanSeeCustomerPhone";
import type {
  BlockDetail,
  InstructorRow,
  LightInstructor,
} from "@/hooks/useSalesData";
import { useSalesData } from "@/hooks/useSalesData";
import {
  isTimeUnavailable,
  validateOneHourBlock,
} from "@/lib/sales-dashboard/availability";
import {
  isCompanyInstructor,
  isCompanyInstructorId,
} from "@/lib/sales-dashboard/company-instructors";
import {
  bufferWaivedForCustomer,
  classifySlotConflict,
} from "@/lib/sales-dashboard/conflict";
import { isActiveInstructor } from "@/lib/sales-dashboard/instructorStatus";
import { pointInPolygon } from "@/lib/sales-dashboard/kml";
import { deriveMapAdded, locationRank } from "@/lib/sales-dashboard/mapAdded";
import {
  DEFAULT_NEARBY_MAX_RESULTS,
  DEFAULT_NEARBY_RADIUS_KM,
  distanceToPolygonKm,
} from "@/lib/sales-dashboard/nearby";
import {
  dateRangeOf,
  moreAllowed,
  type OrderSlot,
  slotPaymentStatus,
} from "@/lib/sales-dashboard/orderSlots";
import {
  type BookingIntent,
  describeIntent,
  intentToFormFields,
  serviceLinkPatch,
} from "@/lib/sales-dashboard/serviceBooking";
import {
  fmtStamp,
  pauseRows,
  sentenceCase,
} from "@/lib/sales-dashboard/slotCardRows";
import {
  getTentativePermissions,
  type TentativeActor,
} from "@/lib/sales-dashboard/tentativePermissions";
import {
  addDaysISO,
  dateToWeekdayLower,
  istTodayISO,
  minutesTo12Hour,
  minutesToTime,
  normalizePhone,
  timeToMinutes,
} from "@/lib/sales-dashboard/validation";
import type {
  WhatsAppSlot,
  WhatsAppTarget,
} from "@/lib/sales-dashboard/whatsappSlots";
import type { InstructorWorkingHours } from "@/lib/sales-dashboard/workingHours";
import { inferInstructorWorkingHours } from "@/lib/sales-dashboard/workingHours";
import type { DbZone } from "@/lib/sales-dashboard/zones-db";
import {
  fetchCompanyInstructorIds,
  fetchDbZones,
  warnOnCompanyInstructorZones,
} from "@/lib/sales-dashboard/zones-db";
import { supabase } from "@/lib/supabaseClient";
import { cn } from "@/lib/utils";
import { useCurrentAdmin } from "@/queries/adminPermissions";
import { useCurrentUser } from "@/queries/userManagement";
import { maskPhoneNumber } from "@/utils/phoneMasking";

const LocationSearch = lazy(
  () => import("@/components/admin/sales-dashboard/LocationSearch"),
);

// Plain-English name for each SlotInfo.kind, shown as the badge at the top of
// the side panel when a taken slot is selected. Mirrors the cell colours.
const SLOT_KIND_LABELS: Record<SlotInfo["kind"], string> = {
  free: "Free",
  tentative: "Tentative",
  booked: "Booked",
  paused: "Paused",
  unavailable: "Unavailable",
  pending: "In this booking",
  "pending-blocked": "Blocked",
  idle: "Not bookable",
  default: "Slot",
};

// The customer's home area/address is one of the few multi-word values in a
// detail line, so a hover popover sized to the grid turns into a tall ragged
// block that covers the neighbouring instructors. It is still shown - the side
// panel keeps the full `detail` array - it is only hidden on hover, where the
// popover is a glance rather than a reading surface.
const ADDRESS_DETAIL_PREFIX = "Area: ";

// Rich label/value rows the side panel renders for a taken slot, mirroring
// Instructor Management's timetable card. Kept separate from `detail` (the
// terse hover-popover lines) so the full card never bloats the hover glance.
interface SlotCardRow {
  label: string;
  value: string;
}

interface SlotInfo {
  title: string;
  detail: string[];
  // Drives cell background color. "tentative" = yellow (any payment
  // status), "booked" = purple (booked/completed/pending_payment — i.e.
  // a real class, never overridable from Sales). "pending" = blue, a
  // slot already added to the in-progress multi-class batch (Task 19).
  // "paused" and "unavailable" are styled only in the expanded calendar.
  // "pending-blocked" = grey/disabled, a free slot that would overlap a
  // class already in that same batch — can't be added on top of it. Buffer
  // zones and everything else stay "default" (existing plain appearance).
  kind:
    | "free"
    | "tentative"
    | "booked"
    | "paused"
    | "unavailable"
    | "pending"
    | "pending-blocked"
    // Not free, but with no reason to shade it (e.g. outside booking hours).
    | "idle"
    | "default";
  // Set for any non-buffer tentative slot regardless of payment status --
  // a wrong entry can be deleted no matter who's already paid something
  // toward it.
  deleteAction: {
    blockId: number;
    instrId: string;
    customerName: string;
  } | null;
  // Set for a tentative booking the signed-in agent created (same creator gate
  // as deleteAction) — opens the booking form in edit mode, pre-loaded with
  // every class booked together so shared customer fields and each class's
  // date/time can be changed in one save. Optional: most SlotInfo results
  // (free/busy/booked/paused/…) have nothing to edit.
  editAction?: {
    blockId: number;
    instrId: string;
    tentativeDetails: Record<string, unknown> | null;
  } | null;
  // Present only on the first visible grid cell of a real Schedule row.
  // This is display metadata; all slot state and interactions still come
  // from the existing per-cell availability/booking flow below it.
  scheduleBlock?: {
    customerName: string;
    lessonNumber: number | null;
    startMinute: number;
    endMinute: number;
    statusLabel: string;
    span: number;
  };
  // Instructor-Management-style rows for the side panel (learner + class no.,
  // 12-hour time, phone, address, description, lead, payment). When present the
  // panel renders these instead of `detail`; the hover popover always uses
  // `detail`.
  card?: SlotCardRow[];
  // Panel-only lines kept alongside `card` so nothing the panel used to show is
  // lost when `card` takes over (e.g. a tentative hold's delete
  // notes). The popover never reads this.
  panelDetail?: string[];
  // Who a tentative hold is for, so the panel can offer "Create New Learner" /
  // "Send Payment Link". Only set when the booking has a phone number.
  customer?: SlotCustomer;
  // Schedule row id of a tentative hold, so "Send Tentative Slots on WhatsApp"
  // can tell the server which booking to message (the phone stays server-side).
  scheduleId?: number;
  // batch_id every row of a multi-class tentative booking was saved with
  // (present on bookings made since batch_id existed). Lets "Send Tentative
  // Slots on WhatsApp" message EVERY class in the booking, not just whichever
  // ones happen to be in the currently loaded/expanded part of the calendar.
  batchId?: string;
}

type SortKey = "distance" | "freeDesc" | "freeAsc" | "alpha";

const LOCATION_COLORS = [
  "#1a73e8",
  "#e8710a",
  "#188038",
  "#a142f4",
  "#c52828",
  "#00897b",
  "#f4511e",
  "#0d47a1",
  "#6a1b9a",
  "#2e7d32",
  "#00695c",
  "#ad1457",
] as const;

function isBookable(
  instructor: Pick<InstructorRow, "status" | "enabled">,
): boolean {
  return isActiveInstructor(instructor);
}

// The dashboard shows ACTIVE instructors only. "On break" and "inactive"
// instructors must not appear anywhere on it: not in the roster, the grid,
// name search, location matches, the map polygons or the "near" chips (see
// instructorStatus.ts, which the data loaders also use so such rows never
// enter state at all). This guard keeps every check below consistent with
// that rule.
//
// Both columns are checked because they are only kept in sync by the admin UI
// (`instructors.tsx` writes status and enabled together), so a direct write,
// an older script or a partially-applied migration can leave them disagreeing.
function isDisabled(
  instructor: Pick<InstructorRow, "status" | "enabled">,
): boolean {
  return !isActiveInstructor(instructor);
}

// Short label shown next to an instructor's name wherever they can appear
// (search suggestions, grid rows, location chips) when they're temporarily
// unavailable but still real/searchable — null for active or disabled
// instructors (disabled ones aren't shown in these lists at all).
function statusNote(
  instructor: Pick<InstructorRow, "status" | "enabled">,
): string | null {
  if (isDisabled(instructor)) return null;
  const status = instructor.status ?? "active";
  if (status === "active") return null;
  if (status === "on_break") return "On break";
  // No "paused" case: instructor_status_check only allows
  // active | on_break | inactive, so any other value is unexpected and is
  // surfaced as a generic warning rather than inventing a status that cannot
  // be stored.
  return "Unavailable";
}

function instructorDisplayRank(
  instructor: Pick<InstructorRow, "status">,
): number {
  const status = instructor.status ?? "active";
  if (status === "active") return 0;
  if (status === "on_break") return 2;
  return 1;
}

const EMPTY_LIGHT: LightInstructor[] = [];

const LEGACY_ROSTER_STORAGE_KEY = "lane-sales-dashboard-roster";
const LEGACY_SEARCH_STORAGE_KEY = "lane-sales-dashboard-search";
const ROSTER_STORAGE_PREFIX = "lane-sales-dashboard-roster:v2";
// Persists whether the location map is collapsed, so explicitly closing it
// sticks across a reload instead of reopening every time.
const MAP_COLLAPSED_STORAGE_KEY = "lane-sales-dashboard-map-collapsed";

function parseStoredRoster(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed.filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        ),
      ),
    ];
  } catch {
    return [];
  }
}

function cap(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function formatPanelRange(days: string[]): string {
  if (days.length === 0) return "";
  const base: Intl.DateTimeFormatOptions = {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  };
  const first = new Date(`${days[0]}T00:00:00Z`).toLocaleDateString(
    "en-US",
    base,
  );
  const last = new Date(
    `${days[days.length - 1]}T00:00:00Z`,
  ).toLocaleDateString("en-US", { ...base, year: "numeric" });
  return `${first} - ${last}`;
}

function shortDate(iso: string): {
  weekday: string;
  date: string;
  day: string;
} {
  const d = new Date(`${iso}T00:00:00Z`);
  return {
    weekday: d.toLocaleDateString("en-GB", { weekday: "short" }),
    date: d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }),
    day: d.toLocaleDateString("en-GB", { day: "numeric" }),
  };
}

// Returns the previous value while the new one is structurally identical, so a
// prop that is rebuilt on every data commit (but unchanged in content) does
// not make a memoized child -- the map -- redraw.
function useStableJson<T>(value: T): T {
  const ref = useRef<{ key: string; value: T } | null>(null);
  const key = JSON.stringify(value);
  if (ref.current === null || ref.current.key !== key) {
    ref.current = { key, value };
  }
  return ref.current.value;
}

// Shared empties so the map's props keep the same identity between renders.
const EMPTY_MATCHED_NAMES: string[] = [];
const EMPTY_ZONE_INFO: Record<
  string,
  { color: string; instructorName: string; rawName: string }
> = {};

function showDetailTitle(
  instructor: InstructorRow,
  windowTotal: number,
  days: number,
  workingHours: InstructorWorkingHours,
): string {
  const areas =
    instructor.areas.length > 0 ? `Areas: ${instructor.areas.join(", ")}` : "";
  // Only worth stating when it's actually narrower than the shared
  // booking-flow window -- otherwise every instructor with no bracket in
  // their own unavailability data would repeat the same global hours.
  const hours = workingHours.isDerived
    ? `Hours: ${workingHours.start}–${workingHours.end}`
    : "";
  const daysOff =
    workingHours.daysOff.length > 0
      ? `Off: ${workingHours.daysOff.map((d) => d[0].toUpperCase() + d.slice(1)).join(", ")}`
      : "";
  return [
    areas,
    hours,
    daysOff,
    `${windowTotal} free slots across ${days} days`,
  ]
    .filter(Boolean)
    .join(" · ");
}

// One instructor whose schedule fetch failed. Rendered as an in-grid row.
export interface SalesErrorRow {
  id: string;
  name: string;
  message: string;
}

interface GridProps {
  instructors: InstructorRow[];
  freeGrid: Map<string, Map<string, number[]>>;
  windowTotals: Map<string, number>;
  dates: string[];
  selectedDate: string;
  // The rolling 7-day window every instructor's timetable shows. Navigated by
  // the single shared control above the grid.
  weekDates: string[];
  slotStart: string;
  slotEnd: string;
  // Rows the user has collapsed; every other row is expanded by default.
  collapsed: Set<string>;
  // The one row (if any) whose expand/collapse toggle is still being
  // applied via startTransition -- see toggleExpand/isExpandPending.
  pendingExpandId: string | null;
  selectedRows: Set<string>;
  rowColors: ReadonlyMap<string, string>;
  rowTags: ReadonlyMap<string, { label: string; nearby: boolean }>;
  loadingRows: LightInstructor[];
  // Instructors whose schedule fetch failed, shown as in-grid rows with a
  // Retry so a load failure is visible instead of being swallowed into the
  // "No instructors loaded yet" empty state.
  errorRows: SalesErrorRow[];
  onRetryLoad: (id: string) => void;
  onToggleExpand: (id: string) => void;
  onToggleSelectRow: (id: string) => void;
  onRemove?: (id: string) => void;
  onSelect?: (
    instrId: string,
    date: string,
    minute: number,
    free: boolean,
    info: SlotInfo,
  ) => void;
  onDeleteTentative?: (action: NonNullable<SlotInfo["deleteAction"]>) => void;
  onEditBooking?: (action: NonNullable<SlotInfo["editAction"]>) => void;
  resolveInfo: (
    instrId: string,
    date: string,
    minute: number,
    free: boolean,
  ) => SlotInfo;
}

// ---------------------------------------------------------------------------
// Expanded instructor timetable.
//
// A pixel-for-pixel reproduction of Instructor Management's "View Schedule"
// timetable (InstructorSchedulePage in src/routes/admin/instructors.tsx):
// 7 consecutive day columns x 18 hourly rows (SlotConfig 05:00-23:00), with
// the same Tailwind classes, PALETTE hexes, borders, fonts and lesson-block
// treatment, so the two timetables read as the same component.
//
// The one deliberate addition is availability shading in the empty halves.
// This is a Sales booking surface, not a read-only schedule, so a cell the
// engine reports busy is tinted even when it carries no class block. Lesson
// blocks themselves use the reference's exact getScheduleColors() colours.
// ---------------------------------------------------------------------------

// Verbatim from instructors.tsx (InstructorSchedulePage's PALETTE).
const TT_PURPLE_DARK = "#6257FF";
const TT_BLOCK = "#030508";

// Reference rows: SlotConfig.startHourOfDay (5) .. endHourOfDay (23).
const TT_HOURS = Array.from({ length: 18 }, (_, i) => i + 5);

// Mirrors InstructorSchedulePage's getScheduleColors() block classes exactly,
// mapped through the SlotInfo states this dashboard produces.
function ttBlockClass(kind: SlotInfo["kind"], statusLabel: string): string {
  if (kind === "tentative") {
    return "border-amber-600 bg-amber-400 text-amber-950";
  }
  if (kind === "paused") {
    return statusLabel === "Payment due"
      ? "border-red-700 bg-red-500 text-white"
      : "border-slate-700 bg-slate-500 text-white";
  }
  if (kind === "booked") {
    if (statusLabel === "Done (OTP)") {
      return "border-emerald-700 bg-emerald-500 text-white";
    }
    if (statusLabel === "Done (manual)") {
      return "border-orange-600 bg-orange-400 text-orange-950";
    }
    return "border-indigo-700 bg-indigo-500 text-white";
  }
  return "border-indigo-700 bg-indigo-500 text-white";
}

// Availability fill for one half of an hourly row. Free reads white (the
// reference's own "empty is bookable" language); every busy state gets a light
// neutral so a taken slot is never mistaken for an open one even when it has
// no drawn class block (buffer zones, engine unavailability).
function ttHalfFill(kind: SlotInfo["kind"], free: boolean): string {
  if (free || kind === "idle") return "transparent";
  if (kind === "tentative") return "#fef3c7";
  if (kind === "booked") return "#e0e7ff";
  if (kind === "pending" || kind === "pending-blocked") return "#dbeafe";
  // Busy/plain (unavailable) halves read the same grey as the main grid's
  // band -- Instructor Management greys an unavailable slot with #030508 at
  // 25% over white (~#c0c0c1), the reference tone, so it never blends into a
  // white free half.
  if (kind === "paused") return "#c0c0c1";
  return "#c0c0c1";
}

// Builds the side panel's Instructor-Management-style card rows for a taken
// slot. `description`, `lead` and `payment` default to "N/A" for a real class,
// exactly like Instructor Management's timetable card; a tentative hold fills
// them from its tentative_details.
function buildSlotCard(row: {
  startMinute: number;
  endMinute: number;
  instructor: string;
  learner: string;
  lessonNumber: number | null;
  // Already masked (or not) by the caller according to the viewer's
  // "View Unmasked Customer Phone Numbers" permission.
  phone: string;
  location: string;
  course: string;
  description: string;
  lead: string;
  payment: string;
  /** Tentative holds only: the service (order) the class belongs to. */
  service?: string;
  /** The class's state in words: Booked, Completed, Paused, Tentative... */
  status?: string;
  /** Anything else worth showing: pause reason, notes, start / end times. */
  extra?: SlotCardRow[];
}): SlotCardRow[] {
  const learnerWithClass =
    row.learner && row.lessonNumber != null
      ? `${row.learner} (Class ${row.lessonNumber})`
      : row.learner;
  return [
    {
      label: "Time",
      value: `${minutesTo12Hour(row.startMinute)} — ${minutesTo12Hour(row.endMinute)}`,
    },
    { label: "Instructor", value: row.instructor || "N/A" },
    { label: "Learner", value: learnerWithClass || "N/A" },
    { label: "Phone", value: row.phone || "N/A" },
    { label: "Location", value: row.location || "N/A" },
    { label: "Course", value: row.course || "N/A" },
    { label: "Description", value: row.description || "N/A" },
    { label: "Lead", value: row.lead || "N/A" },
    { label: "Payment", value: row.payment || "N/A" },
    ...(row.service ? [{ label: "Service", value: row.service }] : []),
    ...(row.status ? [{ label: "Status", value: row.status }] : []),
    ...(row.extra ?? []),
  ];
}

/**
 * The learner of a CONFIRMED class (booked, completed, paused, any other
 * status), shaped for the slot panel's Learner + History & orders section, so
 * every kind of slot with a learner shows the same lookups a tentative hold
 * does. `confirmedClass` hides "Delete" there (it wipes the learner and every
 * order). There is no `scheduleId`, so no service link row is shown either:
 * linking is for tentative holds. Undefined when the class has no learner.
 */
function realClassCustomer(block: BlockDetail): SlotCustomer | undefined {
  if (!block.learnerName && !block.learnerPhone) return undefined;
  return {
    name: block.learnerName,
    phone: block.learnerPhone,
    course: block.courseName,
    paymentStatus: "unpaid",
    confirmedClass: true,
  };
}

interface WeekTimetableProps {
  instrId: string;
  weekDates: string[];
  selectedDate: string;
  dayFree: Map<string, number[]> | undefined;
  onSelect?: (
    instrId: string,
    date: string,
    minute: number,
    free: boolean,
    info: SlotInfo,
  ) => void;
  onDeleteTentative?: (action: NonNullable<SlotInfo["deleteAction"]>) => void;
  onEditBooking?: (action: NonNullable<SlotInfo["editAction"]>) => void;
  resolveInfo: (
    instrId: string,
    date: string,
    minute: number,
    free: boolean,
  ) => SlotInfo;
}

interface TimetableCell {
  h0: number;
  h1: number;
  free0: boolean;
  free1: boolean;
  info0: SlotInfo;
  info1: SlotInfo;
  blocks: {
    block: NonNullable<SlotInfo["scheduleBlock"]>;
    kind: SlotInfo["kind"];
  }[];
}

function WeekTimetable({
  instrId,
  weekDates,
  selectedDate,
  dayFree,
  onSelect,
  resolveInfo,
}: WeekTimetableProps) {
  const [hoveredRow, setHoveredRow] = useState<number | null>(null);
  const [hoveredCol, setHoveredCol] = useState<number | null>(null);
  const todayIso = new Date().toISOString().slice(0, 10);
  // Every cell's slot info is derived once per data change. Hovering only
  // changes hoveredRow/hoveredCol, so without this each mouse move re-ran
  // resolveInfo for all ~250 cells of every open timetable.
  //
  // Computed per DAY COLUMN and kept while the data is unchanged, so moving the
  // week by one day only builds the one new column instead of all seven.
  const columnCacheRef = useRef<{
    resolveInfo: unknown;
    dayFree: unknown;
    instrId: string;
    columns: Map<string, TimetableCell[]>;
  } | null>(null);
  const cells = useMemo(() => {
    let cache = columnCacheRef.current;
    if (
      !cache ||
      cache.resolveInfo !== resolveInfo ||
      cache.dayFree !== dayFree ||
      cache.instrId !== instrId
    ) {
      cache = { resolveInfo, dayFree, instrId, columns: new Map() };
      columnCacheRef.current = cache;
    }
    const buildColumn = (d: string): TimetableCell[] =>
      TT_HOURS.map((h) => {
        const h0 = h * 60;
        const h1 = h0 + 30;
        const free0 = dayFree?.get(d)?.includes(h0) ?? false;
        const free1 = dayFree?.get(d)?.includes(h1) ?? false;
        const info0 = resolveInfo(instrId, d, h0, free0);
        const info1 = resolveInfo(instrId, d, h1, free1);
        const blocks: TimetableCell["blocks"] = [];
        if (info0.scheduleBlock) {
          blocks.push({ block: info0.scheduleBlock, kind: info0.kind });
        }
        if (info1.scheduleBlock) {
          blocks.push({ block: info1.scheduleBlock, kind: info1.kind });
        }
        return { h0, h1, free0, free1, info0, info1, blocks };
      });
    const columns = weekDates.map((d) => {
      let column = cache.columns.get(d);
      if (!column) {
        column = buildColumn(d);
        cache.columns.set(d, column);
      }
      return column;
    });
    return TT_HOURS.map((_, rowIdx) => columns.map((col) => col[rowIdx]));
  }, [instrId, weekDates, dayFree, resolveInfo]);
  return (
    <div className="week-timetable flex flex-row font-sans">
      {/* TIME AXIS */}
      <div className="z-20 flex w-14 shrink-0 flex-col border-r bg-slate-50">
        <div className="week-axis-corner h-10 border-b bg-white" />
        <div
          className="grid"
          style={{
            gridTemplateRows: `repeat(${TT_HOURS.length}, minmax(44px, 1fr))`,
          }}
        >
          {TT_HOURS.map((h, idx) => {
            const isHovered = hoveredRow === idx;
            return (
              <div
                key={h}
                className={cn(
                  "flex items-start justify-end border-b border-slate-100 pr-2 pt-1 transition-colors",
                  isHovered ? "bg-slate-500" : "bg-white",
                )}
              >
                <span
                  className={cn(
                    "text-[9px] font-bold uppercase transition-colors",
                    isHovered ? "text-white" : "text-slate-400",
                  )}
                >
                  {`${String(h).padStart(2, "0")}:00`}
                </span>
              </div>
            );
          })}
        </div>
      </div>
      {/* GRID */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* DAY HEADERS */}
        <div className="week-day-head grid shrink-0 grid-cols-7 border-b bg-white">
          {weekDates.map((d, colIdx) => {
            const dt = new Date(`${d}T00:00:00Z`);
            const isToday = d === todayIso;
            const isHovered = hoveredCol === colIdx;
            return (
              <div
                key={d}
                className="flex h-10 flex-col items-center justify-center border-r transition-colors last:border-0"
                style={{ backgroundColor: isHovered ? TT_BLOCK : "#FFFFFF" }}
              >
                <span
                  className="mb-0.5 text-[8px] font-bold uppercase transition-colors"
                  style={{ color: isHovered ? "#F1F5F9" : "#94A3B8" }}
                >
                  {dt.toLocaleDateString("en-GB", {
                    weekday: "short",
                    timeZone: "UTC",
                  })}
                </span>
                <div
                  className="flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-black transition-all"
                  style={{
                    backgroundColor:
                      isToday && !isHovered ? TT_PURPLE_DARK : "transparent",
                    color:
                      isHovered || (isToday && !isHovered)
                        ? "#FFFFFF"
                        : "#334155",
                  }}
                >
                  {dt.toLocaleDateString("en-GB", {
                    day: "numeric",
                    timeZone: "UTC",
                  })}
                </div>
              </div>
            );
          })}
        </div>
        {/* CELLS */}
        <div
          className="relative grid grid-cols-7"
          style={{
            gridTemplateRows: `repeat(${TT_HOURS.length}, minmax(44px, 1fr))`,
          }}
        >
          {TT_HOURS.map((h, rowIdx) => (
            <Fragment key={h}>
              {weekDates.map((d, colIdx) => {
                const { h0, h1, free0, free1, info0, info1, blocks } =
                  cells[rowIdx][colIdx];
                const isSelected = d === selectedDate;
                // Highlight only the 30-minute halves that are actually pending.
                // A cell is a full hour, so outlining the whole cell for either
                // half made a 15:30–16:30 class light up 15:00–17:00.
                const pending0 = info0.kind === "pending";
                const pending1 = info1.kind === "pending";
                return (
                  // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- grid cell; clicking selects the slot in the side panel, and the roster grid exposes keyboard-operable booking controls
                  <div
                    key={`${d}-${h}`}
                    className={cn(
                      "group relative cursor-pointer select-none border-b border-r border-slate-50 transition-colors",
                      isSelected && "bg-indigo-50/40",
                    )}
                    onMouseEnter={() => {
                      setHoveredRow(rowIdx);
                      setHoveredCol(colIdx);
                    }}
                    onMouseLeave={() => {
                      setHoveredRow(null);
                      setHoveredCol(null);
                    }}
                    onClick={(e) => {
                      // Determine which half of the cell was clicked (top = h0, bottom = h1)
                      const rect = e.currentTarget.getBoundingClientRect();
                      const clickY = e.clientY;
                      const midY = rect.top + rect.height / 2;
                      const isTopHalf = clickY < midY;
                      const minute = isTopHalf ? h0 : h1;
                      const free = isTopHalf ? free0 : free1;
                      const info = isTopHalf ? info0 : info1;
                      onSelect?.(instrId, d, minute, free, info);
                    }}
                  >
                    <div
                      className="absolute left-0 top-0 z-0 h-1/2 w-full"
                      style={{ backgroundColor: ttHalfFill(info0.kind, free0) }}
                    />
                    <div
                      className="absolute bottom-0 left-0 z-0 h-1/2 w-full"
                      style={{ backgroundColor: ttHalfFill(info1.kind, free1) }}
                    />
                    {pending0 && (
                      <div className="week-timetable-half-pending pointer-events-none absolute left-0 top-0 z-10 h-1/2 w-full" />
                    )}
                    {pending1 && (
                      <div className="week-timetable-half-pending pointer-events-none absolute bottom-0 left-0 z-10 h-1/2 w-full" />
                    )}
                    <div className="pointer-events-none absolute left-0 top-1/2 z-0 w-full border-t border-dashed border-slate-100" />
                    <div className="pointer-events-none absolute inset-0 z-20 overflow-visible p-0.5">
                      {blocks.map((b, idx) => (
                        <div
                          key={`${b.block.customerName}-${b.block.startMinute}-${idx}`}
                          className={cn(
                            "pointer-events-auto absolute flex flex-col rounded-sm border-l-2 p-1 shadow-md transition-all",
                            ttBlockClass(b.kind, b.block.statusLabel),
                          )}
                          style={{
                            left: `${idx * 10}%`,
                            width: "90%",
                            top: `${((b.block.startMinute - h0) / 60) * 100}%`,
                            height: `${((b.block.endMinute - b.block.startMinute) / 60) * 100}%`,
                            zIndex: 50 + idx,
                            minHeight: "24px",
                          }}
                        >
                          <div className="mb-0.5 flex items-center gap-1 truncate pr-4 text-[8px] font-bold leading-none">
                            <span>{b.block.customerName}</span>
                            {b.block.lessonNumber != null && (
                              <span className="shrink-0 rounded-[2px] bg-black/10 px-1 py-0.5 font-black opacity-80">
                                ({b.block.lessonNumber})
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-0.5 text-[7px] font-medium opacity-90">
                            <Clock className="h-1.5 w-1.5" />
                            {minutesToTime(b.block.startMinute)}
                            {" - "}
                            {minutesToTime(b.block.endMinute)}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </Fragment>
          ))}
        </div>
      </div>
    </div>
  );
}

interface InstructorRowGroupProps {
  instr: InstructorRow;
  windowTotal: number;
  isExpanded: boolean;
  // True only while THIS row's own expand/collapse is the one still being
  // applied via startTransition (see toggleExpand) -- not a general
  // "something else is loading" flag for other rows.
  isExpandPending: boolean;
  isSelected: boolean;
  rowColor: string | undefined;
  locTag: { label: string; nearby: boolean } | undefined;
  dates: string[];
  selectedDate: string;
  weekDates: string[];
  slotStart: string;
  slotEnd: string;
  freeGrid: Map<string, Map<string, number[]>>;
  onToggleExpand: (id: string) => void;
  onToggleSelectRow: (id: string) => void;
  onRemove?: (id: string) => void;
  onSelect?: (
    instrId: string,
    date: string,
    minute: number,
    free: boolean,
    info: SlotInfo,
  ) => void;
  onDeleteTentative?: (action: NonNullable<SlotInfo["deleteAction"]>) => void;
  onEditBooking?: (action: NonNullable<SlotInfo["editAction"]>) => void;
  resolveInfo: (
    instrId: string,
    date: string,
    minute: number,
    free: boolean,
  ) => SlotInfo;
}

function InstructorRowGroupInner(props: InstructorRowGroupProps) {
  const {
    instr,
    windowTotal,
    isExpanded,
    isExpandPending,
    isSelected,
    rowColor,
    locTag,
    dates,
    selectedDate,
    weekDates,
    onSelect,
    onDeleteTentative,
    onEditBooking,
    slotStart,
    slotEnd,
    freeGrid,
    onToggleExpand,
    onToggleSelectRow,
    onRemove,
    resolveInfo,
  } = props;
  const workingHours = inferInstructorWorkingHours(
    instr.unavailability,
    slotStart,
    slotEnd,
    dates[0] ?? new Date().toISOString().slice(0, 10),
  );
  const detailTitle = showDetailTitle(
    instr,
    windowTotal,
    dates.length,
    workingHours,
  );

  return (
    <Fragment>
      <tr className="instr-group">
        <td>
          <div
            className={
              isSelected ? "row row-selected instr-plate" : "row instr-plate"
            }
          >
            <div className="instructor-cell" title={detailTitle}>
              <div className="instructor-cell-inner">
                <button
                  type="button"
                  className="row-select"
                  aria-label={
                    isSelected
                      ? `Un-highlight ${instr.name}'s row`
                      : `Highlight ${instr.name}'s row`
                  }
                  title="Highlight this row"
                  onClick={() => onToggleSelectRow(instr.id)}
                >
                  {isSelected ? "●" : "○"}
                </button>
                {rowColor && (
                  <span
                    className="loc-swatch"
                    style={{ background: rowColor }}
                    title={`${instr.name}’s zone colour on the map`}
                  />
                )}
                <button
                  type="button"
                  className={isExpanded ? "expand open" : "expand"}
                  aria-expanded={isExpanded}
                  aria-label={
                    isExpanded
                      ? `Hide ${instr.name}'s expanded timetable`
                      : `Show ${instr.name}'s expanded timetable`
                  }
                  title={
                    isExpanded
                      ? "Hide this instructor's full timetable"
                      : "Show this instructor's monthly schedule"
                  }
                  onClick={() => onToggleExpand(instr.id)}
                >
                  <span className="expand-chev" aria-hidden="true">
                    {isExpanded ? "▲" : "▼"}
                  </span>
                  <span className="expand-label">Schedule</span>
                </button>
                <button
                  type="button"
                  className="instructor-name"
                  title={detailTitle}
                  onClick={() => onToggleExpand(instr.id)}
                >
                  {instr.name}
                  {statusNote(instr) && (
                    <span className="break-badge">{statusNote(instr)}</span>
                  )}
                </button>
                {locTag && (
                  <span
                    className={
                      locTag.nearby ? "loc-tag loc-tag-nearby" : "loc-tag"
                    }
                  >
                    {locTag.label}
                  </span>
                )}
                {onRemove && (
                  <button
                    type="button"
                    className="remove-instr"
                    title={`Remove ${instr.name} from the grid`}
                    aria-label={`Remove ${instr.name} from the grid`}
                    onClick={() => onRemove(instr.id)}
                  >
                    ×
                  </button>
                )}
              </div>
            </div>
          </div>
          {(isExpanded || isExpandPending) && (
            <div className="detail">
              {isExpandPending && !isExpanded ? (
                // Keep immediate feedback while React renders the selected
                // month's rows. The transition is also used by collapse, so
                // this remains deliberately separate from data loading. Skipped
                // when the row is already expanded (the auto-open path): the
                // lock derives it as expanded in the same paint as the roster
                // collapse, so flashing "Loading…" here would itself be the
                // page jump the user sees.
                <div className="detail-loading" role="status">
                  Loading {instr.name}&apos;s weekly timetable…
                </div>
              ) : (
                <WeekTimetable
                  instrId={instr.id}
                  weekDates={weekDates}
                  selectedDate={selectedDate}
                  dayFree={freeGrid.get(instr.id)}
                  onSelect={onSelect}
                  onDeleteTentative={onDeleteTentative}
                  onEditBooking={onEditBooking}
                  resolveInfo={resolveInfo}
                />
              )}
            </div>
          )}
        </td>
      </tr>
      <tr className="row-gap" aria-hidden="true">
        <td />
      </tr>
    </Fragment>
  );
}

// Memoized: props are referentially stable for every instructor whose own
// data did not change, so a click or hover elsewhere skips re-rendering this
// instructor's expanded weekly timetable.
const InstructorRowGroup = memo(InstructorRowGroupInner);

function AvailabilityGridInner(props: GridProps) {
  const {
    instructors,
    freeGrid,
    windowTotals,
    dates,
    selectedDate,
    weekDates,
    slotStart,
    slotEnd,
    collapsed,
    pendingExpandId,
    selectedRows,
    rowColors,
    rowTags,
    loadingRows,
    errorRows,
    onRetryLoad,
    onToggleExpand,
    onToggleSelectRow,
    onRemove,
    onSelect,
    onDeleteTentative,
    onEditBooking,
    resolveInfo,
  } = props;

  return (
    <table className="roster grid">
      <tbody>
        {instructors.map((instr) => (
          <InstructorRowGroup
            key={instr.id}
            slotStart={slotStart}
            slotEnd={slotEnd}
            instr={instr}
            windowTotal={windowTotals.get(instr.id) ?? 0}
            isExpanded={!collapsed.has(instr.id)}
            isExpandPending={pendingExpandId === instr.id}
            isSelected={selectedRows.has(instr.id)}
            rowColor={rowColors.get(instr.id)}
            locTag={rowTags.get(instr.id)}
            dates={dates}
            selectedDate={selectedDate}
            weekDates={weekDates}
            freeGrid={freeGrid}
            onToggleExpand={onToggleExpand}
            onToggleSelectRow={onToggleSelectRow}
            onRemove={onRemove}
            onSelect={onSelect}
            onDeleteTentative={onDeleteTentative}
            onEditBooking={onEditBooking}
            resolveInfo={resolveInfo}
          />
        ))}
        {loadingRows.map((li) => (
          <tr key={li.id} className="row row-loading">
            <td className="instructor-cell">
              <div className="instructor-cell-inner">
                {li.name}
                <span className="row-loading-msg">Loading schedule…</span>
              </div>
            </td>
          </tr>
        ))}
        {errorRows.map((er) => (
          <tr key={`err-${er.id}`} className="row row-error">
            <td className="instructor-cell">
              <div className="instructor-cell-inner">
                {er.name}
                <span className="row-error-msg">
                  Couldn&apos;t load schedule: {er.message}
                </span>
                <button
                  type="button"
                  className="row-error-retry"
                  onClick={() => onRetryLoad(er.id)}
                >
                  Retry
                </button>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const AvailabilityGrid = memo(AvailabilityGridInner);

/**
 * "Send Tentative Slots on WhatsApp" for a tentative hold clicked on the
 * calendar. Every class saved together in one booking shares a `batch_id`
 * (tentative_details.batch_id); when it is present this fetches EVERY
 * upcoming tentative row of that batch directly from the database, so the
 * message lists every class the customer booked -- not just whichever ones
 * happen to be sitting in the currently loaded/expanded part of the on-screen
 * calendar (which is what the old sibling-scan over `blocksIndex` was limited
 * to: a different instructor row or a date outside the visible range meant
 * those classes were silently left out).
 *
 * `target={{ batchId }}` also matches exactly how the "Booking saved" flow
 * already sends its WhatsApp message elsewhere in this file -- not a new
 * code path, just reusing the one proven to list every class in a batch.
 *
 * Falls back to the old phone-based sibling scan only for bookings made
 * before batch_id existed (no batch_id saved on the row).
 */
function TentativeWhatsAppSection({
  batchId,
  fallbackSlots,
  fallbackScheduleIds,
  customerName,
  hasPhone,
  today,
  reactKey,
}: {
  batchId?: string;
  /** Phone-matched siblings from the visible calendar, for bookings with no batch_id. */
  fallbackSlots: WhatsAppSlot[];
  /** Their Schedule ids, same order as fallbackSlots, for bookings with no batch_id. */
  fallbackScheduleIds: number[];
  customerName: string;
  hasPhone: boolean;
  /** Local YYYY-MM-DD, so the preview only lists classes still ahead. */
  today: string;
  reactKey: string;
}) {
  const batchQuery = useQuery({
    queryKey: ["tentative-batch-slots", batchId],
    enabled: Boolean(batchId),
    staleTime: 15_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("Schedule" as never)
        .select("id, date, start_time, end_time, isTentative")
        .eq("tentative_details->>batch_id", batchId as string)
        .limit(50);
      if (error) throw error;
      return (data ?? []) as unknown as {
        id: number;
        date: string;
        start_time: string;
        end_time: string;
        isTentative: boolean | null;
      }[];
    },
  });

  const batchSlots: WhatsAppSlot[] = (batchQuery.data ?? [])
    .filter((r) => r.isTentative && r.date >= today)
    .map((r) => ({
      date: r.date,
      startTime: r.start_time.slice(0, 5),
      endTime: r.end_time.slice(0, 5),
    }));

  // Prefer the batch's full list whenever one was found; only fall back (to
  // the phone-scanned siblings, or the single clicked slot) when there is no
  // batch_id at all, or the batch query hasn't found any upcoming tentative
  // rows for it (shouldn't happen for a real tentative row, but never worse
  // than the old single-slot behaviour).
  const useBatch = Boolean(batchId) && batchSlots.length > 0;
  const slots: WhatsAppSlot[] = useBatch ? batchSlots : fallbackSlots;
  const target: WhatsAppTarget = useBatch
    ? { batchId: batchId as string }
    : { scheduleIds: fallbackScheduleIds };

  return (
    <SendSlotsWhatsApp
      key={reactKey}
      customerName={customerName}
      slots={slots}
      target={target}
      hasPhone={hasPhone}
    />
  );
}

export default function SalesDashboard() {
  const {
    phase,
    errorMsg,
    data,
    reload,
    loadInstructors,
    loadInstructorRange,
    removeInstructor,
    loadInstructorIndex,
    refreshInstructors,
  } = useSalesData();
  // Real, authenticated identity for the "Sales Agent" field on a tentative
  // booking -- previously a free-text field nobody was required to fill in
  // accurately, so there was no reliable way to trace who actually created
  // a given slot. Prefers the admin record (direct query) and falls back
  // to the team-member "user" record (same pattern instructors.tsx uses),
  // since ProtectedAdminRoute allows both roles onto this page.
  const { data: currentAdmin, isLoading: currentAdminLoading } =
    useCurrentAdmin();
  const { data: currentUser, isLoading: currentUserLoading } = useCurrentUser();
  const currentUserName = currentAdmin?.name || currentUser?.name || "";
  // Customer phones show masked unless this account holds "View Unmasked
  // Customer Phone Numbers" (or is a super admin).
  const canSeeCustomerPhone = useCanSeeCustomerPhone();
  const displayPhone = useCallback(
    (phone: string) =>
      phone ? (canSeeCustomerPhone ? phone : maskPhoneNumber(phone)) : "",
    [canSeeCustomerPhone],
  );
  const rosterIdentityReady = !currentAdminLoading && !currentUserLoading;
  const rosterOwner = currentAdmin?.id
    ? `admin:${currentAdmin.id}`
    : currentUser?.id
      ? `user:${currentUser.id}`
      : null;
  // Who is acting, for the edit / delete rules on tentative holds. The id
  // (admin:<id> / user:<id>) is also stamped on new bookings as created_by_id
  // so ownership no longer depends on a display name being unique.
  const tentativeActor = useMemo<TentativeActor>(
    () => ({
      name: currentUserName,
      id: rosterOwner,
      isSuperAdmin: Boolean(currentAdmin?.is_super_admin),
    }),
    [currentUserName, rosterOwner, currentAdmin?.is_super_admin],
  );
  const rosterStorageKey =
    rosterIdentityReady && rosterOwner
      ? `${ROSTER_STORAGE_PREFIX}:${rosterOwner}`
      : null;

  const [filter, setFilter] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  // Timetables are expanded by default; this tracks the rows the user has
  // collapsed with their Schedule button.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // Keep expanding/collapsing the monthly timetable responsive and retain
  // immediate feedback while its slot grid is rendered.
  const [isExpandTransitionPending, startExpandTransition] = useTransition();
  const [pendingExpandId, setPendingExpandId] = useState<string | null>(null);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  // Instructors added from a map polygon popup. During a location search the
  // grid shows the matches; these are shown alongside them.
  const [mapAddedIds, setMapAddedIds] = useState<Set<string>>(new Set());
  // Default: with a location search, Area instructors first, then Nearby by
  // distance; with no search it behaves like "most free slots".
  const [sort, setSort] = useState<SortKey>("distance");
  // Expanded Schedule panel is an independent rolling 7-day window over the
  // full loaded range (past + future), navigated like Instructor Management's
  // "View Schedule". This holds its anchor day (empty = today).
  const [panelAnchorInput, setPanelAnchorInput] = useState<string>("");
  const [selectedRows, setSelectedRows] = useState<Set<string>>(new Set());
  const [helpOpen, setHelpOpen] = useState(false);
  // Every zone from the DB. The dashboard uses `dbZones` below, which keeps
  // only ACTIVE instructors' polygons.
  const [rawDbZones, setDbZones] = useState<DbZone[] | null>(null);
  const [companyIds, setCompanyIds] = useState<Set<string> | null>(null);
  const [zoneError, setZoneError] = useState<string | null>(null);
  const [locSearch, setLocSearch] = useState<{
    lat: number;
    lng: number;
    label: string;
  } | null>(null);
  const [tentativeModalOpen, setTentativeModalOpen] = useState(false);
  // The slot the side panel is describing. Set by EVERY cell click (the
  // booking form owns the panel while it is open, so this is only read once
  // that closes). Cleared on close so the panel falls back to its empty state.
  const [selectedSlot, setSelectedSlot] = useState<{
    instrId: string;
    date: string;
    minute: number;
    free: boolean;
    info: SlotInfo;
  } | null>(null);
  // Task 19 (multiple-class booking): one customer form can carry N
  // slots. Both live here, not inside the modal, specifically so they
  // survive the modal hiding/reopening while Sales picks each additional
  // class on the grid (see handleAddAnotherSlot / addingSlotMode below).
  const [pendingSlots, setPendingSlots] = useState<SlotPick[]>([]);
  // The booking that was just saved, kept (name, REAL phone, classes) after the
  // form clears so the slot panel can offer "Send Tentative Slots on WhatsApp".
  // Dropped as soon as the agent starts another booking.
  const [justBooked, setJustBooked] = useState<{
    name: string;
    phone: string;
    email?: string;
    courseId?: string;
    paymentStatus: "unpaid" | "half_paid" | "full_paid";
    /** batch_id the booking's rows were saved with (identifies them server-side). */
    batchId?: string;
    slots: { date: string; startTime: string; endTime: string }[];
  } | null>(null);
  const [customerFormData, setCustomerFormData] = useState<CustomerFormValues>(
    () => DEFAULT_CUSTOMER_FORM(currentUserName),
  );
  useEffect(() => {
    if (tentativeModalOpen) setJustBooked(null);
  }, [tentativeModalOpen]);
  // currentUserName resolves asynchronously (a real DB/edge-function call),
  // so it's almost always still empty at the lazy-init above -- keep
  // salesAgent synced to it as soon as it resolves, and again if it ever
  // changes (e.g. a different admin logs in without a full page reload).
  // Combined with the field being read-only in the modal, this is what
  // actually makes "Sales Agent" trustworthy for tracing who booked a
  // slot, instead of a free-text field nobody was required to fill in
  // accurately.
  useEffect(() => {
    if (!currentUserName) return;
    setCustomerFormData((prev) =>
      prev.salesAgent === currentUserName
        ? prev
        : { ...prev, salesAgent: currentUserName },
    );
  }, [currentUserName]);
  // Asked before anything that would throw away an in-progress multi-class
  // booking (more than one class picked): starting a new booking by clicking
  // another free slot, opening a different booking to edit, or closing the
  // form. `run` is the action to perform if Sales chooses to discard.
  const [discardPrompt, setDiscardPrompt] = useState<{
    count: number;
    title: string;
    message: string;
    confirmLabel: string;
    run: () => void;
  } | null>(null);
  // True while Sales has clicked "+ Add another class" and is picking
  // the next slot for the SAME in-progress batch.
  const [addingSlotMode, setAddingSlotMode] = useState(false);
  // Continuous ("toggle") add mode: when on, each free cell click appends
  // another class and the grid STAYS armed, so Sales can add several classes in
  // a row without re-clicking the toggle. Turned off by clicking the toggle
  // again, cancelling, or when the order runs out of classes.
  const [keepAdding, setKeepAdding] = useState(false);
  useEffect(() => {
    if (!addingSlotMode) setKeepAdding(false);
  }, [addingSlotMode]);
  // Set (together with addingSlotMode) when Sales clicks "Change slot" on a
  // conflicting class: the next clicked free slot REPLACES that row of
  // pendingSlots instead of being appended. Cleared whenever the picking mode
  // ends, by any path (picked, cancelled, rejected, modal closed), so it can
  // never leak into a later "Add another class".
  const [replacingSlotIndex, setReplacingSlotIndex] = useState<number | null>(
    null,
  );
  useEffect(() => {
    if (!addingSlotMode) setReplacingSlotIndex(null);
  }, [addingSlotMode]);
  // Set while an existing tentative booking is being edited. Carries the
  // shared identity of the booking (its batch id and original
  // tentative_details) and every Schedule row id that was in it, so the modal
  // can update the rows, insert added ones and delete removed ones in one go.
  const [editContext, setEditContext] = useState<{
    batchId: string | null;
    baseDetails: Record<string, unknown> | null;
    rowIds: number[];
  } | null>(null);
  // A tentative booking belongs to ONE instructor: once Sales has picked a
  // slot, every additional class in that same booking must be the same
  // instructor's, so the learner isn't handed between instructors
  // mid-enrollment. Derived from the batch rather than stored as its own
  // state, so it cannot outlive the batch - every path that ends a booking
  // (cancel, successful submit) clears pendingSlots, and the lock
  // disappears with it.
  const lockedInstructorId =
    pendingSlots.length === 0 ? null : pendingSlots[0].instructorId;
  // The booking's instructor row is opened by the auto-expand effect below,
  // but that effect runs AFTER the paint that also collapses the roster to
  // this one instructor. Rendering the collapse and the expansion in separate
  // paints made the whole page visibly jump: the grid shrank (every other row
  // removed), then grew again once the effect expanded the row (via a
  // transition that first showed a short "Loading…" placeholder). Deriving the
  // locked instructor as expanded here folds both into the SAME render, so the
  // grid's height changes exactly once. The `collapsed` set is still updated by
  // the effect, so cancelling a booking leaves the row open (see the Playwright
  // "hides the other rows" spec).
  const collapsedForRender = useMemo(() => {
    if (!lockedInstructorId || !collapsed.has(lockedInstructorId)) {
      return collapsed;
    }
    const next = new Set(collapsed);
    next.delete(lockedInstructorId);
    return next;
  }, [collapsed, lockedInstructorId]);
  const [slotNotice, setSlotNotice] = useState<string | null>(null);
  const slotNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);
  const successNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const showSlotNotice = useCallback((message: string) => {
    if (slotNoticeTimerRef.current) clearTimeout(slotNoticeTimerRef.current);
    setSlotNotice(message);
    slotNoticeTimerRef.current = setTimeout(() => setSlotNotice(null), 4000);
  }, []);

  // Separate from showSlotNotice (which is styled as a warning) — this is
  // the "your booking actually went through" confirmation, shown on the
  // dashboard itself so it's visible after the modal (which shows its own
  // brief in-modal message before closing) is gone.
  const showSuccessNotice = useCallback((message: string) => {
    if (successNoticeTimerRef.current)
      clearTimeout(successNoticeTimerRef.current);
    setSuccessNotice(message);
    successNoticeTimerRef.current = setTimeout(
      () => setSuccessNotice(null),
      4000,
    );
  }, []);

  // Hides the modal (formData/pendingSlots stay exactly as they are —
  // both live in this component, not the modal) and arms "pick another
  // slot" mode. handleSlotSelect appends the next clicked
  // free slot to pendingSlots and reopens the modal.
  //
  // Declared below toggleExpand (rather than alongside the other
  // tentative-booking handlers) because it reuses toggleExpand, and a
  // useCallback dep array is evaluated during render — referencing it up
  // here would throw a temporal-dead-zone ReferenceError.

  // While editing, adding/removing/moving classes is only saved on Save, so
  // leaving the form with such changes must ask first. A plain new booking
  // asks once 2+ classes are picked.
  const unsavedEditChanges =
    editContext !== null &&
    (pendingSlots.some((s) => s.scheduleId == null) ||
      editContext.rowIds.some(
        (id) => !pendingSlots.some((s) => s.scheduleId === id),
      ));
  const needsDiscardConfirm = editContext
    ? unsavedEditChanges
    : pendingSlots.length > 1;

  const handleRemoveSlot = useCallback((index: number) => {
    setPendingSlots((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const discardAndCloseTentativeModal = useCallback(() => {
    setTentativeModalOpen(false);
    setPendingSlots([]);
    setCustomerFormData(DEFAULT_CUSTOMER_FORM(currentUserName));
    setEditContext(null);
    setAddingSlotMode(false);
    // Back to the panel's "select a slot" empty state rather than leaving a
    // stale slot's details on screen after its booking form is dismissed.
    setSelectedSlot(null);
  }, [currentUserName]);

  // Closing (X / Cancel / Esc / click-away) throws the whole batch away, so
  // ask first when more than one class has been picked, or when an edit has
  // unsaved class changes (added / removed / moved classes).
  const handleCloseTentativeModal = useCallback(() => {
    if (needsDiscardConfirm) {
      setDiscardPrompt({
        count: pendingSlots.length,
        title: editContext ? "Discard your changes?" : "Discard these classes?",
        message: editContext
          ? "You have unsaved changes to this booking's classes. Closing the form will throw them away."
          : `You have ${pendingSlots.length} classes selected for this customer. Closing the form will remove all of them.`,
        confirmLabel: editContext ? "Discard changes" : "Discard classes",
        run: discardAndCloseTentativeModal,
      });
      return;
    }
    discardAndCloseTentativeModal();
  }, [
    needsDiscardConfirm,
    pendingSlots.length,
    editContext,
    discardAndCloseTentativeModal,
  ]);

  const handleTentativeSuccess = useCallback(
    (batchId?: string) => {
      const message = editContext
        ? "✅ Tentative booking updated successfully."
        : pendingSlots.length > 1
          ? `✅ ${pendingSlots.length} tentative classes booked successfully.`
          : "✅ Tentative slot booked successfully.";
      showSuccessNotice(message);
      // Only the instructor(s) just booked actually changed -- a full
      // reload() would reset phase to "loading" and re-fetch every OTHER
      // instructor in the roster too, showing a disruptive full-page loading
      // screen (which would also hide the success toast above) for no
      // reason. Targeted refresh keeps this to a brief per-row skeleton on
      // just the affected instructor(s).
      const affectedIds = [...new Set(pendingSlots.map((s) => s.instructorId))];
      setJustBooked({
        name: customerFormData.customerName,
        phone: customerFormData.customerPhone,
        email: customerFormData.customerEmail,
        courseId:
          customerFormData.course && customerFormData.course !== NO_COURSE
            ? customerFormData.course
            : undefined,
        paymentStatus: customerFormData.paymentStatus,
        batchId,
        slots: pendingSlots.map((p) => ({
          date: p.date,
          startTime: p.startTime,
          endTime: p.endTime,
        })),
      });
      setTentativeModalOpen(false);
      setPendingSlots([]);
      setCustomerFormData(DEFAULT_CUSTOMER_FORM(currentUserName));
      setEditContext(null);
      setAddingSlotMode(false);
      setBookingIntent(null);
      refreshInstructors(affectedIds);
    },
    [
      refreshInstructors,
      editContext,
      pendingSlots,
      customerFormData,
      currentUserName,
      showSuccessNotice,
    ],
  );

  useEffect(() => {
    if (!addingSlotMode) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        setAddingSlotMode(false);
        setTentativeModalOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [addingSlotMode]);

  useEffect(() => {
    return () => {
      if (slotNoticeTimerRef.current) clearTimeout(slotNoticeTimerRef.current);
    };
  }, []);
  const searchRef = useRef<HTMLDivElement>(null);

  const config = data?.config ?? null;
  const dates = useMemo(() => data?.dates ?? [], [data]);
  // Full past+future window the timetables navigate over (`dates` above is
  // forward-only and feeds the roster's free-slot counts and sort order).
  const windowDates = useMemo(
    () => (data?.windowDates?.length ? data.windowDates : dates),
    [data, dates],
  );
  const timeStarts = useMemo(() => data?.timeStarts ?? [], [data]);

  // The roster's free-slot counts and sort order are measured over the first
  // month of the forward window; the timetables below navigate on their own.
  const activeMonth = dates[0]?.slice(0, 7) ?? "";
  const visibleDates = useMemo(
    () => dates.filter((d) => d.startsWith(activeMonth)),
    [dates, activeMonth],
  );
  const selectedDate = visibleDates[0] ?? null;

  // Expanded Schedule panel: an independent rolling 7-day window over the full
  // loaded range (past + future), navigated like Instructor Management's
  // "View Schedule" (<< < Today > >>). One shared control in the top bar moves
  // every instructor's timetable at once.
  const today = useMemo(() => istTodayISO(), []);
  const panelMinAnchor = windowDates[0] ?? today;
  const panelMaxAnchor =
    windowDates[Math.max(0, windowDates.length - 7)] ?? today;
  const panelAnchor = useMemo(() => {
    const raw = panelAnchorInput || today;
    if (raw < panelMinAnchor) return panelMinAnchor;
    if (raw > panelMaxAnchor) return panelMaxAnchor;
    return raw;
  }, [panelAnchorInput, today, panelMinAnchor, panelMaxAnchor]);
  const weekDates = useMemo(() => {
    const start = Math.max(0, windowDates.indexOf(panelAnchor));
    return windowDates.slice(start, start + 7);
  }, [windowDates, panelAnchor]);
  // The arrows and the date label update immediately; the (heavy) timetables
  // catch up in a lower-priority render so a click never waits on them.
  const deferredWeekDates = useDeferredValue(weekDates);
  const panelRangeLabel = useMemo(
    () => formatPanelRange(weekDates),
    [weekDates],
  );
  const canPanelPrev = panelAnchor > panelMinAnchor;
  const canPanelNext = panelAnchor < panelMaxAnchor;
  const shiftPanel = useCallback(
    (deltaDays: number) => {
      setPanelAnchorInput((current) => {
        const shifted = addDaysISO(current || today, deltaDays);
        if (shifted < panelMinAnchor) return panelMinAnchor;
        if (shifted > panelMaxAnchor) return panelMaxAnchor;
        return shifted;
      });
    },
    [today, panelMinAnchor, panelMaxAnchor],
  );
  const panelPrevWeek = useCallback(() => shiftPanel(-7), [shiftPanel]);
  const panelNextWeek = useCallback(() => shiftPanel(7), [shiftPanel]);
  const panelPrevDay = useCallback(() => shiftPanel(-1), [shiftPanel]);
  const panelNextDay = useCallback(() => shiftPanel(1), [shiftPanel]);
  const panelToday = useCallback(() => setPanelAnchorInput(today), [today]);

  useOutsideClick(searchRef, () => setSearchOpen(false));

  const rootRef = useRef<HTMLDivElement>(null);

  // Entering "pick a slot on the grid" mode (add-another-class) is easy to
  // miss if the grid is scrolled out of view or the user doesn't notice the
  // modal closed — scroll the grid into view and give it a visible
  // highlighted border for as long as picking mode is active, so it's
  // unmistakable where to click next.
  const gridWrapRef = useRef<HTMLDivElement>(null);
  // Each instructor's nameplate sticks just under the (also sticky) top bar
  // while its timetable scrolls; the bar's height varies with wrapping, so it
  // is measured into a CSS var the stylesheet offsets the nameplates by.
  const topbarRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = topbarRef.current;
    const root = rootRef.current;
    if (!el || !root) return;
    const apply = () =>
      root.style.setProperty("--sd-topbar-h", `${el.offsetHeight}px`);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [config]);
  useEffect(() => {
    if (addingSlotMode) {
      gridWrapRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    }
  }, [addingSlotMode]);

  // The expanded timetable is a copy of Instructor Management's grid, whose 7
  // day-columns fill the *visible panel*. Expose the grid's visible width as a CSS
  // var so .detail/.week-timetable size to the viewport, not the table.
  useLayoutEffect(() => {
    const el = gridWrapRef.current;
    if (!el) return;
    const apply = () =>
      el.style.setProperty("--gc-viewport-w", `${el.clientWidth}px`);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    window.addEventListener("resize", apply);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", apply);
    };
  }, [config]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      fetchDbZones(),
      // Tolerant: resolves to an empty set until the is_company_instructor
      // migration is applied, then becomes the rename-proof source of truth.
      fetchCompanyInstructorIds(),
      loadInstructorIndex(),
    ])
      .then(([zones, companyIds]) => {
        if (active) {
          setDbZones(zones);
          setCompanyIds(companyIds);
          setZoneError(null);
          warnOnCompanyInstructorZones(zones, companyIds);
        }
      })
      .catch((err: unknown) => {
        if (active)
          setZoneError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [loadInstructorIndex]);

  // Restore only the current account's explicitly added instructor IDs.
  // Configuration must be ready before loadInstructors() can fetch rows, and
  // both identity lookups must settle before an account-scoped key is safe.
  // The stored IDs are never rewritten from query results: a transient load
  // failure must leave the intended roster intact for the next reload.
  const restoredRosterKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (phase !== "ready" || !rosterIdentityReady) return;
    try {
      // Never migrate an unscoped roster to whichever account happens to
      // sign in first on a shared browser. Old search text is also discarded
      // so the persistence payload contains instructor IDs only.
      localStorage.removeItem(LEGACY_ROSTER_STORAGE_KEY);
      localStorage.removeItem(LEGACY_SEARCH_STORAGE_KEY);
    } catch {
      // Storage can be unavailable in restricted/private browser contexts.
    }
    if (
      !rosterStorageKey ||
      restoredRosterKeyRef.current === rosterStorageKey
    ) {
      return;
    }
    restoredRosterKeyRef.current = rosterStorageKey;
    try {
      const ids = parseStoredRoster(localStorage.getItem(rosterStorageKey));
      if (ids.length > 0) loadInstructors(ids);
    } catch {
      // Keep this visit session-only if storage is unavailable or corrupt.
    }
  }, [phase, rosterIdentityReady, rosterStorageKey, loadInstructors]);

  useEffect(() => {
    if (!helpOpen) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setHelpOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [helpOpen]);

  const toggleExpand = useCallback((id: string) => {
    setPendingExpandId(id);
    startExpandTransition(() => {
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    });
  }, []);

  // Opens a row without the way `toggleExpand` can work against the caller:
  // membership is read inside the updater, so an already-open row is left
  // alone. That matters because this is driven from an effect, and an effect
  // runs twice under StrictMode — a toggle would open the row and then shut
  // it again on the second pass, leaving the booking with no schedule at all.
  const expandRow = useCallback((id: string) => {
    setPendingExpandId(id);
    startExpandTransition(() => {
      setCollapsed((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    });
  }, []);

  // Opening a booking auto-opens that instructor's "Schedule" view.
  //
  // Every next step of the flow ("+ Add another class", "Change slot") tells
  // Sales to click a white (free) cell on the schedule, so the FIRST class should be
  // picked from the same view the later ones are, rather than having to be
  // chosen from a collapsed row and then re-opened mid-booking. Only the locked
  // instructor is on screen at this point (see the gridRows filter), so this
  // opens exactly the one row the booking belongs to.
  //
  // Keyed on `lockedInstructorId`, which is derived from the batch rather than
  // stored (see above), so it can only change when a booking starts or ends.
  // Re-running on an open row is a no-op, not a collapse.
  useEffect(() => {
    if (lockedInstructorId) expandRow(lockedInstructorId);
  }, [expandRow, lockedInstructorId]);

  // Clears the stale row id once its transition actually settles, so a
  // later render can't misread a leftover pendingExpandId as "still
  // pending" for some other reason.
  useEffect(() => {
    if (!isExpandTransitionPending) setPendingExpandId(null);
  }, [isExpandTransitionPending]);

  const pendingExpandRowId = isExpandTransitionPending ? pendingExpandId : null;

  // Opening a booking collapses the roster to the booked instructor and
  // expands that instructor's timetable in one commit (see
  // `expandedForRender`), so the grid's height changes exactly once. This ref
  // carries the scroll offset captured by `handleSlotSelect` across that
  // commit; the layout effect re-applies it BEFORE the browser paints, so the
  // viewport never visibly jumps while the booking panel opens. The clamp
  // guards the case where the page got shorter than the captured offset (the
  // browser would otherwise force a scroll to its new maximum).
  const preserveScrollRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const captured = preserveScrollRef.current;
    if (captured === null) return;
    preserveScrollRef.current = null;
    const maxScroll = Math.max(
      0,
      document.documentElement.scrollHeight - window.innerHeight,
    );
    const target = Math.min(captured, maxScroll);
    if (window.scrollY !== target) window.scrollTo(0, target);
  });

  // Hides the modal (formData/pendingSlots stay exactly as they are — both
  // live in this component, not the modal) and arms "pick another slot" mode.
  // handleSlotSelect appends the next clicked free slot to
  // pendingSlots and reopens the modal.
  const handleAddAnotherSlot = useCallback(() => {
    // Toggle: a second click turns continuous add mode off.
    if (addingSlotMode) {
      setAddingSlotMode(false);
      setKeepAdding(false);
      return;
    }
    setKeepAdding(true);
    setAddingSlotMode(true);
    // `tentativeModalOpen` is deliberately LEFT TRUE. This used to close the
    // form, which was fine when the form was a floating dialog over the grid:
    // hiding it just handed the screen back to the calendar. But the panel now
    // renders `selectedSlot` detail whenever the form is not open, and
    // `selectedSlot` still points at the class the user just booked - so
    // "+ Add another class" snapped the panel to "In this booking / Already
    // added to this booking", i.e. the summary of the class they were in the
    // middle of building. Keeping the form mounted leaves the customer form
    // and Selected Slots exactly where they were; the next free cell click
    // appends and the form updates in place. See handleSlotSelect's
    // `addingSlotMode` append branch.
    // Reuse the row's existing "Schedule" control so the next class is
    // picked from the same view Sales would reach by hand, and from where
    // other days are reachable via the shared date navigation. Safe on an
    // already-open row: expandRow only opens, so it can be called
    // unconditionally.
    if (lockedInstructorId) expandRow(lockedInstructorId);
  }, [addingSlotMode, expandRow, lockedInstructorId]);

  // "Change slot" on a conflicting class: same hide-the-modal / pick-on-the-
  // calendar flow as "+ Add another class", but remembers WHICH row is being
  // replaced so handleSlotSelect swaps it instead of appending.
  const handleChangeSlot = useCallback(
    (index: number) => {
      setReplacingSlotIndex(index);
      setTentativeModalOpen(false);
      setAddingSlotMode(true);
      if (lockedInstructorId) expandRow(lockedInstructorId);
    },
    [expandRow, lockedInstructorId],
  );

  const cancelAddingSlot = useCallback(() => {
    setAddingSlotMode(false);
    setKeepAdding(false);
    setTentativeModalOpen(true);
  }, []);

  // "Book classes" on a learner's service: the learner and service are known,
  // the slot is not. The intent prefills the booking form; the next free slot
  // the user clicks opens that form (see startFreshBooking). It stays armed
  // until the booking is saved or the banner is dismissed.
  const [bookingIntent, setBookingIntent] = useState<BookingIntent | null>(
    null,
  );
  // A learner opened from the panel's "Find learner" search. While set, the
  // panel shows that learner (and their History & orders) instead of the slot
  // or booking view; any calendar click, or the close button, clears it.
  const [lookupTarget, setLookupTarget] = useState<LookupTarget | null>(null);
  // "Edit slots" on an order in History & orders: the class to open once its
  // instructor's schedule has loaded into the grid.
  const [pendingEdit, setPendingEdit] = useState<{
    blockId: number;
    instrId: string;
    details: Record<string, unknown> | null;
  } | null>(null);
  const intentForm = useCallback(
    (intent: BookingIntent, address = "") => ({
      ...DEFAULT_CUSTOMER_FORM(currentUserName, address),
      ...intentToFormFields(intent),
    }),
    [currentUserName],
  );
  const cancelBookingIntent = useCallback(() => {
    setBookingIntent(null);
    setCustomerFormData(DEFAULT_CUSTOMER_FORM(currentUserName));
  }, [currentUserName]);

  // Roster persistence is keyed by the account-scoped storage key, which only
  // exists once useCurrentAdmin()/useCurrentUser() have resolved (that
  // requires a network round trip to the get-current-user edge function).
  // "Add instructor" used to call updateStoredRoster() directly, so clicking
  // before that resolved was a SILENT no-op: the instructor appeared on the
  // grid but was never written, and vanished on the next reload. Buffer the
  // intent here and flush it as soon as the key becomes available.
  const pendingRosterRef = useRef<{ id: string; shouldInclude: boolean }[]>([]);

  const updateStoredRoster = useCallback(
    (id: string, shouldInclude: boolean) => {
      if (!rosterStorageKey) {
        pendingRosterRef.current.push({ id, shouldInclude });
        return;
      }
      try {
        const ids = new Set(
          parseStoredRoster(localStorage.getItem(rosterStorageKey)),
        );
        if (shouldInclude) ids.add(id);
        else ids.delete(id);

        if (ids.size > 0) {
          localStorage.setItem(rosterStorageKey, JSON.stringify([...ids]));
        } else {
          localStorage.removeItem(rosterStorageKey);
        }
      } catch {
        // The dashboard remains usable for this session without storage.
      }
    },
    [rosterStorageKey],
  );

  useEffect(() => {
    if (!rosterStorageKey) return;
    const pending = pendingRosterRef.current;
    if (pending.length === 0) return;
    pendingRosterRef.current = [];
    for (const { id, shouldInclude } of pending) {
      updateStoredRoster(id, shouldInclude);
    }
  }, [rosterStorageKey, updateStoredRoster]);

  const addRosterInstructor = useCallback(
    (id: string) => {
      updateStoredRoster(id, true);
      loadInstructors([id]);
    },
    [loadInstructors, updateStoredRoster],
  );

  const removeRosterInstructor = useCallback(
    (id: string) => {
      updateStoredRoster(id, false);
      removeInstructor(id);
      // Also stop pinning its polygon on the map (see mapAdded below).
      setMapAddedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    },
    [removeInstructor, updateStoredRoster],
  );

  const addToCompare = (id: string) => {
    addRosterInstructor(id);
    setCompareIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setSearchOpen(false);
  };

  const addFromMap = useCallback(
    (id: string) => {
      addRosterInstructor(id);
      setMapAddedIds((prev) => new Set(prev).add(id));
      setCompareIds((prev) =>
        prev.length > 0 && !prev.includes(id) ? [...prev, id] : prev,
      );
    },
    [addRosterInstructor],
  );

  const removeFromCompare = useCallback((id: string) => {
    setCompareIds((prev) => prev.filter((x) => x !== id));
  }, []);

  const toggleRoster = (id: string) => {
    if (data?.instructors.some((i) => i.id === id)) removeRosterInstructor(id);
    else addRosterInstructor(id);
  };

  const handleLocation = useCallback(
    (lat: number, lng: number, label: string) => {
      setLocSearch({ lat, lng, label });
    },
    [],
  );

  const clearLocation = useCallback(() => {
    setLocSearch(null);
  }, []);

  const allInstructors = data?.allInstructors ?? EMPTY_LIGHT;

  // Polygons of active instructors only: an on-break / inactive instructor's
  // area must not be drawn on the map, matched by a location search, or added
  // from a polygon popup. allInstructors (the light index) already holds only
  // active instructors; until it has loaded the zones stay "loading" rather
  // than flashing unfiltered.
  const dbZones = useMemo<DbZone[] | null>(() => {
    if (rawDbZones === null || allInstructors.length === 0) return null;
    const activeIds = new Set(allInstructors.map((i) => i.id));
    return rawDbZones.filter((z) => activeIds.has(z.instructorId));
  }, [rawDbZones, allInstructors]);

  const instructorsById = useMemo(() => {
    const map = new Map<string, InstructorRow>();
    if (!data) return map;
    for (const i of data.instructors) map.set(i.id, i);
    return map;
  }, [data]);

  const lockedInstructorName = lockedInstructorId
    ? (instructorsById.get(lockedInstructorId)?.name ?? "")
    : "";

  // Zones come from `instructor_service_zones`, which is already keyed by
  // Instructor id, so a name match is exact by construction — the KML
  // spelling-alias table is no longer needed on this read path.
  const zoneIdByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const z of dbZones ?? [])
      if (!map.has(z.name)) map.set(z.name, z.instructorId);
    return map;
  }, [dbZones]);

  const locMatch = useMemo<{
    ids: string[];
    zones: string[];
    via: "polygon" | "none";
    zoneIds: Map<string, string>;
    // instructorId -> km from the pin to the edge of their polygon, for the
    // instructors who are NOT inside it but within the nearby radius. These
    // are appended after the inside matches in `ids`/`zones`/`zoneIds`.
    nearbyKm: Map<string, number>;
  } | null>(() => {
    if (!locSearch || !dbZones) return null;
    // Polygon-only by design: an instructor matches when the searched point
    // falls inside their `instructor_service_zones` polygon. There is no
    // centroid/radius fallback — no zone row is a point, so it could never
    // contribute a match.
    //
    // `dbZones` comes from `fetchDbZones()` with no options, which excludes
    // rough polygons (see zones-db.ts). That is deliberate and is the only
    // reason this loop needs no `isRough` test of its own: a provisional
    // onboarding boundary must never be able to auto-match a customer, and
    // filtering at the single read point makes that impossible to forget here
    // or in any future caller. Do not pass `includeRough` on this path.
    //
    // Status: an instructor's polygon is matched regardless of status, so a
    // location-matched on-break instructor is returned here and then rendered
    // with a break badge via workingOnMap. They are not bookable
    // (isBookable requires status === "active", and availability.ts
    // isInstructorActive() does the same), so their slots are never proposed.
    // Inactive instructors never reach this point — isDisabled() removes them
    // from workingOnMap/visibleInstructors and from name search.
    //
    // Company instructors are Ops-assigned backups and are skipped even if a
    // zone is ever drawn for them. The `is_company_instructor` flag is
    // authoritative; the name list covers the window before that migration is
    // applied, and any zone whose Instructor.name changed. `z.name` is the
    // authoritative `Instructor.name` (see zones-db.ts), not the KML spelling.
    //
    // Nearby: an instructor whose polygon does NOT contain the pin but whose
    // nearest edge is within `nearby_radius_km` (app_settings booking_flow)
    // is listed after the inside matches, closest first. Same eligibility
    // rules as above (no rough polygons, no company instructors).
    const pin = { lat: locSearch.lat, lng: locSearch.lng };
    const radiusKm = config?.nearby_radius_km ?? DEFAULT_NEARBY_RADIUS_KM;
    const eligible = dbZones.filter(
      (z) =>
        !isCompanyInstructorId(z.instructorId, companyIds) &&
        !isCompanyInstructor(z.name),
    );
    const insideNames = eligible
      .filter((z) => pointInPolygon(pin, z.coords))
      .map((z) => z.name);
    const insideSet = new Set(insideNames);
    const nearbyZones = eligible
      .filter((z) => !insideSet.has(z.name))
      .map((z) => ({ z, km: distanceToPolygonKm(pin, z.coords) }))
      .filter(({ km }) => km <= radiusKm)
      .sort((a, b) => a.km - b.km)
      .slice(0, config?.nearby_max_results ?? DEFAULT_NEARBY_MAX_RESULTS);
    const names = [...insideNames, ...nearbyZones.map(({ z }) => z.name)];
    const nearbyKm = new Map<string, number>();
    for (const { z, km } of nearbyZones) nearbyKm.set(z.instructorId, km);
    const ids: string[] = [];
    const zoneIds = new Map<string, string>();
    for (const name of names) {
      const id = zoneIdByName.get(name);
      if (!id) continue;
      zoneIds.set(name, id);
      if (!ids.includes(id)) ids.push(id);
    }
    return {
      ids,
      zones: names,
      via: names.length ? "polygon" : "none",
      zoneIds,
      nearbyKm,
    };
  }, [locSearch, dbZones, companyIds, zoneIdByName, config]);

  // Staged load: Area instructors first, so the most relevant rows appear as
  // soon as possible; the (capped) Nearby instructors are fetched only after
  // the area batch has settled, instead of one large simultaneous request.
  const areaIdsKey = locMatch
    ? locMatch.ids.filter((id) => !locMatch.nearbyKm.has(id)).join(",")
    : "";
  const nearbyIdsKey = locMatch
    ? locMatch.ids.filter((id) => locMatch.nearbyKm.has(id)).join(",")
    : "";
  useEffect(() => {
    if (areaIdsKey) loadInstructors(areaIdsKey.split(","));
  }, [areaIdsKey, loadInstructors]);
  const areaBatchSettled = !(data?.loading ?? []).some((li) =>
    areaIdsKey.split(",").includes(li.id),
  );
  useEffect(() => {
    if (nearbyIdsKey && areaBatchSettled) {
      loadInstructors(nearbyIdsKey.split(","));
    }
  }, [nearbyIdsKey, areaBatchSettled, loadInstructors]);

  const locResult = useMemo(() => {
    if (!locMatch || !dbZones) return null;
    const zoneByName = new Map(dbZones.map((z) => [z.name, z]));
    const instrs: InstructorRow[] = [];
    const instrColors: Record<string, string> = {};
    const zoneInfo: Record<
      string,
      { color: string; instructorName: string; rawName: string }
    > = {};
    for (const name of locMatch.zones) {
      const instructorId = locMatch.zoneIds.get(name);
      const instr = instructorId
        ? instructorsById.get(instructorId)
        : undefined;
      if (!instr) continue;
      let color = instrColors[instr.id];
      if (!color) {
        color = LOCATION_COLORS[instrs.length % LOCATION_COLORS.length];
        instrColors[instr.id] = color;
        instrs.push(instr);
      }
      zoneInfo[name] = {
        color,
        instructorName: instr.name,
        rawName: zoneByName.get(name)?.rawName ?? name,
      };
    }
    return {
      instrs,
      zones: locMatch.zones,
      via: locMatch.via,
      nearbyKm: locMatch.nearbyKm,
      instrColors,
      zoneInfo,
    };
  }, [locMatch, dbZones, instructorsById]);

  // Instructors added from a polygon popup on the map. They are pinned: their
  // polygon stays drawn on the map even when "Show all polygons" is off (with or
  // without a location search), and during a search they are listed with the
  // matches. Instructors that are already matches are left to the match logic.
  //
  // The polygons come straight from the zones, not from loaded instructor data,
  // so a freshly added one is drawn at once rather than after its schedule has
  // finished loading; only the list/count need the loaded row.
  const mapAdded = useMemo(
    () =>
      deriveMapAdded<InstructorRow>({
        zones: dbZones,
        mapAddedIds,
        matchedIds: new Set((locResult?.instrs ?? []).map((i) => i.id)),
        matchedCount: locResult?.instrs.length ?? 0,
        instructorsById,
        palette: LOCATION_COLORS,
      }),
    [dbZones, mapAddedIds, locResult, instructorsById],
  );
  const mapPinnedZones = useStableJson(mapAdded.zones);

  const rowColors = useMemo(() => {
    const m = new Map(Object.entries(locResult?.instrColors ?? {}));
    // Colours for map-added rows only matter next to a search's matches.
    if (locSearch) for (const [id, c] of mapAdded.colorById) m.set(id, c);
    return m;
  }, [locResult, locSearch, mapAdded]);

  // Nameplate tag for a location search: inside the instructor's polygon
  // ("Area instructor") or just outside it within the radius ("Nearby
  // instructor", with the distance to their nearest edge).
  const rowTags = useMemo(() => {
    const map = new Map<string, { label: string; nearby: boolean }>();
    for (const i of locResult?.instrs ?? []) {
      const km = locResult?.nearbyKm.get(i.id);
      map.set(
        i.id,
        km === undefined
          ? { label: "Area instructor", nearby: false }
          : { label: `Nearby instructor · ${km.toFixed(1)} km`, nearby: true },
      );
    }
    if (locSearch) {
      for (const i of mapAdded.instrs) {
        map.set(i.id, { label: "Added from map", nearby: false });
      }
    }
    return map;
  }, [locResult, locSearch, mapAdded]);

  // Stable identity: a fresh object per render made the map rebuild every
  // overlay (and re-fit the view) on every dashboard re-render.
  const locPoint = useMemo(
    () => (locSearch ? { lat: locSearch.lat, lng: locSearch.lng } : null),
    [locSearch],
  );

  const mapMatchedNames = useStableJson(
    locResult?.zones ?? EMPTY_MATCHED_NAMES,
  );
  const mapZoneInfo = useStableJson(locResult?.zoneInfo ?? EMPTY_ZONE_INFO);

  const locStatus: LocateStatus = useMemo(() => {
    if (!locSearch) return "idle";
    if (dbZones === null) return "loading";
    if (locResult && locResult.instrs.length > 0) return "found";
    return "none";
  }, [locSearch, dbZones, locResult]);

  const toggleSelectRow = useCallback((id: string) => {
    setSelectedRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // The roster persists across reloads, so it can
  // grow large over many sessions if instructors are never explicitly
  // removed -- a reload then restores everything ever added, which reads as
  // "all my past searches suddenly appeared" if it's been a while. Reset
  // clears the roster along with filters/search/selection/sort/location, so
  // it's a genuine single "back to a clean slate" action.
  const resetDashboard = () => {
    const ids = data?.instructors.map((i) => i.id) ?? [];
    for (const id of ids) removeInstructor(id);
    if (rosterStorageKey) {
      try {
        localStorage.removeItem(rosterStorageKey);
      } catch {
        // The in-memory reset still succeeds when storage is unavailable.
      }
    }
    setFilter("");
    setSearchOpen(false);
    setCollapsed(new Set());
    setCompareIds([]);
    setMapAddedIds(new Set());
    setSort("distance");
    setSelectedRows(new Set());
    setBookingIntent(null);
    clearLocation();
  };

  // Historically on-break instructors that were matched by location or added by
  // name were shown with a break badge. They are no longer shown at all (the
  // data loaders and the zone list drop everything that is not active), so
  // this set is always empty. It is kept only so the many "bookable OR
  // working" checks below keep reading the same way.
  const workingOnMap = useMemo(() => {
    const set = new Set<string>();
    if (locSearch) {
      for (const i of locResult?.instrs ?? []) {
        if (!isBookable(i)) set.add(i.id);
      }
    }
    for (const i of data?.instructors ?? []) {
      if (!isBookable(i) && !isDisabled(i)) set.add(i.id);
    }
    return set;
  }, [locSearch, locResult, data]);

  // The search bar is only ever for FINDING an instructor to add (via
  // searchResults below) -- it must never also filter what the grid shows,
  // or typing a new name to add hides every already-added instructor that
  // doesn't happen to match, making them look removed.
  const visibleInstructors = useMemo(() => {
    let roster: InstructorRow[];
    if (locSearch) {
      const matched = locResult?.instrs ?? [];
      const matchedIds = new Set(matched.map((i) => i.id));
      const extras = (data?.instructors ?? []).filter(
        (i) => mapAddedIds.has(i.id) && !matchedIds.has(i.id),
      );
      roster = [...matched, ...extras];
    } else {
      roster = data?.instructors ?? [];
    }
    return roster.filter((i) => isBookable(i) || workingOnMap.has(i.id));
  }, [data, locSearch, locResult, workingOnMap, mapAddedIds]);

  const searchResults = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return [];
    // Only excludes disabled instructors — an on-break instructor typed by
    // name should still be findable (see isDisabled/isBookable comment).
    return allInstructors
      .filter((i) => !isDisabled(i) && i.name.toLowerCase().includes(q))
      .slice(0, 8);
  }, [allInstructors, filter]);

  const [locCollapsed, setLocCollapsed] = useState(() => {
    try {
      return localStorage.getItem(MAP_COLLAPSED_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });
  const toggleLocCollapsed = useCallback(() => {
    setLocCollapsed((c) => {
      const next = !c;
      try {
        localStorage.setItem(MAP_COLLAPSED_STORAGE_KEY, String(next));
      } catch {
        // Storage unavailable — persistence just won't work this session.
      }
      return next;
    });
  }, []);

  const compareInstructors = useMemo(() => {
    if (!data) return [];
    return compareIds
      .map((id) => data.instructors.find((i) => i.id === id))
      .filter((i): i is InstructorRow => Boolean(i));
  }, [data, compareIds]);
  const inSelectionMode = compareIds.length > 0;

  // Bookable (full-hour) free-slot count on the selected date, used anywhere a
  // NUMBER is shown ("X free"), so it always agrees with windowTotals and the
  // weekly timetable.
  const bookableCounts = useMemo(() => {
    const map = new Map<string, number>();
    if (!selectedDate || !data) return map;
    for (const instr of data.instructors) {
      if (!isBookable(instr) && !workingOnMap.has(instr.id)) continue;
      map.set(
        instr.id,
        data.freeGrid.get(instr.id)?.get(selectedDate)?.length ?? 0,
      );
    }
    return map;
  }, [data, selectedDate, workingOnMap]);

  const sortBookableCounts = useMemo(() => {
    const map = new Map<string, number>();
    if (!selectedDate || !data) return map;
    for (const instr of data.instructors) {
      if (!isBookable(instr) && !workingOnMap.has(instr.id)) continue;
      map.set(
        instr.id,
        data.freeGrid.get(instr.id)?.get(selectedDate)?.length ?? 0,
      );
    }
    return map;
  }, [data, selectedDate, workingOnMap]);

  // Free-slot totals use freeGrid -- the strict "a full 1-hour class actually
  // fits here" grid -- so the number always matches the free slots the
  // weekly timetable shows (scattered 30-min gaps that can't fit a class are
  // not counted).
  const windowTotals = useMemo(() => {
    const map = new Map<string, number>();
    if (!data) return map;
    for (const instr of data.instructors) {
      if (!isBookable(instr) && !workingOnMap.has(instr.id)) continue;
      const instrDates = data.freeGrid.get(instr.id);
      let total = 0;
      for (const d of visibleDates) total += instrDates?.get(d)?.length ?? 0;
      map.set(instr.id, total);
    }
    return map;
  }, [data, visibleDates, workingOnMap]);

  const sortRoster = useCallback(
    (list: InstructorRow[]): InstructorRow[] => {
      const freeCount = (i: InstructorRow) => sortBookableCounts.get(i.id) ?? 0;
      const byStatus = (a: InstructorRow, b: InstructorRow) =>
        instructorDisplayRank(a) - instructorDisplayRank(b);
      switch (sort) {
        case "distance": {
          // Area instructors (no entry in nearbyKm) first, then Nearby by
          // distance, then instructors added from the map (not near the
          // address, so always last); ties fall back to the usual
          // status/free/name order.
          const matchedIds = new Set(
            (locResult?.instrs ?? []).map((i) => i.id),
          );
          const km = (i: InstructorRow) =>
            locationRank({
              searching: Boolean(locSearch),
              isMatch: matchedIds.has(i.id),
              nearbyKm: locResult?.nearbyKm.get(i.id),
            });
          return [...list].sort(
            (a, b) =>
              km(a) - km(b) ||
              byStatus(a, b) ||
              freeCount(b) - freeCount(a) ||
              a.name.localeCompare(b.name),
          );
        }
        case "alpha":
          return [...list].sort(
            (a, b) => byStatus(a, b) || a.name.localeCompare(b.name),
          );
        case "freeAsc":
          return [...list].sort(
            (a, b) =>
              byStatus(a, b) ||
              freeCount(a) - freeCount(b) ||
              a.name.localeCompare(b.name),
          );
        default:
          return [...list].sort(
            (a, b) =>
              byStatus(a, b) ||
              freeCount(b) - freeCount(a) ||
              a.name.localeCompare(b.name),
          );
      }
    },
    [sort, sortBookableCounts, locResult, locSearch],
  );

  const rows = useMemo(() => {
    return sortRoster(visibleInstructors);
  }, [visibleInstructors, sortRoster]);

  const blocksIndex = useMemo(() => {
    const map = new Map<string, Map<string, BlockDetail[]>>();
    if (!data) return map;
    for (const b of data.blocks) {
      let perDate = map.get(b.instructorId);
      if (!perDate) {
        perDate = new Map<string, BlockDetail[]>();
        map.set(b.instructorId, perDate);
      }
      const list = perDate.get(b.date) ?? [];
      list.push(b);
      perDate.set(b.date, list);
    }
    return map;
  }, [data]);

  // Declared here (after instructorsById/blocksIndex, not before) — this
  // needs both in its dependency array, and referencing a const before its
  // own declaration executes throws a ReferenceError (temporal dead zone),
  // not just a lint nit.
  // How many classes the order this booking is linked to still has. While a
  // booking is open this gates how many classes can be picked: an order of 10
  // with 5 booked elsewhere lets this booking hold 5, no more. The classes of
  // the booking being edited do not count against themselves.
  const { budget: classBudgetNow } = useOrderBudget(
    customerFormData.enrollmentId,
    editContext?.rowIds ?? [],
  );

  const handleSlotSelect = useCallback(
    (
      instrId: string,
      date: string,
      minute: number,
      free: boolean,
      info: SlotInfo,
    ) => {
      // Any single click selects the slot, so the side panel can show it.
      // A taken slot (booked / tentative / paused / unavailable) has nothing
      // to book, so it just displays its details -- no validation, no notice,
      // and it must not disturb an in-progress booking.
      setSelectedSlot({ instrId, date, minute, free, info });
      setLookupTarget(null);
      // The "Booking saved" card outranks slot details in the panel, so any
      // new selection has to retire it or the click would appear to do nothing.
      setJustBooked(null);
      if (!free) {
        // The booking form owns the side panel while it is open, so a taken
        // slot's details would never show until the form was closed. Hide the
        // form instead (pendingSlots / customerFormData / editContext live
        // here, so nothing is lost) -- the panel offers "Back to booking
        // form". A cell of the in-progress booking itself keeps the form.
        if (tentativeModalOpen && info.kind !== "pending") {
          setTentativeModalOpen(false);
        }
        return;
      }

      // Defence in depth for the one-instructor-per-booking lock. Other
      // instructors' rows aren't rendered while locked, so this should be
      // unreachable - but gridRows is a render-time filter, and a stale
      // render or a programmatic call must never be able to put a second
      // instructor into a booking.
      if (lockedInstructorId && instrId !== lockedInstructorId) {
        showSlotNotice(
          `This booking is for ${lockedInstructorName}. Cancel or submit it before booking a class with a different instructor.`,
        );
        return;
      }

      // Re-verify instructor is still available
      const instr = instructorsById.get(instrId);
      if (
        !instr ||
        instr.enabled === false ||
        (instr.status ?? "active") !== "active"
      ) {
        showSlotNotice("Instructor no longer available.");
        return;
      }

      // Check for existing tentative block on this slot. Tentative blocks
      // are status === "hold" AND isTentative === true (see resolveInfo's
      // own "hold" -> "Tentative" classification above).
      const existingTentative = blocksIndex
        .get(instrId)
        ?.get(date)
        ?.some(
          (b) =>
            b.status === "hold" && b.isTentative && b.startMinute === minute,
        );
      if (existingTentative) {
        showSlotNotice("Tentative block already exists for this slot.");
        return;
      }

      // Validate 1-hour block availability. A genuine overlap always
      // blocks here. A buffer-only conflict is only let through when
      // we're adding another class to an in-progress batch AND the
      // customer's already-entered phone actually waives it (chaining
      // back-to-back classes for the SAME learner) -- that's the one
      // case where opening the modal anyway is useful. A fresh
      // fresh click has no customer yet to justify that, so it would
      // always end up rejected at submit after a wasted form fill; show
      // the same notice a genuine overlap gets instead of opening the
      // modal. (validateSlotFresh still re-checks everything for real
      // right before submit, since the grid can change in the meantime.)
      const gapMinutes = Math.max(
        0,
        Math.floor(config?.instructor_gap_minutes ?? 0),
      );
      const conflict = classifySlotConflict(
        instrId,
        date,
        minute,
        gapMinutes,
        blocksIndex,
      );
      if (conflict.kind === "direct") {
        showSlotNotice(
          "This 1-hour slot is not fully available. Please select a different time.",
        );
        return;
      }
      if (conflict.kind === "buffer") {
        const waived =
          addingSlotMode &&
          bufferWaivedForCustomer(conflict, customerFormData.customerPhone);
        if (!waived) {
          showSlotNotice(
            `This slot doesn't have a full free hour — it's within the instructor's ${gapMinutes}-minute travel-gap buffer around another booking. Please select a different time.`,
          );
          // In continuous (keep-adding) mode, stay armed so Sales can just
          // click a different free cell instead of re-opening the toggle.
          if (addingSlotMode && !keepAdding) {
            setAddingSlotMode(false);
            setTentativeModalOpen(true);
          }
          return;
        }
      }

      // classifySlotConflict only ever looks at OTHER bookings
      // (blocksIndex) -- it has no idea about the instructor's own
      // Instructor.unavailability data, so a slot that's free of any
      // conflicting booking but still doesn't have a genuine free hour
      // because it runs into the instructor's own unavailability (or its
      // travel-gap buffer) fell all the way through as conflict.kind ===
      // "free" and got booked for real. The strict freeGrid (the same one
      // canBook1Hour/cell-half already uses for coloring) DOES account
      // for unavailability, so cross-check against it here too. Unlike a
      // buffer against another customer's booking, unavailability can
      // never be waived by anyone, so this is an unconditional block.
      if (
        conflict.kind === "free" &&
        !validateOneHourBlock(instrId, date, minute, data?.freeGrid ?? null)
      ) {
        showSlotNotice(
          "This slot doesn't have a full free hour available for this instructor. Please select a different time.",
        );
        if (addingSlotMode && !keepAdding) {
          setAddingSlotMode(false);
          setTentativeModalOpen(true);
        }
        return;
      }

      const startTime = minutesToTime(minute);
      const endTime = minutesToTime(minute + 60);
      const newSlot: SlotPick = {
        instructorId: instrId,
        instructorName: instr.name,
        date,
        startTime,
        endTime,
      };

      if (addingSlotMode) {
        // The order only has so many classes: do not take one more than it has
        // left (a replacement swaps a class, so it is always allowed).
        if (
          replacingSlotIndex === null &&
          moreAllowed(classBudgetNow, pendingSlots.length) === 0
        ) {
          showSlotNotice(
            `This order has no classes left to add (${classBudgetNow?.total} in total, ${classBudgetNow?.bookedElsewhere} already booked elsewhere).`,
          );
          setAddingSlotMode(false);
          setKeepAdding(false);
          setTentativeModalOpen(true);
          return;
        }
        // Task 19: adding another class to the SAME in-progress batch.
        // customerFormData is untouched — it's owned here, not by the
        // modal, so it survived the modal being hidden while this slot
        // was picked.
        // Overlap check, not just an exact-start-time match — e.g. an
        // already-selected 7:00-8:00 class must also block 7:30-8:30 for
        // the same instructor/date, even though their start times
        // differ. An exact-match-only check let both through, since
        // neither the freeGrid (unaware of anything not yet saved to the
        // DB) nor the old check caught the overlap.
        const newEnd = minute + 60;
        const overlapsExisting = pendingSlots.some((s, i) => {
          // The class being replaced is about to disappear, so it cannot
          // clash with its own replacement.
          if (i === replacingSlotIndex) return false;
          if (s.instructorId !== instrId || s.date !== date) return false;
          const sStart = timeToMinutes(s.startTime);
          const sEnd = timeToMinutes(s.endTime);
          return minute < sEnd && sStart < newEnd;
        });
        if (overlapsExisting) {
          showSlotNotice(
            "That slot overlaps with a class already in this booking.",
          );
          if (!keepAdding) {
            setAddingSlotMode(false);
            setTentativeModalOpen(true);
          }
          return;
        }
        if (
          replacingSlotIndex !== null &&
          replacingSlotIndex < pendingSlots.length
        ) {
          // "Change slot": swap the conflicting row in place, so its position
          // (Class N) and the rest of the batch are untouched.
          setPendingSlots((prev) =>
            prev.map((s, i) => (i === replacingSlotIndex ? newSlot : s)),
          );
          setAddingSlotMode(false);
          setTentativeModalOpen(true);
          return;
        }
        setPendingSlots((prev) => [...prev, newSlot]);
        // Continuous (toggle) mode: stay armed for the next free-cell click
        // unless the order has just run out of room for another class. A
        // single, one-off pick (toggle was never turned on) still ends here,
        // same as before.
        const roomLeft = moreAllowed(classBudgetNow, pendingSlots.length + 1);
        const roomAfterThis = roomLeft === null || roomLeft > 0;
        if (keepAdding && roomAfterThis) {
          showSlotNotice(
            "Class added. Keep tapping free cells to add more, or turn off “Adding classes”.",
          );
        } else {
          setAddingSlotMode(false);
          setTentativeModalOpen(true);
        }
        return;
      }

      // Fresh booking — reset to a clean single-slot batch and blank
      // customer form. Auto-fill address from map search if available.
      // Capture the current scroll offset first: the roster collapses to this
      // instructor and its schedule expands in the same commit below, and the
      // layout effect keyed on `preserveScrollRef` restores this offset before
      // paint so the page doesn't jump.
      if (
        bookingIntent &&
        customerFormData.enrollmentId === bookingIntent.enrollmentId &&
        moreAllowed(classBudgetNow, 0) === 0
      ) {
        showSlotNotice(
          `All ${classBudgetNow?.total} classes on this order are already booked. Open them with "Edit slots" in History & orders instead.`,
        );
        return;
      }
      const startFreshBooking = () => {
        preserveScrollRef.current = window.scrollY;
        setEditContext(null);
        setPendingSlots([newSlot]);
        setCustomerFormData(
          bookingIntent
            ? intentForm(bookingIntent, locSearch?.label ?? "")
            : DEFAULT_CUSTOMER_FORM(currentUserName, locSearch?.label ?? ""),
        );
        setTentativeModalOpen(true);
      };
      // This replaces the whole in-progress batch and blanks the customer
      // form, so confirm first when more than one class was already picked
      // (a stray click on a free slot used to wipe the set silently).
      if (needsDiscardConfirm) {
        setDiscardPrompt({
          count: pendingSlots.length,
          title: "Start a new booking?",
          message: editContext
            ? "You have unsaved changes to the booking you are editing. Starting a new booking from this slot will throw them away."
            : `You have ${pendingSlots.length} classes selected for this customer. Starting a new booking from this slot will remove all of them and clear the form.`,
          confirmLabel: editContext
            ? "Discard & start new"
            : "Remove & start new",
          run: startFreshBooking,
        });
        return;
      }
      startFreshBooking();
    },
    [
      config?.instructor_gap_minutes,
      showSlotNotice,
      instructorsById,
      blocksIndex,
      addingSlotMode,
      keepAdding,
      replacingSlotIndex,
      pendingSlots,
      editContext,
      needsDiscardConfirm,
      currentUserName,
      bookingIntent,
      intentForm,
      classBudgetNow,
      customerFormData.enrollmentId,
      customerFormData.customerPhone,
      data?.freeGrid,
      locSearch,
      lockedInstructorId,
      lockedInstructorName,
      tentativeModalOpen,
    ],
  );

  // Fresh re-check of a single pending slot's 1-hour availability, run
  // again right before submit (the grid may have changed since it was
  // added to the batch, possibly minutes ago). Unlike the click
  // gate, the customer's phone is known here (it's in the form by now),
  // so a buffer-only conflict can be resolved for real: waived if every
  // conflicting block is a Sales tentative hold for this same phone,
  // rejected otherwise.
  const validateSlotFresh = useCallback(
    (slot: SlotPick): { ok: boolean; reason?: string } => {
      const minute = timeToMinutes(slot.startTime);
      const gapMinutes = Math.max(
        0,
        Math.floor(config?.instructor_gap_minutes ?? 0),
      );
      const conflict = classifySlotConflict(
        slot.instructorId,
        slot.date,
        minute,
        gapMinutes,
        blocksIndex,
      );
      const ok = bufferWaivedForCustomer(
        conflict,
        customerFormData.customerPhone,
      );
      if (ok) {
        // classifySlotConflict only ever compares against OTHER bookings
        // (blocksIndex) -- it has no idea about the instructor's own
        // Instructor.unavailability data. A slot that's clear of any
        // conflicting booking can still fail to have a genuine free hour
        // because it runs into the instructor's own unavailability (or
        // its travel-gap buffer), which only the strict freeGrid (the
        // same one canBook1Hour/cell-half coloring already uses) knows
        // about. Without this cross-check a "half free, half on the
        // instructor's own break" slot silently created a real Schedule
        // row instead of being rejected.
        if (
          validateOneHourBlock(
            slot.instructorId,
            slot.date,
            minute,
            data?.freeGrid ?? null,
          )
        ) {
          return { ok: true };
        }
        return {
          ok: false,
          reason: "not fully available for this instructor",
        };
      }
      // Distinguishes *why* for the error message a sales agent actually
      // sees -- "no longer available" alone reads the same for a genuine
      // double-booking as for a buffer-only conflict with someone else's
      // booking, when only the latter is about the instructor needing
      // travel time, not the slot itself being taken.
      const reason =
        conflict.kind === "buffer"
          ? `within the instructor's ${gapMinutes}-minute travel-gap buffer around another booking`
          : "already booked";
      return { ok: false, reason };
    },
    [
      config?.instructor_gap_minutes,
      blocksIndex,
      customerFormData.customerPhone,
      data?.freeGrid,
    ],
  );

  // Bulk Add (copied from Instructor Management's "Bulk Add Schedules").
  //
  // Generated slots that land on a GREY cell (the instructor's unavailability or
  // a travel-gap buffer) are skipped and reported -- the DB conflict check in
  // the modal only knows about bookings, so it would have shown them as Free.
  // A slot that overlaps an actual booking is still appended: the modal shows
  // it as a Conflict and blocks submit until it is removed.
  const handleAddBulkSlots = useCallback(
    async (
      newSlots: SlotPick[],
    ): Promise<{ added: number; skipped: string[] }> => {
      if (!lockedInstructorId) {
        return { added: 0, skipped: ["No booking is in progress."] };
      }

      const gapMinutes = Math.max(
        0,
        Math.floor(config?.instructor_gap_minutes ?? 0),
      );
      const accepted: SlotPick[] = [];
      const skipped: string[] = [];
      for (const slot of newSlots) {
        if (slot.instructorId !== lockedInstructorId) {
          // skip silently like instructor management
          continue;
        }
        const minute = timeToMinutes(slot.startTime);
        const isFree = validateOneHourBlock(
          slot.instructorId,
          slot.date,
          minute,
          data?.freeGrid ?? null,
        );
        if (!isFree) {
          const conflict = classifySlotConflict(
            slot.instructorId,
            slot.date,
            minute,
            gapMinutes,
            blocksIndex,
          );
          if (conflict.kind !== "direct") {
            skipped.push(
              `${slot.date} ${slot.startTime}-${slot.endTime}: not available (instructor unavailable or travel-gap buffer)`,
            );
            continue;
          }
        }
        accepted.push(slot);
      }

      // An order of N classes takes at most N: keep what fits, say what was left out.
      const room = moreAllowed(classBudgetNow, pendingSlots.length);
      let toAdd = accepted;
      if (room !== null && accepted.length > room) {
        toAdd = accepted.slice(0, room);
        skipped.push(
          `Only ${room} more class${room === 1 ? "" : "es"} can be booked on this order (${classBudgetNow?.total} in total, ${(classBudgetNow?.bookedElsewhere ?? 0) + pendingSlots.length} used). ${accepted.length - room} not added.`,
        );
      }
      if (toAdd.length > 0) {
        setPendingSlots((prev) => [...prev, ...toAdd]);
      }

      return { added: toAdd.length, skipped };
    },
    [
      lockedInstructorId,
      config?.instructor_gap_minutes,
      data?.freeGrid,
      blocksIndex,
      classBudgetNow,
      pendingSlots.length,
    ],
  );

  // Edit an existing tentative booking: reopen the booking form loaded with
  // every class booked together, so the shared customer fields and each
  // class's date/time can be corrected in a single save. The booking is found
  // by batch_id when present (new bookings) and falls back to customer
  // phone+name (bookings made before batch_id existed). Who may edit is
  // decided in resolveInfo: the creator for any payment status, anyone for an
  // unpaid slot.
  const startEditBooking = useCallback(
    (action: NonNullable<SlotInfo["editAction"]>) => {
      const td = action.tentativeDetails ?? {};
      const batchId =
        typeof td.batch_id === "string" && td.batch_id ? td.batch_id : null;
      const phone = typeof td.phone === "string" ? td.phone : "";
      const name = typeof td.name === "string" ? td.name : "";

      const isTentativeHold = (b: BlockDetail) =>
        b.isTentative && (b.status === "hold" || b.status === "booked");
      const matchesBooking = (b: BlockDetail) => {
        if (b.instructorId !== action.instrId) return false;
        if (!isTentativeHold(b)) return false;
        const bd = b.rawTentativeDetails ?? {};
        const bBatch =
          typeof bd.batch_id === "string" && bd.batch_id ? bd.batch_id : null;
        // A request that carries a batch id only accepts rows with that same
        // id. Only when NEITHER side has one (legacy rows) fall back to the
        // customer identity.
        const sameBooking =
          batchId || bBatch
            ? bBatch === batchId
            : phone !== "" &&
              (typeof bd.phone === "string" ? bd.phone : "") === phone &&
              (typeof bd.name === "string" ? bd.name : "") === name;
        if (!sameBooking) return false;
        // The legacy phone+name fallback can pull in ANOTHER agent's class for
        // the same customer. Editing saves every row it loaded, so a row this
        // user may not edit must never be loaded (the clicked row was already
        // permission-checked).
        if (b.id === action.blockId) return true;
        return getTentativePermissions(
          {
            details: b.rawTentativeDetails,
            paymentStatus: b.paymentStatus,
            isTentative: b.isTentative,
          },
          tentativeActor,
        ).canEdit;
      };

      const siblings = (data?.blocks ?? [])
        .filter(matchesBooking)
        .sort((a, b) =>
          a.date === b.date
            ? a.startMinute - b.startMinute
            : a.date < b.date
              ? -1
              : 1,
        );
      // Guarantee the clicked row is present even if the batch/identity match
      // somehow missed it (e.g. it was the only row and had no details).
      if (!siblings.some((b) => b.id === action.blockId)) {
        const clicked = (data?.blocks ?? []).find(
          (b) => b.id === action.blockId,
        );
        if (clicked) siblings.unshift(clicked);
      }

      setEditContext({
        batchId,
        baseDetails: action.tentativeDetails,
        rowIds: siblings.map((b) => b.id),
      });
      setPendingSlots(
        siblings.map((b) => ({
          instructorId: b.instructorId,
          instructorName: instructorsById.get(b.instructorId)?.name ?? "",
          date: b.date,
          startTime: minutesToTime(b.startMinute),
          endTime: minutesToTime(b.endMinute),
          scheduleId: b.id,
        })),
      );
      setCustomerFormData({
        customerName: name,
        customerPhone: phone,
        // Keep the original creator: another agent editing an unpaid slot
        // must not take over (or strip) the creator's ownership.
        salesAgent:
          typeof td.sales_agent === "string" && td.sales_agent.trim()
            ? td.sales_agent
            : currentUserName,
        paymentStatus:
          td.payment_status === "half_paid" || td.payment_status === "full_paid"
            ? td.payment_status
            : "unpaid",
        paymentManual: td.payment_manual === true,
        customerAddress: typeof td.address === "string" ? td.address : "",
        course:
          typeof td.course === "string" && td.course ? td.course : NO_COURSE,
        customerEmail: typeof td.email === "string" ? td.email : undefined,
        enrollmentId:
          typeof td.enrollment_id === "string" ? td.enrollment_id : undefined,
        serviceLabel:
          typeof td.service_label === "string" ? td.service_label : undefined,
      });
      setSelectedSlot(null);
      setTentativeModalOpen(true);
    },
    [currentUserName, data?.blocks, instructorsById, tentativeActor],
  );

  // Opening a different booking to edit replaces the in-progress batch, so
  // ask first when more than one class is picked.
  const handleEditBooking = useCallback(
    (action: NonNullable<SlotInfo["editAction"]>) => {
      if (needsDiscardConfirm) {
        setDiscardPrompt({
          count: pendingSlots.length,
          title: "Open another booking?",
          message: editContext
            ? "You have unsaved changes to the booking you are editing. Opening another booking will throw them away."
            : `You have ${pendingSlots.length} classes selected for a new booking. Opening another booking to edit will remove all of them.`,
          confirmLabel: editContext ? "Discard & open" : "Remove & open",
          run: () => startEditBooking(action),
        });
        return;
      }
      startEditBooking(action);
    },
    [needsDiscardConfirm, pendingSlots.length, editContext, startEditBooking],
  );

  // "Edit slots" on an order: check the user may edit it, load the
  // instructor's schedule INCLUDING the classes' dates (the grid normally
  // starts tomorrow, so an earlier-dated class would not be there), then open
  // the normal edit flow for that booking (see the effect below).
  const editOrderSlots = useCallback(
    (slots: OrderSlot[]) => {
      const first = slots[0];
      if (!first) return;
      const perms = getTentativePermissions(
        {
          details: first.details,
          // Sales bookings write payment_status, Instructor Management
          // paid_info: read either.
          paymentStatus: slotPaymentStatus(first.details),
          isTentative: true,
        },
        tentativeActor,
      );
      if (!perms.canEdit) {
        showSlotNotice(perms.reason ?? "You can't edit this booking.");
        return;
      }
      setLookupTarget(null);
      setPendingEdit({
        blockId: first.id,
        instrId: first.instructorId,
        details: first.details,
      });
      const range = dateRangeOf(slots);
      const ids = [...new Set(slots.map((s) => s.instructorId))];
      if (range) loadInstructorRange(ids, range);
      else loadInstructors(ids);
    },
    [tentativeActor, showSlotNotice, loadInstructors, loadInstructorRange],
  );
  useEffect(() => {
    if (!pendingEdit) return;
    const loaded = (data?.blocks ?? []).some(
      (b) => b.id === pendingEdit.blockId,
    );
    if (loaded) {
      const req = pendingEdit;
      setPendingEdit(null);
      handleEditBooking({
        blockId: req.blockId,
        instrId: req.instrId,
        tentativeDetails: req.details,
      });
      return;
    }
    const t = window.setTimeout(() => {
      setPendingEdit(null);
      showSlotNotice(
        "Couldn't open that booking. Add the instructor to the dashboard and click the slot.",
      );
    }, 20000);
    return () => window.clearTimeout(t);
  }, [pendingEdit, data?.blocks, handleEditBooking, showSlotNotice]);

  // Lets Sales fix a wrong entry (e.g. a typo'd name/phone or a slot picked
  // by mistake) without needing Operations or Instructor Management —
  // this works regardless of payment status, since it's just removing a
  // mistaken hold.
  // Opens the in-app confirm dialog below rather than the browser's native
  // window.confirm() -- unstyled, doesn't match the app, and (unlike this
  // dialog) can't be dismissed by clicking outside or be given a real
  // destructive-action button.
  // pendingDelete also carries the OTHER classes booked together with this one
  // (same batch, same instructor, and only those this user may delete), so a
  // multi-class booking can be removed in one go instead of one click each.
  const [pendingDelete, setPendingDelete] = useState<{
    action: NonNullable<SlotInfo["deleteAction"]>;
    siblingIds: number[];
  } | null>(null);

  const handleDeleteTentative = useCallback(
    (action: NonNullable<SlotInfo["deleteAction"]>) => {
      const blocks = data?.blocks ?? [];
      const target = blocks.find((b) => b.id === action.blockId);
      const batchId =
        typeof target?.rawTentativeDetails?.batch_id === "string"
          ? target.rawTentativeDetails.batch_id
          : "";
      const siblingIds = batchId
        ? blocks
            .filter(
              (b) =>
                b.id !== action.blockId &&
                b.instructorId === action.instrId &&
                b.isTentative &&
                b.rawTentativeDetails?.batch_id === batchId &&
                getTentativePermissions(
                  {
                    details: b.rawTentativeDetails,
                    paymentStatus: b.paymentStatus,
                    isTentative: b.isTentative,
                  },
                  tentativeActor,
                ).canDelete,
            )
            .map((b) => b.id)
        : [];
      setPendingDelete({ action, siblingIds });
    },
    [data?.blocks, tentativeActor],
  );

  const confirmDeleteTentative = useCallback(
    async (scope: "one" | "all") => {
      const pending = pendingDelete;
      if (!pending) return;
      setPendingDelete(null);
      const ids =
        scope === "all"
          ? [pending.action.blockId, ...pending.siblingIds]
          : [pending.action.blockId];

      // Re-check against the database right now. The grid can be minutes old:
      // Operations may have confirmed the class, someone may have deleted it,
      // or it may have been handed over since this dialog was opened.
      // (The generated DB types predate tentative_details, hence the cast.)
      const { data: fresh, error: freshError } = (await supabase
        .from("Schedule")
        .select("id, isTentative, tentative_details")
        .in("id", ids)) as unknown as {
        data:
          | {
              id: number;
              isTentative: boolean | null;
              tentative_details: Record<string, unknown> | null;
            }[]
          | null;
        error: { message: string } | null;
      };
      if (freshError) {
        showSlotNotice(`Couldn't delete slot: ${freshError.message}`);
        return;
      }
      const deletable = (fresh ?? [])
        .filter(
          (r) =>
            r.isTentative === true &&
            getTentativePermissions(
              {
                details: r.tentative_details,
                isTentative: true,
              },
              tentativeActor,
            ).canDelete,
        )
        .map((r) => r.id);
      if (deletable.length === 0) {
        showSlotNotice(
          "This slot has changed since you opened it (confirmed, already deleted, or no longer yours). Refreshed.",
        );
        refreshInstructors([pending.action.instrId]);
        return;
      }

      // isTentative = true again on the delete itself, so a class confirmed
      // in the instant between the check and the delete is still protected.
      const { data: deleted, error } = await supabase
        .from("Schedule")
        .delete()
        .in("id", deletable)
        .eq("isTentative", true)
        .select("id");
      if (error) {
        showSlotNotice(`Couldn't delete slot: ${error.message}`);
        return;
      }
      const count = deleted?.length ?? 0;
      const skipped = ids.length - count;
      showSuccessNotice(
        count === 1
          ? "Tentative slot deleted."
          : `${count} tentative classes deleted.`,
      );
      if (skipped > 0) {
        showSlotNotice(
          `${skipped} class${skipped === 1 ? " was" : "es were"} not deleted (already changed or not yours).`,
        );
      }
      refreshInstructors([pending.action.instrId]);
    },
    [
      pendingDelete,
      refreshInstructors,
      showSlotNotice,
      showSuccessNotice,
      tentativeActor,
    ],
  );

  // Start booking classes for one of a learner's services. Replaces any
  // in-progress booking, so confirm first when 2+ classes are picked.
  const startBookingForService = useCallback(
    (intent: BookingIntent) => {
      const begin = () => {
        setBookingIntent(intent);
        setEditContext(null);
        setPendingSlots([]);
        setAddingSlotMode(false);
        setTentativeModalOpen(false);
        setSelectedSlot(null);
        setJustBooked(null);
        setCustomerFormData(intentForm(intent));
      };
      if (needsDiscardConfirm) {
        setDiscardPrompt({
          count: pendingSlots.length,
          title: "Start booking for this service?",
          message: editContext
            ? "You have unsaved changes to the booking you are editing. Starting a new booking will throw them away."
            : `You have ${pendingSlots.length} classes selected for another booking. Starting this one will remove all of them.`,
          confirmLabel: "Discard & continue",
          run: begin,
        });
        return;
      }
      begin();
    },
    [needsDiscardConfirm, pendingSlots.length, editContext, intentForm],
  );

  // Link a saved tentative slot, and every class booked together with it, to
  // one of the learner's services. Re-checks the database first (the grid can
  // be stale) and only touches rows that are still tentative and editable.
  const linkSlotToService = useCallback(
    async (customer: SlotCustomer, choice: ServiceChoice) => {
      const blocks = data?.blocks ?? [];
      const target = blocks.find((b) => b.id === customer.scheduleId);
      if (!target) {
        showSlotNotice("Couldn't find that slot. Refresh and try again.");
        return;
      }
      const batchId =
        typeof target.rawTentativeDetails?.batch_id === "string"
          ? target.rawTentativeDetails.batch_id
          : "";
      const ids = batchId
        ? blocks
            .filter(
              (b) =>
                b.instructorId === target.instructorId &&
                b.isTentative &&
                b.rawTentativeDetails?.batch_id === batchId,
            )
            .map((b) => b.id)
        : [target.id];

      const { data: fresh, error: freshError } = (await supabase
        .from("Schedule")
        .select("id, isTentative, tentative_details")
        .in("id", ids)) as unknown as {
        data:
          | {
              id: number;
              isTentative: boolean | null;
              tentative_details: Record<string, unknown> | null;
            }[]
          | null;
        error: { message: string } | null;
      };
      if (freshError) {
        showSlotNotice(`Couldn't link the service: ${freshError.message}`);
        return;
      }
      const editable = (fresh ?? []).filter(
        (r) =>
          r.isTentative === true &&
          getTentativePermissions(
            { details: r.tentative_details, isTentative: true },
            tentativeActor,
          ).canEdit,
      );
      if (editable.length === 0) {
        showSlotNotice(
          "This slot has changed since you opened it, so it can't be linked. Refreshed.",
        );
        refreshInstructors([target.instructorId]);
        return;
      }

      const patch = serviceLinkPatch(choice);
      let linked = 0;
      for (const r of editable) {
        const { data: updated, error } = (await supabase
          .from("Schedule")
          .update({
            tentative_details: { ...(r.tentative_details ?? {}), ...patch },
          } as never)
          .eq("id", r.id)
          .eq("isTentative", true)
          .select("id")) as unknown as {
          data: { id: number }[] | null;
          error: { message: string } | null;
        };
        if (error) {
          showSlotNotice(`Couldn't link the service: ${error.message}`);
          break;
        }
        linked += updated?.length ?? 0;
      }
      if (linked > 0) {
        if (!choice.silent) {
          showSuccessNotice(
            linked === 1
              ? `Slot linked to ${choice.serviceLabel}.`
              : `${linked} classes linked to ${choice.serviceLabel}.`,
          );
        }
        // Update the open panel at once; the grid refresh follows.
        setSelectedSlot((prev) =>
          prev && prev.info.customer
            ? {
                ...prev,
                info: {
                  ...prev.info,
                  customer: {
                    ...prev.info.customer,
                    enrollmentId: choice.enrollmentId,
                    serviceLabel: choice.serviceLabel,
                    paymentStatus: choice.paymentStatus,
                  },
                },
              }
            : prev,
        );
        refreshInstructors([target.instructorId]);
      }
    },
    [
      data?.blocks,
      refreshInstructors,
      showSlotNotice,
      showSuccessNotice,
      tentativeActor,
    ],
  );

  const resolveInfo = useMemo(() => {
    const gap = config?.instructor_gap_minutes ?? 0;
    const g = Math.max(0, Math.floor(gap));
    return (
      instrId: string,
      date: string,
      minute: number,
      free: boolean,
    ): SlotInfo => {
      const instr = instructorsById.get(instrId);
      const name = instr?.name ?? "";
      const timeLabel = `${minutesToTime(minute)}–${minutesToTime(minute + (config?.gridMinutes ?? 30))}`;

      const unavail = (instr?.unavailability ?? null) as
        unknown[] | null | undefined;
      const weekday = dateToWeekdayLower(date);
      const blockedByUnavail =
        unavail != null && isTimeUnavailable(unavail, date, weekday, minute);
      const unavailReason = () => {
        if (!Array.isArray(unavail)) return "";
        for (const u of unavail) {
          if (!isTimeUnavailable([u], date, weekday, minute)) continue;
          const r = (u as Record<string, unknown>)?.reason;
          if (typeof r === "string" && r.trim()) return r.trim();
        }
        return "";
      };

      // Task 19 multi-class batch state (pendingSlots) lives in this
      // component, not the DB — the grid otherwise has zero visibility
      // into slots the user has already picked for the in-progress
      // booking but not yet submitted. Checked ahead of everything else
      // below so it takes priority over whatever the DB-derived
      // free/busy state says.
      // While "Change slot" is replacing a class, that class is about to
      // disappear: it must not render as Selected or block its own replacement.
      const sameInstrDate = pendingSlots.filter(
        (s, i) =>
          i !== replacingSlotIndex &&
          s.instructorId === instrId &&
          s.date === date,
      );
      // Matches BOTH 30-minute grid cells inside the pending slot's full
      // 1-hour span [startMinute, endMinute) — not just the cell exactly
      // at its start minute. That was the earlier bug: only the first
      // half-hour of a selected class showed blue, since the check
      // required minute === startTime instead of "falls within the
      // range".
      const pendingIndex = pendingSlots.findIndex(
        (s, i) =>
          i !== replacingSlotIndex &&
          s.instructorId === instrId &&
          s.date === date &&
          minute >= timeToMinutes(s.startTime) &&
          minute < timeToMinutes(s.endTime),
      );
      if (pendingIndex !== -1) {
        const s = pendingSlots[pendingIndex];
        return {
          title: `Selected — Class ${pendingIndex + 1}`,
          detail: [
            `${minutesToTime(timeToMinutes(s.startTime))}–${minutesToTime(timeToMinutes(s.endTime))}`,
            `Instructor: ${name}`,
            "Already added to this booking.",
          ],
          kind: "pending",
          deleteAction: null,
        };
      }
      if (addingSlotMode && free) {
        const newStart = minute;
        const newEnd = minute + 60;
        const overlapsPending = sameInstrDate.some((s) => {
          const sStart = timeToMinutes(s.startTime);
          const sEnd = timeToMinutes(s.endTime);
          return newStart < sEnd && sStart < newEnd;
        });
        if (overlapsPending) {
          return {
            title: "Overlaps a class already in this booking",
            detail: [timeLabel, `Instructor: ${name}`],
            kind: "pending-blocked",
            deleteAction: null,
          };
        }
      }

      if (free) {
        return {
          title: "Free",
          detail: [timeLabel, `Instructor: ${name}`],
          kind: "free",
          deleteAction: null,
        };
      }

      const slotLen = config?.gridMinutes ?? 30;
      const blocks = blocksIndex.get(instrId)?.get(date) ?? [];
      let cover: BlockDetail | null = null;
      let coverIsDirect = false;
      for (const b of blocks) {
        if (b.status === "cancelled" || b.status === "rejected") continue;
        // A "direct" match means `minute` literally falls inside this
        // block's own [startMinute, endMinute) span — this is a real,
        // unambiguous booking/paused/etc. A block only reachable via its
        // gap gap-extended window (buffer reach) is a weaker, secondary
        // match. When two blocks sit back-to-back (e.g. a paused class
        // immediately followed by a real booking for the next hour), the
        // second block's own direct start can fall inside the FIRST
        // block's gap-extended reach — so taking whichever block matches
        // first in array order (the old behavior) could show the second
        // block's own real time as "buffer for [first block]" instead of
        // its actual status. A direct match always wins over a
        // buffer-only match, regardless of iteration order.
        const isDirect = minute >= b.startMinute && minute < b.endMinute;
        const isBufferReach =
          b.startMinute - g < minute + slotLen && minute < b.endMinute + g;
        if (!isDirect && !isBufferReach) continue;
        if (cover && coverIsDirect) break; // already found the strongest possible match
        if (!cover || isDirect) {
          cover = b;
          coverIsDirect = isDirect;
        }
      }

      if (cover) {
        const blockTime = `${minutesToTime(cover.startMinute)}–${minutesToTime(cover.endMinute)}`;
        const isBuffer =
          minute < cover.startMinute || minute >= cover.endMinute;
        // A "booked" row can still be a tentative hold: Instructor
        // Management's own tentative-booking feature (and some legacy
        // data) writes status:"booked" + isTentative:true instead of the
        // Sales Dashboard's status:"hold" + isTentative:true — same
        // meaning (a hold, not a real confirmed class), different status
        // value. isTentative is the authoritative flag regardless of which
        // flow created the row, so it takes priority over the status
        // string for BOTH "booked" and "hold"; "completed" is excluded on
        // purpose (a class that already happened is real regardless of any
        // leftover isTentative flag).
        const isSalesTentative =
          cover.isTentative === true &&
          (cover.status === "hold" || cover.status === "booked");
        const scheduleBlock = (
          statusLabel: string,
        ): SlotInfo["scheduleBlock"] => {
          if (isBuffer || timeStarts.length === 0) return undefined;
          const firstMinute = timeStarts[0];
          const visibleEnd = timeStarts[timeStarts.length - 1] + slotLen;
          const anchorMinute = Math.max(
            firstMinute,
            firstMinute +
              Math.floor((cover.startMinute - firstMinute) / slotLen) * slotLen,
          );
          if (minute !== anchorMinute || anchorMinute >= visibleEnd) {
            return undefined;
          }
          const span = Math.max(
            1,
            Math.ceil(
              (Math.min(cover.endMinute, visibleEnd) - anchorMinute) / slotLen,
            ),
          );
          return {
            customerName: cover.learnerName || "Scheduled class",
            lessonNumber: cover.lessonNumber,
            startMinute: cover.startMinute,
            endMinute: cover.endMinute,
            statusLabel,
            span,
          };
        };

        if (
          (cover.status === "booked" && !isSalesTentative) ||
          cover.status === "completed"
        ) {
          const detail = [blockTime, `Instructor: ${name}`];
          if (cover.learnerName)
            detail.push(
              `Learner: ${cover.learnerName}${
                cover.lessonNumber != null
                  ? ` (Class ${cover.lessonNumber})`
                  : ""
              }`,
            );
          if (cover.area) detail.push(`${ADDRESS_DETAIL_PREFIX}${cover.area}`);
          if (cover.courseName) detail.push(`Course: ${cover.courseName}`);
          return {
            title: isBuffer
              ? `Buffer for ${cover.status === "booked" ? "Booked" : "Completed"} class`
              : cover.status === "booked"
                ? "Booked class"
                : "Completed class",
            detail,
            kind: isBuffer ? "default" : "booked",
            deleteAction: null,
            card: isBuffer
              ? undefined
              : buildSlotCard({
                  startMinute: cover.startMinute,
                  endMinute: cover.endMinute,
                  instructor: name,
                  learner: cover.learnerName,
                  lessonNumber: cover.lessonNumber,
                  phone: displayPhone(cover.learnerPhone),
                  location: cover.area,
                  course: cover.courseName,
                  // Real classes carry no tentative-only fields — Instructor
                  // Management shows these as N/A for a confirmed class.
                  description: "",
                  lead: "",
                  payment: "",
                  status: cover.status === "booked" ? "Booked" : "Completed",
                  extra:
                    cover.status === "completed"
                      ? [
                          ...(cover.startedAt
                            ? [
                                {
                                  label: "Started",
                                  value: fmtStamp(cover.startedAt),
                                },
                              ]
                            : []),
                          ...(cover.endedAt
                            ? [
                                {
                                  label: "Ended",
                                  value: fmtStamp(cover.endedAt),
                                },
                              ]
                            : []),
                        ]
                      : undefined,
                }),
            customer: isBuffer ? undefined : realClassCustomer(cover),
            scheduleBlock: scheduleBlock(
              cover.status === "booked"
                ? "Booked"
                : cover.startedAt && cover.endedAt
                  ? "Done (OTP)"
                  : "Done (manual)",
            ),
          };
        }
        if (
          cover.status === "pending_payment" ||
          cover.status === "hold" ||
          isSalesTentative
        ) {
          // pending_payment (and a "hold"/"booked" row that isn't flagged
          // isTentative) is a real learner-side booking mid payment — not
          // something Sales/Instructor-Management created as a hold, never
          // overridable here, and shown as "booked" (purple), not
          // "tentative" (yellow).
          if (!isSalesTentative) {
            return {
              title: isBuffer
                ? "Buffer for Pending Payment slot"
                : "Payment pending",
              detail: isBuffer
                ? [blockTime, `Instructor: ${name}`]
                : [
                    blockTime,
                    `Instructor: ${name}`,
                    "Slot is on hold until payment completes.",
                  ],
              kind: isBuffer ? "default" : "booked",
              deleteAction: null,
              card: isBuffer
                ? undefined
                : buildSlotCard({
                    startMinute: cover.startMinute,
                    endMinute: cover.endMinute,
                    instructor: name,
                    learner: cover.learnerName,
                    lessonNumber: cover.lessonNumber,
                    phone: displayPhone(cover.learnerPhone),
                    location: cover.area,
                    course: cover.courseName,
                    description: "",
                    lead: "",
                    payment: "Payment pending",
                    status: "On hold until payment completes",
                  }),
              panelDetail: isBuffer
                ? undefined
                : ["Slot is on hold until payment completes."],
              customer: isBuffer ? undefined : realClassCustomer(cover),
              scheduleBlock: scheduleBlock("Payment pending"),
            };
          }
          if (isBuffer) {
            return {
              title: "Buffer for Tentative slot",
              detail: [blockTime, `Instructor: ${name}`],
              kind: "default",
              deleteAction: null,
            };
          }
          // The actual tentative slot itself (not its buffer). Payment
          // status gates both the label and who may edit — default to
          // "unpaid" only if the field is missing entirely (shouldn't happen
          // for a real tentative row, but favors allowing the edit over
          // silently hiding it).
          const paymentStatus = cover.paymentStatus ?? "unpaid";
          const tentativeCourseLabel =
            typeof cover.rawTentativeDetails?.course_name === "string" &&
            cover.rawTentativeDetails.course_name !== "None"
              ? cover.rawTentativeDetails.course_name
              : "";
          const isUnpaid = paymentStatus === "unpaid";
          // Same fields (and the same cover.learnerName/area/courseName
          // already computed from tentative_details) the "booked" branch
          // above shows — a tentative hold has a real customer attached
          // too, and a sales agent hovering it needs to see who, not just
          // that a slot is taken.
          const tentativeDetail = [blockTime, `Instructor: ${name}`];
          if (cover.learnerName)
            tentativeDetail.push(`Learner: ${cover.learnerName}`);
          if (cover.area)
            tentativeDetail.push(`${ADDRESS_DETAIL_PREFIX}${cover.area}`);
          if (cover.courseName)
            tentativeDetail.push(`Course: ${cover.courseName}`);
          // Edit / delete rules live in tentativePermissions.ts (one place, unit
          // tested): the creator -- matched by account id when the booking
          // recorded one, else by name -- or a super admin may delete; they
          // or anyone, while the slot is unpaid, may edit. Fails closed when
          // the creator is unknown or the viewer is still loading.
          const perms = getTentativePermissions(
            {
              details: cover.rawTentativeDetails,
              paymentStatus: cover.paymentStatus,
              isTentative: true,
            },
            tentativeActor,
          );
          const canDelete = perms.canDelete;
          const canEdit = perms.canEdit;
          if (isUnpaid) {
            tentativeDetail.push("Unpaid — anyone can edit this booking.");
          }
          if (perms.viaSuperAdmin) {
            tentativeDetail.push(
              "Super admin — you can edit or delete this booking.",
            );
          }
          if (!canDelete && perms.reason) {
            tentativeDetail.push(perms.reason);
          }
          // Keep the panel's existing hold notes (edit/creator) alongside
          // the card, so nothing the panel showed before is lost.
          const panelNotes = tentativeDetail.filter(
            (line) =>
              line !== blockTime &&
              !line.startsWith("Instructor: ") &&
              !line.startsWith("Learner: ") &&
              !line.startsWith(ADDRESS_DETAIL_PREFIX) &&
              !line.startsWith("Course: "),
          );
          return {
            title: isUnpaid ? "🟡 Tentative (Unpaid)" : "Tentative",
            detail: tentativeDetail,
            kind: "tentative",
            panelDetail: panelNotes,
            card: buildSlotCard({
              startMinute: cover.startMinute,
              endMinute: cover.endMinute,
              instructor: name,
              learner: cover.learnerName,
              lessonNumber: cover.lessonNumber,
              phone: displayPhone(cover.learnerPhone),
              location: cover.area,
              // Sales saves the chosen course as `course_name`; a description
              // (Instructor Management holds) is shown on its own row.
              course: tentativeCourseLabel,
              description: cover.courseName,
              lead: cover.rawTentativeDetails?.leadName
                ? String(cover.rawTentativeDetails.leadName)
                : "",
              service:
                typeof cover.rawTentativeDetails?.service_label === "string"
                  ? cover.rawTentativeDetails.service_label
                  : "",
              status: "Tentative (hold)",
              payment:
                paymentStatus === "full_paid"
                  ? "Full paid"
                  : paymentStatus === "half_paid"
                    ? "Half paid"
                    : paymentStatus === "unpaid"
                      ? "Unpaid"
                      : paymentStatus,
            }),
            deleteAction: canDelete
              ? {
                  blockId: cover.id,
                  instrId,
                  customerName:
                    typeof cover.rawTentativeDetails?.name === "string" &&
                    cover.rawTentativeDetails.name
                      ? cover.rawTentativeDetails.name
                      : "this customer",
                }
              : null,
            // Creator: any payment status. Anyone else: unpaid slots only.
            editAction: canEdit
              ? {
                  blockId: cover.id,
                  instrId,
                  tentativeDetails: cover.rawTentativeDetails,
                }
              : null,
            scheduleBlock: scheduleBlock("Tentative"),
            scheduleId: cover.id,
            batchId:
              typeof cover.rawTentativeDetails?.batch_id === "string" &&
              cover.rawTentativeDetails.batch_id
                ? cover.rawTentativeDetails.batch_id
                : undefined,
            // Every tentative hold gets the Learner section. Holds made in
            // Instructor Management carry no phone, so the section then looks
            // the learner up by name instead.
            customer: {
              name:
                typeof cover.rawTentativeDetails?.name === "string" &&
                cover.rawTentativeDetails.name
                  ? cover.rawTentativeDetails.name
                  : cover.learnerName,
              phone:
                typeof cover.rawTentativeDetails?.phone === "string" &&
                cover.rawTentativeDetails.phone
                  ? cover.rawTentativeDetails.phone
                  : cover.learnerPhone,
              scheduleId: cover.id,
              instructorId: instrId,
              canEdit,
              enrollmentId:
                typeof cover.rawTentativeDetails?.enrollment_id === "string"
                  ? cover.rawTentativeDetails.enrollment_id
                  : undefined,
              serviceLabel:
                typeof cover.rawTentativeDetails?.service_label === "string"
                  ? cover.rawTentativeDetails.service_label
                  : undefined,
              course: tentativeCourseLabel || cover.courseName,
              courseId:
                typeof cover.rawTentativeDetails?.course === "string" &&
                cover.rawTentativeDetails.course !== NO_COURSE
                  ? cover.rawTentativeDetails.course
                  : undefined,
              email:
                typeof cover.rawTentativeDetails?.email === "string"
                  ? cover.rawTentativeDetails.email
                  : undefined,
              paymentStatus:
                paymentStatus === "half_paid" || paymentStatus === "full_paid"
                  ? paymentStatus
                  : "unpaid",
              paymentManual: cover.rawTentativeDetails?.payment_manual === true,
            },
          };
        }
        if (cover.status === "paused") {
          return {
            title: isBuffer ? "Buffer for Paused class" : "Paused",
            detail: isBuffer
              ? [blockTime, `Instructor: ${name}`]
              : [
                  blockTime,
                  `Instructor: ${name}`,
                  ...(cover.notes ? [`Reason: ${cover.notes}`] : []),
                ],
            kind: isBuffer ? "default" : "paused",
            deleteAction: null,
            // The full class card, like a booked class: who, where, which
            // course, plus why it is paused.
            card: isBuffer
              ? undefined
              : buildSlotCard({
                  startMinute: cover.startMinute,
                  endMinute: cover.endMinute,
                  instructor: name,
                  learner: cover.learnerName,
                  lessonNumber: cover.lessonNumber,
                  phone: displayPhone(cover.learnerPhone),
                  location: cover.area,
                  course: cover.courseName,
                  description: "",
                  lead: "",
                  payment: "",
                  status: "Paused",
                  extra: pauseRows(cover.pauseReason, cover.notes),
                }),
            customer: isBuffer ? undefined : realClassCustomer(cover),
            scheduleBlock: scheduleBlock(
              cover.pauseReason.toLowerCase() === "payment"
                ? "Payment due"
                : "Paused",
            ),
          };
        }
        // Funnel direct-booking holds use status="tentative" with no
        // tentative_details (and isTentative false, so the sales-tentative
        // branch above never matches them). Payment completed at booking
        // time; ops approval moves them booked/cancelled via review-booking.
        if (cover.status === "tentative") {
          const detail = [blockTime, `Instructor: ${name}`];
          if (cover.learnerName) detail.push(`Learner: ${cover.learnerName}`);
          if (cover.area) detail.push(`${ADDRESS_DETAIL_PREFIX}${cover.area}`);
          if (cover.courseName) detail.push(`Course: ${cover.courseName}`);
          detail.push("Funnel booking — awaiting ops approval.");
          return {
            title: "Funnel booking (Tentative)",
            detail,
            kind: "tentative",
            deleteAction: null,
            card: buildSlotCard({
              startMinute: cover.startMinute,
              endMinute: cover.endMinute,
              instructor: name,
              learner: cover.learnerName,
              lessonNumber: cover.lessonNumber,
              phone: displayPhone(cover.learnerPhone),
              location: cover.area,
              course: cover.courseName,
              description: "",
              lead: "",
              payment: "Paid via funnel",
            }),
            scheduleBlock: scheduleBlock("Tentative"),
          };
        }
        return {
          title: cap(cover.status),
          detail: [blockTime, `Instructor: ${name}`],
          kind: "default",
          deleteAction: null,
          // Whatever the status, show the class's details, not just the time.
          card: isBuffer
            ? undefined
            : buildSlotCard({
                startMinute: cover.startMinute,
                endMinute: cover.endMinute,
                instructor: name,
                learner: cover.learnerName,
                lessonNumber: cover.lessonNumber,
                phone: displayPhone(cover.learnerPhone),
                location: cover.area,
                course: cover.courseName,
                description: "",
                lead: "",
                payment: "",
                status: sentenceCase(cover.status.replace(/_/g, " ")),
                extra: pauseRows(cover.pauseReason, cover.notes),
              }),
          customer: isBuffer ? undefined : realClassCustomer(cover),
          scheduleBlock: scheduleBlock(cap(cover.status)),
        };
      }

      if (blockedByUnavail) {
        return {
          title: "Unavailable",
          detail: [
            timeLabel,
            `Instructor: ${name}`,
            ...(unavailReason()
              ? [`Reason: ${unavailReason()}`]
              : ["Instructor marked this time unavailable."]),
          ],
          kind: "unavailable",
          deleteAction: null,
          card: [
            {
              label: "Time",
              value: `${minutesTo12Hour(minute)} — ${minutesTo12Hour(minute + (config?.gridMinutes ?? 30))}`,
            },
            { label: "Instructor", value: name || "N/A" },
            { label: "Status", value: "Unavailable" },
            {
              label: "Reason",
              value: unavailReason() || "Marked unavailable by the instructor",
            },
          ],
        };
      }

      // The cell itself is clear, yet it is not free: a full class starting here
      // would run into the next booking, its travel-gap buffer, or the
      // instructor's own unavailability. That is still a buffer / unavailability
      // reason, so it is grey and says so -- white means free, nothing else.
      if (config?.slotStart && config?.slotEnd) {
        const openMin = timeToMinutes(config.slotStart);
        const closeMin = timeToMinutes(config.slotEnd);
        const classMin = config.slotDurationMinutes ?? 60;
        if (minute >= openMin && minute + classMin <= closeMin) {
          const conflict = classifySlotConflict(
            instrId,
            date,
            minute,
            g,
            blocksIndex,
          );
          return {
            title: "Not enough time for a full class",
            detail: [
              timeLabel,
              `Instructor: ${name}`,
              conflict.kind === "direct"
                ? `A ${classMin}-minute class starting here would overlap another booking.`
                : conflict.kind === "buffer"
                  ? `A ${classMin}-minute class starting here would run into the ${g}-minute travel gap around another booking.`
                  : `A ${classMin}-minute class starting here would run into the instructor's unavailable time.`,
            ],
            kind: "default",
            deleteAction: null,
          };
        }
      }

      // Outside the bookable window (or no config): no reason to show, and not
      // shaded.
      return {
        title: "Not bookable",
        detail: [timeLabel, `Instructor: ${name}`],
        kind: "idle",
        deleteAction: null,
      };
    };
  }, [
    config,
    instructorsById,
    blocksIndex,
    pendingSlots,
    addingSlotMode,
    replacingSlotIndex,
    tentativeActor,
    displayPhone,
    timeStarts,
  ]);

  // A locked booking shows only its own instructor's row, so there is no
  // other instructor left to click while picking the next class. This
  // is a render-time filter ONLY - `rows`/`visibleInstructors` (and the
  // persisted roster behind them) are untouched, so the full grid comes back
  // untouched the moment the booking ends.
  const gridRows = useMemo(() => {
    const base =
      compareIds.length === 0 ? rows : sortRoster(compareInstructors);
    if (!lockedInstructorId) return base;
    return base.filter((i) => i.id === lockedInstructorId);
  }, [compareIds, compareInstructors, rows, sortRoster, lockedInstructorId]);

  // Instructors currently on the grid, for the map popup's "already added".
  const dashboardIds = useMemo(
    () => new Set(gridRows.map((i) => i.id)),
    [gridRows],
  );

  // Guarantees the timeline (06:00 column onward) always starts exactly
  // where the Instructor column ends, for any name length. The table's own
  // auto column-sizing can't be trusted here: browsers don't reliably feed a
  // box's true content width back into the table's intrinsic-width algorithm
  // — so a sufficiently long name can render wider than the column the
  // browser decided to allocate, spilling into the first time column.
  // Measuring the actual rendered content width (scrollWidth, which reports
  // the true extent even when it overflows the box) and handing the table an
  // explicit min-width sidesteps that unreliable inference entirely.
  //
  // The +1 is load-bearing, not slack. scrollWidth is an INTEGER: the real
  // min-content width is fractional (measured 346.547px for `test_dp`). When
  // the min-width lands a hair UNDER the fractional min-content, the two cells
  // in that one column stop agreeing — <th> takes its specified min-width
  // exactly while <td> is floored up by its own intrinsic width — and the
  // header's time lines sit a fraction of a pixel off the body's, which is
  // visible as a ragged seam down the grid. +1 puts min-width safely back on
  // the ">= intrinsic" side of that boundary, which is the only state in which
  // the header and body cells are guaranteed to resolve to one width. It is
  // derived from the content width, not from the applied width, so the column
  // still shrinks correctly when a shorter name replaces a longer one.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const cells = root.querySelectorAll<HTMLElement>(".instructor-cell");
    let widest = 0;
    cells.forEach((cell) => {
      if (cell.scrollWidth > widest) widest = cell.scrollWidth;
    });
    if (widest > 0) {
      root.style.setProperty("--instr-col-width", `${widest + 1}px`);
    }
  }, [gridRows]);

  // Instructors whose schedules are still being fetched. The empty state must
  // wait for these: otherwise "No instructors loaded yet" renders underneath a
  // "Loading schedule…" row while a newly added instructor is in flight.
  const loadingRows = (data?.loading ?? []).filter(
    (li) => !lockedInstructorId || li.id === lockedInstructorId,
  );

  // Instructors whose fetch failed. Rendered as in-grid rows (name + reason +
  // Retry) so a failure is never masked by the "No instructors loaded yet"
  // empty state, which is what used to happen because `data.errors` was
  // written but never read by the UI.
  const errorRows = useMemo<SalesErrorRow[]>(() => {
    const errors = data?.errors ?? {};
    const names = data?.names;
    return Object.entries(errors)
      .map(([id, message]) => ({
        id,
        name: names?.get(id) ?? "",
        message,
      }))
      .filter((r) => !lockedInstructorId || r.id === lockedInstructorId);
  }, [data, lockedInstructorId]);

  const retryLoadInstructor = useCallback(
    (id: string) => {
      loadInstructors([id]);
    },
    [loadInstructors],
  );

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && searchResults.length > 0)
      toggleRoster(searchResults[0].id);
    if (e.key === "Escape") {
      setSearchOpen(false);
      setFilter("");
    }
  };

  if (phase === "loading") {
    return (
      <div className="sales-dashboard-root" data-theme="light" ref={rootRef}>
        <main className="shell">
          <div className="state dashboard-loading-state">
            <LoadingSpinner size="sm" className="dashboard-loading-spinner" />
            <span>Loading availability…</span>
          </div>
        </main>
      </div>
    );
  }

  if (phase === "error" || !data) {
    return (
      <div className="sales-dashboard-root" data-theme="light" ref={rootRef}>
        <main className="shell">
          <div className="state error">
            <p>
              Couldn&apos;t load availability: {errorMsg ?? "unknown error"}
            </p>
            <button type="button" onClick={() => void reload()}>
              Retry
            </button>
          </div>
        </main>
      </div>
    );
  }

  if (!config) return null;

  const fromLabel = shortDate(dates[0]);

  return (
    <div className="sales-dashboard-root" data-theme="light" ref={rootRef}>
      <main className="shell">
        <header className="topbar" ref={topbarRef}>
          <div className="topbar-title-row">
            <div
              className="detail-month-nav"
              aria-label="Timetable date navigation"
            >
              <button
                type="button"
                className="detail-month-btn"
                onClick={panelPrevWeek}
                disabled={!canPanelPrev}
                aria-label="Show previous week in all timetables"
                title="Previous week"
              >
                <ChevronsLeft aria-hidden="true" />
              </button>
              <button
                type="button"
                className="detail-month-btn"
                onClick={panelPrevDay}
                disabled={!canPanelPrev}
                aria-label="Show previous day in all timetables"
                title="Previous day"
              >
                <ChevronLeft aria-hidden="true" />
              </button>
              <button
                type="button"
                className="detail-today-btn"
                onClick={panelToday}
                title="Jump to today"
              >
                Today
              </button>
              <button
                type="button"
                className="detail-month-btn"
                onClick={panelNextDay}
                disabled={!canPanelNext}
                aria-label="Show next day in all timetables"
                title="Next day"
              >
                <ChevronRight aria-hidden="true" />
              </button>
              <button
                type="button"
                className="detail-month-btn"
                onClick={panelNextWeek}
                disabled={!canPanelNext}
                aria-label="Show next week in all timetables"
                title="Next week"
              >
                <ChevronsRight aria-hidden="true" />
              </button>
              <span className="detail-month-label">{panelRangeLabel}</span>
            </div>
          </div>
          <div className="topbar-legend" aria-label="Schedule status legend">
            <span className="tt-legend-item">
              <span className="h-2 w-2 rounded-sm bg-indigo-500" />
              Booked
            </span>
            <span className="tt-legend-item">
              <span className="h-2 w-2 rounded-sm bg-amber-400" />
              Tentative
            </span>
            <span className="tt-legend-item">
              <span className="h-2 w-2 rounded-sm bg-blue-500" />
              Ongoing
            </span>
            <span className="tt-legend-item">
              <span className="h-2 w-2 rounded-sm bg-emerald-500" />
              Done (OTP)
            </span>
            <span className="tt-legend-item">
              <span className="h-2 w-2 rounded-sm bg-orange-400" />
              Done (manual)
            </span>
            <span className="tt-legend-item">
              <span className="h-2 w-2 rounded-sm bg-slate-500" />
              Paused
            </span>
            <span className="tt-legend-item">
              <span className="h-2 w-2 rounded-sm bg-red-500" />
              Payment Due
            </span>
          </div>
          <div className="topbar-row">
            <div className="controls">
              <div className="controls-row">
                <select
                  className="sort-select"
                  value={sort}
                  onChange={(e) => {
                    setSort(e.target.value as SortKey);
                  }}
                  aria-label="Sort instructors"
                >
                  <option value="distance">
                    Filter (Area → Nearby by distance)
                  </option>
                  <option value="freeDesc">Filter (Most free slots)</option>
                  <option value="freeAsc">Filter (Least free slots)</option>
                  <option value="alpha">Filter (A → Z)</option>
                </select>

                <div className="search" ref={searchRef}>
                  <input
                    type="search"
                    placeholder="Search or compare instructors…"
                    value={filter}
                    onChange={(e) => {
                      setFilter(e.target.value);
                      setSearchOpen(true);
                    }}
                    onFocus={() => {
                      setSearchOpen(true);
                      void loadInstructorIndex();
                    }}
                    onKeyDown={onSearchKeyDown}
                    aria-label="Search instructors by name"
                  />
                  {searchOpen && searchResults.length > 0 && (
                    <ul className="suggest">
                      {searchResults.map((instr) => {
                        const inRoster =
                          data?.instructors.some((i) => i.id === instr.id) ??
                          false;
                        const isLoading =
                          data?.loading.some((i) => i.id === instr.id) ?? false;
                        return (
                          <li
                            key={instr.id}
                            className={
                              inRoster ? "suggest-row added" : "suggest-row"
                            }
                          >
                            <button
                              type="button"
                              className="suggest-main"
                              onClick={() => toggleRoster(instr.id)}
                            >
                              <span className="suggest-name-wrap">
                                <span className="suggest-name">
                                  {instr.name}
                                </span>
                                {statusNote(instr) && (
                                  <span className="break-badge">
                                    {statusNote(instr)}
                                  </span>
                                )}
                              </span>
                              <span className="suggest-btn">
                                {inRoster
                                  ? "✓ Added"
                                  : isLoading
                                    ? "Loading…"
                                    : "＋ Add"}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
                <button
                  type="button"
                  className="reset-dash"
                  onClick={resetDashboard}
                  aria-label="Reset dashboard"
                  title="Reset filters, search and selection"
                >
                  ↺ Reset
                </button>
                <button
                  type="button"
                  className="cal-btn icon-btn"
                  onClick={() => setHelpOpen(true)}
                  aria-label="Help"
                  title="How to use this dashboard"
                >
                  ?
                </button>
              </div>
            </div>
          </div>
        </header>

        {/* Find learner: its own full-width bar just under the top bar. The
            learner it opens is shown in the left column below. */}
        <FindLearnerSearch
          target={lookupTarget}
          onTarget={(t) => {
            setLookupTarget(t);
            // The booking form owns the panel while open: hide it (its state
            // lives here, so nothing is lost) for the learner view.
            if (t && tentativeModalOpen) setTentativeModalOpen(false);
          }}
        />

        {/* Two-column body: the calendar keeps its width and the slot panel
            takes the space to its right, instead of the booking form
            covering the grid. Mirrors InstructorSchedulePage's detail column. */}
        <div className="shell-body">
          {/* Slot panel. Sits on the LEFT of the calendar: a booking form
              for a free slot, that slot's details for a taken one, and a
              "select a slot" prompt when nothing is picked. Every cell is a
              single click now, so both cases come through this one handler. */}
          <div className="slot-side">
            {lookupTarget && (
              <FindLearnerResult
                target={lookupTarget}
                onClose={() => setLookupTarget(null)}
                onBookClasses={(intent) => {
                  setLookupTarget(null);
                  startBookingForService(intent);
                }}
                onEditSlots={editOrderSlots}
              />
            )}
            {!lookupTarget && (
              <aside className="slot-panel" aria-label="Slot panel">
                {!tentativeModalOpen &&
                  (pendingSlots.length > 0 || editContext !== null) && (
                    <button
                      type="button"
                      className="slot-panel-back-to-form"
                      onClick={() => setTentativeModalOpen(true)}
                      style={{
                        margin: "8px 12px 0",
                        padding: "6px 10px",
                        fontSize: 13,
                        fontWeight: 600,
                        border: "1px solid var(--gc-border)",
                        borderRadius: 6,
                        background: "transparent",
                        cursor: "pointer",
                      }}
                    >
                      ← Back to booking form
                    </button>
                  )}
                {tentativeModalOpen ? (
                  <TentativeBookingModal
                    variant="panel"
                    isOpen={tentativeModalOpen}
                    onClose={handleCloseTentativeModal}
                    onSuccess={handleTentativeSuccess}
                    slots={pendingSlots}
                    onRemoveSlot={handleRemoveSlot}
                    onAddAnotherSlot={handleAddAnotherSlot}
                    adding={addingSlotMode && replacingSlotIndex === null}
                    onChangeSlot={handleChangeSlot}
                    onAddBulkSlots={handleAddBulkSlots}
                    validateSlot={validateSlotFresh}
                    formData={customerFormData}
                    onFormDataChange={setCustomerFormData}
                    editContext={editContext}
                    classBudget={classBudgetNow}
                    currentUserId={tentativeActor.id}
                    actorName={currentUserName}
                    isSuperAdmin={Boolean(tentativeActor.isSuperAdmin)}
                  />
                ) : justBooked && justBooked.slots.length > 0 ? (
                  <div className="slot-panel-detail">
                    <div className="slot-panel-detail-top">
                      <span className="slot-panel-badge slot-panel-badge-tentative">
                        Booking saved
                      </span>
                      <button
                        type="button"
                        className="slot-panel-detail-close"
                        onClick={() => setJustBooked(null)}
                        aria-label="Dismiss"
                      >
                        ×
                      </button>
                    </div>
                    <SendSlotsWhatsApp
                      customerName={justBooked.name}
                      slots={justBooked.slots}
                      target={
                        justBooked.batchId
                          ? { batchId: justBooked.batchId }
                          : { scheduleIds: [] }
                      }
                      hasPhone={Boolean(normalizePhone(justBooked.phone))}
                    />
                    <SlotLearnerActions
                      onBookClasses={startBookingForService}
                      onEditSlots={editOrderSlots}
                      key={`booked-${justBooked.phone}`}
                      customer={{
                        name: justBooked.name,
                        phone: justBooked.phone,
                        email: justBooked.email,
                        courseId: justBooked.courseId,
                        course: "",
                        paymentStatus: justBooked.paymentStatus,
                      }}
                    />
                  </div>
                ) : selectedSlot ? (
                  <div className="slot-panel-detail">
                    <div className="slot-panel-detail-top">
                      <span
                        className={`slot-panel-badge slot-panel-badge-${selectedSlot.info.kind}`}
                      >
                        {SLOT_KIND_LABELS[selectedSlot.info.kind] ??
                          selectedSlot.info.kind}
                      </span>
                      <button
                        type="button"
                        className="slot-panel-detail-close"
                        onClick={() => setSelectedSlot(null)}
                        aria-label="Close slot details"
                      >
                        &times;
                      </button>
                    </div>
                    <h2 className="slot-panel-detail-title">
                      {selectedSlot.info.title}
                    </h2>
                    <p className="slot-panel-detail-when">
                      {instructorsById.get(selectedSlot.instrId)?.name ??
                        selectedSlot.instrId}{" "}
                      &middot; {selectedSlot.date} &middot;{" "}
                      {minutesToTime(selectedSlot.minute)}&ndash;
                      {minutesToTime(selectedSlot.minute + 60)}
                    </p>
                    {selectedSlot.info.card ? (
                      <>
                        <dl className="slot-panel-detail-list">
                          {selectedSlot.info.card.map((row, i) => (
                            <div className="slot-panel-detail-row" key={i}>
                              <dt>{row.label}</dt>
                              <dd>{row.value}</dd>
                            </div>
                          ))}
                        </dl>
                        {(selectedSlot.info.panelDetail?.length ?? 0) > 0 && (
                          <dl className="slot-panel-detail-list slot-panel-detail-extra">
                            {selectedSlot.info.panelDetail!.map((line, i) => (
                              <div className="slot-panel-detail-row" key={i}>
                                <dd>{line}</dd>
                              </div>
                            ))}
                          </dl>
                        )}
                      </>
                    ) : (
                      selectedSlot.info.detail.length > 0 && (
                        <dl className="slot-panel-detail-list">
                          {selectedSlot.info.detail.map((line, i) => (
                            <div className="slot-panel-detail-row" key={i}>
                              <dd>{line}</dd>
                            </div>
                          ))}
                        </dl>
                      )
                    )}
                    {(selectedSlot.info.editAction ||
                      selectedSlot.info.deleteAction) && (
                      <div className="slot-panel-detail-actions">
                        {selectedSlot.info.editAction && (
                          <button
                            type="button"
                            className="slot-pop-edit-btn"
                            onClick={() =>
                              handleEditBooking(selectedSlot.info.editAction!)
                            }
                          >
                            Edit Booking
                          </button>
                        )}
                        {selectedSlot.info.deleteAction && (
                          <button
                            type="button"
                            className="slot-pop-delete-btn"
                            onClick={() =>
                              handleDeleteTentative(
                                selectedSlot.info.deleteAction!,
                              )
                            }
                          >
                            Delete Slot
                          </button>
                        )}
                      </div>
                    )}
                    {selectedSlot.info.kind === "tentative" &&
                      selectedSlot.info.customer &&
                      (() => {
                        const c = selectedSlot.info.customer;
                        const key = normalizePhone(c.phone);
                        const picked = {
                          date: selectedSlot.date,
                          startTime: minutesToTime(selectedSlot.minute),
                          endTime: minutesToTime(selectedSlot.minute + 60),
                        };
                        // Fallback for bookings with no batch_id (made before
                        // it existed): same phone => same customer, send every
                        // upcoming hold found in the currently loaded part of
                        // the calendar. No phone => just this slot.
                        const siblings: (typeof picked & { id: number })[] = [];
                        if (key) {
                          for (const perDate of blocksIndex.values())
                            for (const list of perDate.values())
                              for (const b of list) {
                                const bp = normalizePhone(
                                  typeof b.rawTentativeDetails?.phone ===
                                    "string"
                                    ? b.rawTentativeDetails.phone
                                    : "",
                                );
                                if (
                                  b.isTentative &&
                                  bp === key &&
                                  b.date >= today
                                )
                                  siblings.push({
                                    id: b.id,
                                    date: b.date,
                                    startTime: minutesToTime(b.startMinute),
                                    endTime: minutesToTime(b.endMinute),
                                  });
                              }
                        }
                        const fallbackSlots =
                          siblings.length > 0 ? siblings : [picked];
                        const fallbackScheduleIds =
                          siblings.length > 0
                            ? siblings.map((x) => x.id)
                            : selectedSlot.info.scheduleId != null
                              ? [selectedSlot.info.scheduleId]
                              : [];
                        return (
                          <TentativeWhatsAppSection
                            reactKey={`wa-${selectedSlot.instrId}-${selectedSlot.date}-${selectedSlot.minute}`}
                            batchId={selectedSlot.info.batchId}
                            customerName={c.name}
                            fallbackSlots={fallbackSlots}
                            fallbackScheduleIds={fallbackScheduleIds}
                            hasPhone={Boolean(key)}
                            today={today}
                          />
                        );
                      })()}
                    {selectedSlot.info.customer && (
                      <SlotLearnerActions
                        key={`${selectedSlot.instrId}-${selectedSlot.date}-${selectedSlot.minute}-${selectedSlot.info.customer.phone}`}
                        customer={selectedSlot.info.customer}
                        onBookClasses={startBookingForService}
                        onEditSlots={editOrderSlots}
                        onLinkService={linkSlotToService}
                      />
                    )}
                  </div>
                ) : (
                  <div className="slot-panel-empty">
                    <div className="slot-panel-empty-icon" aria-hidden="true">
                      &#128197;
                    </div>
                    <p className="slot-panel-empty-title">
                      Select a slot to view schedules
                    </p>
                    <p className="slot-panel-empty-hint">
                      {addingSlotMode
                        ? `Click a white (free) cell on ${lockedInstructorName}'s schedule to pick ${
                            replacingSlotIndex !== null
                              ? "a replacement slot"
                              : "the next class"
                          }.`
                        : "Click any slot on the calendar. A free one opens the booking form here; a booked or paused one shows its details."}
                    </p>
                  </div>
                )}
              </aside>
            )}
          </div>
          <div className="shell-main">
            <Suspense fallback={null}>
              <LocationSearch
                zones={dbZones}
                zonesError={zoneError}
                status={locStatus}
                resultLabel={locSearch?.label ?? null}
                point={locPoint}
                matchedNames={mapMatchedNames}
                via={locResult?.via ?? "none"}
                zoneInfo={mapZoneInfo}
                pinnedZones={mapPinnedZones}
                onLocate={handleLocation}
                onClear={clearLocation}
                collapsed={locCollapsed}
                onToggleCollapsed={toggleLocCollapsed}
                onAddInstructor={addFromMap}
                dashboardInstructorIds={dashboardIds}
              />
            </Suspense>

            <div className="summary">
              {!locCollapsed && locSearch && (
                <div className="loc-results">
                  <span className="loc-results-count">
                    {locStatus === "found" ? (
                      <>
                        <strong>{locResult?.instrs.length ?? 0}</strong>{" "}
                        instructor
                        {(locResult?.instrs.length ?? 0) === 1 ? "" : "s"} near
                        “{locSearch.label}”
                      </>
                    ) : (
                      <>No instructor covers “{locSearch.label}” yet.</>
                    )}
                    {mapAdded.instrs.length > 0 && (
                      <>
                        {" "}
                        + <strong>{mapAdded.instrs.length}</strong> added from
                        the map
                      </>
                    )}
                  </span>
                  {((locResult?.instrs.length ?? 0) > 0 ||
                    mapAdded.instrs.length > 0) && (
                    <div className="loc-results-chips">
                      {[...(locResult?.instrs ?? []), ...mapAdded.instrs].map(
                        (instr) => {
                          const added = compareIds.includes(instr.id);
                          const fromMap = mapAdded.colorById.has(instr.id);
                          const chipColor =
                            locResult?.instrColors[instr.id] ??
                            mapAdded.colorById.get(instr.id);
                          const rawZones = Object.values(
                            locResult?.zoneInfo ?? {},
                          )
                            .filter((z) => z.instructorName === instr.name)
                            .map((z) => z.rawName);
                          return (
                            <button
                              key={instr.id}
                              type="button"
                              className={added ? "loc-chip added" : "loc-chip"}
                              title={
                                rawZones.length
                                  ? `Zone on map: ${rawZones.join(", ")}`
                                  : undefined
                              }
                              onClick={() =>
                                added
                                  ? removeFromCompare(instr.id)
                                  : addToCompare(instr.id)
                              }
                            >
                              <span
                                className="loc-swatch"
                                style={{ background: chipColor }}
                                title={`${instr.name}’s zone colour on the map`}
                              />
                              {`${instr.name} · ${bookableCounts.get(instr.id) ?? 0} free`}
                              {fromMap && (
                                <span className="loc-chip-origin">
                                  From map
                                </span>
                              )}
                              {statusNote(instr) && (
                                <span className="break-badge">
                                  {statusNote(instr)}
                                </span>
                              )}
                            </button>
                          );
                        },
                      )}
                    </div>
                  )}
                  <button
                    type="button"
                    className="clear-select"
                    onClick={clearLocation}
                  >
                    Clear location
                  </button>
                </div>
              )}
              {inSelectionMode && (
                <button
                  type="button"
                  className="clear-select"
                  onClick={() => setCompareIds([])}
                >
                  Clear selection
                </button>
              )}
            </div>

            <div
              className={
                addingSlotMode ? "grid-wrap grid-wrap-picking" : "grid-wrap"
              }
              ref={gridWrapRef}
            >
              <AvailabilityGrid
                instructors={gridRows}
                freeGrid={
                  data?.freeGrid ?? new Map<string, Map<string, number[]>>()
                }
                windowTotals={windowTotals}
                dates={visibleDates}
                selectedDate={selectedDate}
                weekDates={deferredWeekDates}
                slotStart={config.slotStart}
                slotEnd={config.slotEnd}
                collapsed={collapsedForRender}
                pendingExpandId={pendingExpandRowId}
                selectedRows={selectedRows}
                rowColors={rowColors}
                rowTags={rowTags}
                loadingRows={loadingRows}
                errorRows={errorRows}
                onRetryLoad={retryLoadInstructor}
                onToggleExpand={toggleExpand}
                onToggleSelectRow={toggleSelectRow}
                onRemove={
                  inSelectionMode ? removeFromCompare : removeRosterInstructor
                }
                onSelect={handleSlotSelect}
                onDeleteTentative={handleDeleteTentative}
                onEditBooking={handleEditBooking}
                resolveInfo={resolveInfo}
              />
              {gridRows.length === 0 &&
                loadingRows.length === 0 &&
                errorRows.length === 0 &&
                lockedInstructorId && (
                  <p className="empty">
                    {lockedInstructorName} is no longer on the grid. Cancel or
                    complete the booking, then search for the instructor again.
                  </p>
                )}
              {gridRows.length === 0 &&
                loadingRows.length === 0 &&
                errorRows.length === 0 &&
                !lockedInstructorId &&
                !locSearch && (
                  <p className="empty">
                    No instructors loaded yet. Search by name above or use
                    Search by location.
                  </p>
                )}
              {gridRows.length === 0 &&
                loadingRows.length === 0 &&
                errorRows.length === 0 &&
                !lockedInstructorId &&
                locSearch && (
                  <p className="empty">
                    No instructors match this location. Try another area.
                  </p>
                )}
            </div>

            <footer className="legend">
              <button
                type="button"
                className="reload"
                onClick={() => void reload()}
              >
                Refresh
              </button>
            </footer>

            {helpOpen && (
              // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- standard click-outside-to-dismiss backdrop; the modal itself has role="dialog" and a visible close button
              <div
                className="modal-backdrop"
                onClick={() => setHelpOpen(false)}
              >
                {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions, jsx-a11y/no-noninteractive-element-interactions -- stops the backdrop's dismiss click from bubbling; the modal itself has role="dialog" and a visible close button */}
                <div
                  className="modal"
                  role="dialog"
                  aria-modal="true"
                  aria-label="How to use this dashboard"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="modal-header">
                    <h2>How to use this dashboard</h2>
                    <button
                      type="button"
                      className="modal-close"
                      onClick={() => setHelpOpen(false)}
                      aria-label="Close help"
                    >
                      ×
                    </button>
                  </div>

                  <div className="help-section">
                    <h3>What this page shows</h3>
                    <p>
                      Live availability from the sales database: which of{" "}
                      {rows.length} active instructors can take a new learner in
                      each 30-minute slot, across {dates.length} days from{" "}
                      {fromLabel.weekday} {fromLabel.date}.
                    </p>
                  </div>

                  <div className="help-section">
                    <h3>Pick a month</h3>
                    <ul>
                      <li>
                        Use the ‹ and › arrows beside the month name to step one
                        month at a time.
                      </li>
                      <li>
                        The month selector on the right jumps straight to any
                        visible month.
                      </li>
                      <li>
                        The arrows stop at the start and end of the window.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>Pick a date</h3>
                    <ul>
                      <li>
                        Each tab is one date: weekday, day number, and total
                        free slots for that day.
                      </li>
                      <li>
                        Click a tab to view that date. The active day shows a
                        blue circle.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>Filter the instructor list</h3>
                    <ul>
                      <li>
                        The Filter select reorders instructors using the
                        selected date.
                      </li>
                      <li>
                        Most free slots first, least free slots first, or
                        alphabetical A to Z.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>Search and compare instructors</h3>
                    <ul>
                      <li>
                        Type a name to search; results drop down below the
                        field.
                      </li>
                      <li>
                        Click + Compare (or press Enter for the top result) to
                        pin an instructor.
                      </li>
                      <li>
                        While comparing, the grid shows only the pinned
                        instructors.
                      </li>
                      <li>
                        Remove one with the small ×, or reset with Clear
                        selection.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>Search by location</h3>
                    <ul>
                      <li>
                        Below the search box, type an area or address (e.g.
                        Koramangala, Bangalore).
                      </li>
                      <li>
                        Picking a suggestion applies it immediately. Search
                        remains available for typed addresses.
                      </li>
                      <li>
                        The grid narrows to instructors who work in that
                        location, tagged <strong>Area instructor</strong>, plus
                        the closest <strong>Nearby instructors</strong> just
                        outside their area (with the distance). Click a name
                        chip to pin instructor(s) for comparison.
                      </li>
                      <li>
                        Clear location or ↺ Reset to go back to the full roster.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>Read the grid</h3>
                    <ul>
                      <li>
                        Each instructor has a weekly timetable: days run across
                        and hours run down. Use the arrows and Today in the top
                        bar to move every timetable at once.
                      </li>
                      <li>
                        <strong>⚪ White</strong> = free: no class, no time off,
                        enough travel time.
                      </li>
                      <li>
                        <strong>🟡 Yellow</strong> = tentative (created from
                        this dashboard) — unpaid, half paid, or full paid.
                      </li>
                      <li>
                        <strong>🟣 Purple</strong> = booked, completed, or a
                        real learner booking mid-payment — a confirmed class,
                        never editable from here.
                      </li>
                      <li>
                        <strong>⚪ Grey</strong> = paused, unavailable
                        (instructor time off / outside their working hours), or
                        a travel-gap buffer around another slot. White is only
                        ever a free slot.
                      </li>
                      <li>
                        <strong>Hover</strong> any slot for full details:
                        status, time, instructor, and — for a booked class —
                        learner, area, and course when known.
                      </li>
                      <li>
                        A {config.instructor_gap_minutes}-minute travel gap
                        around classes is applied, so white slots are safe to
                        assign.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>Create a tentative booking</h3>
                    <ul>
                      <li>
                        <strong>Click</strong> any white (free) slot to open the
                        booking form for that 1-hour block.
                      </li>
                      <li>
                        Fill in the customer&apos;s name, phone, sales agent,
                        payment status, address, and course, then submit.
                      </li>
                      <li>
                        This always creates a <strong>tentative</strong> hold
                        (shown yellow) — it is never a confirmed/booked class.
                        Operations verifies the customer and converts valid
                        tentative slots to confirmed bookings separately.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>Book multiple classes in one go</h3>
                    <ul>
                      <li>
                        While the booking form is open, flip the{" "}
                        <strong>Add another class</strong> toggle instead of
                        submitting — useful for a customer buying a course of
                        several classes at once.
                      </li>
                      <li>
                        The form stays open and the grid gets a pulsing yellow
                        border: <strong>click a free slot</strong> (any
                        date/instructor) to add it. The toggle{" "}
                        <strong>stays on</strong> (it turns green and reads
                        &quot;Adding classes…&quot;), so keep clicking free
                        slots to add several in a row — your
                        name/phone/agent/course entries are kept the whole time,
                        nothing is lost.
                      </li>
                      <li>
                        Click the toggle again (or the × on the yellow banner)
                        when you&apos;re done adding — it switches back to blue
                        and the form is ready to submit.
                      </li>
                      <li>
                        Every class you&apos;ve already picked shows{" "}
                        <strong>🔵 blue</strong> on the grid while you&apos;re
                        picking the next one, so it&apos;s always clear what
                        you&apos;ve selected so far.
                      </li>
                      <li>
                        Any free slot that would <strong>overlap</strong> a
                        class already in this booking is greyed out and
                        can&apos;t be selected — e.g. picking 7:00–8:00 disables
                        7:30–8:30 for that same instructor.
                      </li>
                      <li>
                        Repeat for as many classes as needed. Each one appears
                        in a &quot;Selected Slots&quot; list with a × to remove
                        it (the last remaining slot can&apos;t be removed — use
                        Cancel instead).
                      </li>
                      <li>
                        Submitting creates all selected classes together as
                        tentative holds. If any one of them is no longer
                        available by the time you submit, the form tells you
                        exactly which class and creates none of them — so you
                        never end up with a half-created batch.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>Edit a tentative booking</h3>
                    <ul>
                      <li>
                        Click a <strong>yellow</strong> slot and choose{" "}
                        <strong>Edit Booking</strong> to change the customer
                        details, payment status or the classes in that booking.
                      </li>
                      <li>
                        The agent who created a tentative slot can edit it at
                        any payment status.
                      </li>
                      <li>
                        <strong>Anyone</strong> can edit an{" "}
                        <strong>unpaid</strong> tentative slot — for example to
                        hand it to a learner who is now paying. The original
                        creator stays on record, and only they can delete it.
                      </li>
                      <li>
                        Paid slots created by someone else are protected: they
                        can&apos;t be edited from here.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>View an instructor&apos;s schedule</h3>
                    <ul>
                      <li>
                        Every instructor&apos;s weekly timetable is open by
                        default, one below another, with their name staying
                        pinned while you scroll.
                      </li>
                      <li>
                        Use the arrows and Today in the top bar to change the
                        week for all timetables together.
                      </li>
                      <li>
                        Click the name or Schedule button to collapse or expand
                        a single timetable.
                      </li>
                    </ul>
                  </div>

                  <div className="help-section">
                    <h3>Refresh and legend</h3>
                    <ul>
                      <li>Bottom-right Refresh fetches the latest data.</li>
                      <li>
                        The legend in the top bar explains the slot colors.
                      </li>
                    </ul>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </main>

      {/* Warns before an in-progress multi-class booking is thrown away.
          "Keep my classes" changes nothing (the selection and form stay as
          they were); the other button performs the discard. */}
      {discardPrompt && (
        // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- standard click-outside-to-dismiss backdrop; the dialog itself has role="alertdialog" and a visible close button
        <div className="modal-backdrop" onClick={() => setDiscardPrompt(null)}>
          {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions, jsx-a11y/no-noninteractive-element-interactions -- stops the backdrop's dismiss click from bubbling; the dialog itself has role="alertdialog" and a visible close button */}
          <div
            className="modal modal-sm"
            role="alertdialog"
            aria-modal="true"
            aria-label={discardPrompt.title}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>{discardPrompt.title}</h2>
              <button
                type="button"
                className="modal-close"
                onClick={() => setDiscardPrompt(null)}
                aria-label="Keep my classes"
              >
                ×
              </button>
            </div>
            <p className="confirm-message">{discardPrompt.message}</p>
            <div className="confirm-actions">
              <button
                type="button"
                className="expand"
                onClick={() => setDiscardPrompt(null)}
              >
                Keep my classes
              </button>
              <button
                type="button"
                className="reset-dash"
                onClick={() => {
                  const run = discardPrompt.run;
                  setDiscardPrompt(null);
                  run();
                }}
              >
                {discardPrompt.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* In-app confirm dialog for deleting a tentative slot — replaces
          window.confirm() so it matches the rest of the dashboard and can
          be dismissed by clicking outside, not just OK/Cancel. */}
      {pendingDelete && (
        // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- standard click-outside-to-dismiss backdrop; the modal itself has role="alertdialog" and a visible close button
        <div className="modal-backdrop" onClick={() => setPendingDelete(null)}>
          {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions, jsx-a11y/no-noninteractive-element-interactions -- stops the backdrop's dismiss click from bubbling; the modal itself has role="alertdialog" and a visible close button */}
          <div
            className="modal modal-sm"
            role="alertdialog"
            aria-modal="true"
            aria-label="Delete tentative slot"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>Delete tentative slot?</h2>
              <button
                type="button"
                className="modal-close"
                onClick={() => setPendingDelete(null)}
                aria-label="Cancel"
              >
                ×
              </button>
            </div>
            <p className="confirm-message">
              Delete the tentative slot for{" "}
              <strong>{pendingDelete.action.customerName}</strong>? This
              can&apos;t be undone.
            </p>
            {pendingDelete.siblingIds.length > 0 && (
              <p className="confirm-message">
                This booking has{" "}
                <strong>
                  {pendingDelete.siblingIds.length} more class(es)
                </strong>{" "}
                booked together. You can delete just this one or the whole
                booking.
              </p>
            )}
            <div className="confirm-actions">
              <button
                type="button"
                className="expand"
                onClick={() => setPendingDelete(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="reset-dash"
                onClick={() => void confirmDeleteTentative("one")}
              >
                {pendingDelete.siblingIds.length > 0
                  ? "Delete this class"
                  : "Delete Slot"}
              </button>
              {pendingDelete.siblingIds.length > 0 && (
                <button
                  type="button"
                  className="reset-dash"
                  onClick={() => void confirmDeleteTentative("all")}
                >
                  Delete all {pendingDelete.siblingIds.length + 1} classes
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Persistent banner while picking an additional class for an
          in-progress multi-class booking (Task 19) — the modal is
          hidden (not closed: pendingSlots/customerFormData are untouched)
          until a new slot is clicked or this is cancelled. */}
      {bookingIntent &&
        !tentativeModalOpen &&
        !addingSlotMode &&
        pendingSlots.length === 0 && (
          <div className="slot-toast slot-toast-info" role="status">
            <span className="slot-toast-icon" aria-hidden="true">
              📅
            </span>
            <span className="slot-toast-msg">
              <strong>
                Booking classes for {bookingIntent.name || "this learner"}:{" "}
                {describeIntent(bookingIntent)}.
              </strong>{" "}
              Click any white (free) cell on the calendar to pick the first
              class. The learner and service are already filled in.
            </span>
            <button
              type="button"
              className="slot-toast-close"
              aria-label="Cancel booking for this service"
              onClick={cancelBookingIntent}
            >
              ×
            </button>
          </div>
        )}

      {addingSlotMode && (
        <div className="slot-toast slot-toast-info" role="status">
          <span className="slot-toast-icon" aria-hidden="true">
            ➕
          </span>
          <span className="slot-toast-msg">
            {replacingSlotIndex !== null ? (
              <>
                <strong>
                  👉 Pick a new slot for Class {replacingSlotIndex + 1} now:
                </strong>{" "}
                click any white (free) cell on {lockedInstructorName}
                &apos;s schedule below to replace the conflicting class. The
                form isn&apos;t closed — it will reopen with your new slot in
                place of Class {replacingSlotIndex + 1}.
              </>
            ) : keepAdding ? (
              <>
                <strong>
                  🔁 Adding classes to {lockedInstructorName}&apos;s booking:
                </strong>{" "}
                click any white (free) cell on {lockedInstructorName}
                &apos;s schedule to add it — the toggle stays on, so keep
                clicking to add more. Turn the toggle off (or click × here) when
                you&apos;re done. Other instructors are hidden — this booking
                must stay with the same instructor.
              </>
            ) : (
              <>
                <strong>
                  👉 Pick {lockedInstructorName}&apos;s next class now:
                </strong>{" "}
                click any white (free) cell on {lockedInstructorName}
                &apos;s schedule to add it to this booking. Other instructors
                are hidden — this booking must stay with the same instructor.
                Your form stays open here and updates as you pick.
              </>
            )}
          </span>
          <button
            type="button"
            className="slot-toast-close"
            aria-label={
              replacingSlotIndex !== null
                ? "Cancel changing slot"
                : "Turn off adding classes"
            }
            onClick={cancelAddingSlot}
          >
            ×
          </button>
        </div>
      )}

      {/* Themed in-app notice, replaces the native browser alert() for
          slot-validation feedback (e.g. "not fully available"). */}
      {slotNotice && (
        <div className="slot-toast" role="alert">
          <span className="slot-toast-icon" aria-hidden="true">
            ⚠
          </span>
          <span className="slot-toast-msg">{slotNotice}</span>
          <button
            type="button"
            className="slot-toast-close"
            aria-label="Dismiss notice"
            onClick={() => {
              if (slotNoticeTimerRef.current)
                clearTimeout(slotNoticeTimerRef.current);
              setSlotNotice(null);
            }}
          >
            ×
          </button>
        </div>
      )}

      {/* Booking confirmation, shown on the dashboard itself so it's
          visible after the modal (which shows its own brief message
          before closing) is gone. */}
      {successNotice && (
        <div className="slot-toast slot-toast-success" role="status">
          <span className="slot-toast-msg">{successNotice}</span>
          <button
            type="button"
            className="slot-toast-close"
            aria-label="Dismiss notice"
            onClick={() => {
              if (successNoticeTimerRef.current)
                clearTimeout(successNoticeTimerRef.current);
              setSuccessNotice(null);
            }}
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}

function useOutsideClick(
  ref: RefObject<HTMLDivElement | null>,
  onOutside: () => void,
) {
  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onOutside();
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [ref, onOutside]);
}
