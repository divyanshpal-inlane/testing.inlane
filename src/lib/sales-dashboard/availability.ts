// Pure availability engine for direct slot booking. No Deno imports — mirrors
// the web-app's instructor matching (enabled gate + service-area polygon, with
// legacy area/radius fallback) and isTimeUnavailable() semantics, expressed in
// integer minutes for determinism.
// Ported from supabase/functions/_shared/availability.ts (direct-booking
// backend) for client-side, read-only display in the sales dashboard.

import { replacementReasonCode } from "../../constants/cancelReasons";
import {
  isInstructorUnavailableForCoverage,
  resolveInstructorStatus,
} from "../../constants/instructorStatus";
import { blocksInstructorSlot } from "../../constants/scheduleStatus";
import { isActionableCoverageClass } from "../trainer-reallocation/class-state";
import { isRecoveryCaseStatus } from "../trainer-reallocation/queue";
import { affectedPairSignal } from "../trainer-reallocation/signals";
import type {
  CoverageInstructor,
  CoverageLearner,
  CoverageLeave,
  CoverageSchedule,
  ReallocationContext,
  ReplacementCandidate,
  ReplacementResponse,
  ReplacementSlot,
} from "../trainer-reallocation/types";
import { isCompanyInstructor } from "./company-instructors";
import { readBookingFlowConfig } from "./config";
import { type GeoPoint, pointInPolygon } from "./kml";
import {
  addDaysISO,
  dateToWeekdayLower,
  minutesToTime,
  timeToMinutes,
} from "./validation";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface InstructorLike {
  id: string;
  /** Service-area polygon ring from instructor_service_zones.coordinates.
   *  Stored closed (first point repeated last). Takes precedence over the
   *  legacy fields below. */
  zone?: GeoPoint[] | null;
  /** @deprecated legacy name-list coverage, superseded by `zone`. */
  areas?: string[] | null;
  /** @deprecated legacy radius coverage, superseded by `zone`. */
  radiusKm?: number | null;
  /** @deprecated legacy centroid latitude, superseded by `zone`. */
  lat?: number | null;
  /** @deprecated legacy centroid longitude, superseded by `zone`. */
  lng?: number | null;
  gender?: string | null;
  /** Instructor display name. Used to exclude company instructors (Ops-assigned
   *  backups) from automatic area matching — see company-instructors.ts. */
  name?: string | null;
  /** `Instructor.is_company_instructor` — authoritative, rename-proof. No caller
   *  in this repo populates it yet: the live matching path is
   *  `SalesDashboard.locMatch`, which filters by the DB ids from
   *  `fetchCompanyInstructorIds()`, and this engine is currently unreferenced.
   *  Select the column when wiring a caller that does need this guard — but
   *  note `useSalesData`'s Instructor select already omits `gender` because a
   *  bad column makes PostgREST reject the whole query (400), so verify the
   *  column exists before adding it. `name` remains the fallback. */
  isCompany?: boolean | null;
  /**
   * `instructor_service_zones.is_rough` — the boundary is a provisional
   * onboarding approximation, not a verified serviceability zone.
   *
   * When true the instructor is excluded from ALL area matching
   * (`instructorServesArea`), so a rough polygon can never be the reason a
   * customer is matched to this instructor. Defaults to false when omitted, so
   * existing callers that do not pass the column keep their current behaviour
   * for the 66 verified polygons.
   */
  isRough?: boolean | null;
  status?: string | null; // 'active' | 'on_break' | 'inactive'
  enabled?: boolean | null;
  unavailability?: unknown[] | null;
}

export interface ScheduleBlock {
  instructorId: string;
  date: string; // yyyy-mm-dd
  startMinute: number;
  endMinute: number;
  status: string; // 'booked' | 'pending_payment' | ...
  bookingCreatedAt?: string | null; // ISO timestamp holding the slot, if pending_payment
  ownerBookingId?: string | null; // booking that owns this row (for the travel-gap exemption)
}

export interface SlotConfig {
  slotStart: string; // '06:00'
  slotEnd: string; // '20:00'
  gridMinutes: number; // 30
  slotDurationMinutes: number; // 60
}

export interface AvailabilityInput {
  instructors: InstructorLike[];
  learnerArea: string;
  learner?: { lat?: number | null; lng?: number | null } | null;
  blocks?: ScheduleBlock[] | null;
  dates?: string[] | null; // yyyy-mm-dd
  slotConfig: SlotConfig;
  femalePreference?: boolean;
  femaleMode?: "off" | "preference" | "mandatory";
  holdMinutes?: number | null;
  now?: Date;
  // 30-min travel gap an instructor needs BETWEEN classes: every OTHER
  // booking's active block is treated as occupying [start-gap, end+gap]. The
  // learner's own booking (compare block.ownerBookingId against
  // excludeBookingId) gets NO gap so consecutive lessons can sit back-to-back.
  gapMinutes?: number | null;
  excludeBookingId?: string | null;
}

// ---------------------------------------------------------------------------
// Geo helpers
// ---------------------------------------------------------------------------

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// ---------------------------------------------------------------------------
// Instructor matching
// ---------------------------------------------------------------------------

export function isFemale(gender?: string | null): boolean {
  if (!gender) return false;
  const g = gender.trim().toLowerCase();
  return g === "female" || g === "f";
}

/** Rings are stored closed (first point repeated last, KML convention). The
 *  duplicate closing vertex is harmless for ray-casting but stripping it keeps
 *  the scan tight and avoids a degenerate final edge. */
function stripClosure(ring: GeoPoint[]): GeoPoint[] {
  if (ring.length < 4) return ring;
  const first = ring[0];
  const last = ring[ring.length - 1];
  const isClosed = first.lat === last.lat && first.lng === last.lng;
  return isClosed ? ring.slice(0, -1) : ring;
}

/** Ray-casting point-in-polygon against the instructor's drawn service area. */
function zoneContainsPoint(
  instructor: InstructorLike,
  learner?: { lat?: number | null; lng?: number | null } | null,
): boolean {
  const ring = instructor.zone;
  if (!Array.isArray(ring) || ring.length < 3) return false;
  if (
    !learner ||
    typeof learner.lat !== "number" ||
    typeof learner.lng !== "number"
  ) {
    return false;
  }
  return pointInPolygon(
    { lat: learner.lat, lng: learner.lng },
    stripClosure(ring),
  );
}

/** @deprecated legacy name-list matching, kept for instructors not yet
 *  migrated to a polygon. */
function hasArea(instructor: InstructorLike, learnerArea: string): boolean {
  const target = learnerArea.trim().toLowerCase();
  if (!target) return false;
  return (instructor.areas || []).some(
    (a) => typeof a === "string" && a.trim().toLowerCase() === target,
  );
}

/** @deprecated legacy centroid+radius matching, kept for instructors not yet
 *  migrated to a polygon. */
function withinRadius(
  instructor: InstructorLike,
  learner?: { lat?: number | null; lng?: number | null } | null,
): boolean {
  if (
    !learner ||
    typeof learner.lat !== "number" ||
    typeof learner.lng !== "number"
  ) {
    return false;
  }
  if (
    typeof instructor.lat !== "number" ||
    typeof instructor.lng !== "number"
  ) {
    return false;
  }
  const radius = instructor.radiusKm == null ? 0 : Number(instructor.radiusKm);
  if (radius <= 0) return false;
  return (
    haversineKm(learner.lat, learner.lng, instructor.lat, instructor.lng) <=
    radius
  );
}

export function instructorServesArea(
  instructor: InstructorLike,
  learnerArea: string,
  learner?: { lat?: number | null; lng?: number | null } | null,
): boolean {
  // Company instructors are Ops-assigned backups: never auto-match them, even
  // though they carry legacy `areas`/`radius` values in the Instructor table.
  if (instructor.isCompany === true) return false;
  if (isCompanyInstructor(instructor.name)) return false;
  // A rough polygon is a provisional onboarding boundary that Operations has
  // not verified, so it must not count as serviceability — not through the
  // polygon path, and not through the legacy `areas`/`radius` fallbacks either.
  // An instructor whose only zone is rough therefore serves nobody until the
  // flag is cleared.
  if (instructor.isRough === true) return false;
  // Polygon first: once an instructor has a drawn zone it is authoritative.
  if (zoneContainsPoint(instructor, learner)) return true;
  return hasArea(instructor, learnerArea) || withinRadius(instructor, learner);
}

export function isInstructorActive(instructor: InstructorLike): boolean {
  if (instructor.enabled === false) return false;
  // Both columns are checked. They are only kept in sync by the admin UI, so a
  // row with status='inactive' and enabled=true — a direct write, an older
  // script, a partially-applied migration — must not be treated as bookable.
  if (instructor.status === "inactive") return false;
  return (instructor.status ?? "active") === "active";
}

export function areaEligibleInstructors(
  input: Pick<AvailabilityInput, "instructors" | "learnerArea" | "learner">,
): InstructorLike[] {
  return input.instructors.filter(
    (i) =>
      isInstructorActive(i) &&
      instructorServesArea(i, input.learnerArea, input.learner),
  );
}

// ---------------------------------------------------------------------------
// Unavailability (port of src/utils/time.js isTimeUnavailable, minute-based)
// ---------------------------------------------------------------------------

export function isTimeUnavailable(
  unavailability: unknown[] | null | undefined,
  dateIso: string,
  dayOfWeekLower: string,
  currentMinutes: number,
): boolean {
  if (
    !unavailability ||
    !Array.isArray(unavailability) ||
    unavailability.length === 0
  ) {
    return false;
  }

  return unavailability.some((raw) => {
    const u = (raw ?? {}) as Record<string, unknown>;

    if (u.booked_date && u.all_day) {
      return dateIso === u.booked_date;
    }

    // All-day block by exact date without any all_day flag (admin sometimes
    // stores just {"booked_date": "YYYY-MM-DD"}).
    if (
      u.booked_date &&
      !u.all_day &&
      !u.booked_start_time &&
      !u.booked_end_time
    ) {
      return dateIso === u.booked_date;
    }

    if (
      u.booked_date &&
      u.booked_start_time &&
      u.booked_end_time &&
      !u.all_day
    ) {
      if (dateIso !== u.booked_date) return false;
      return (
        currentMinutes >= timeToMinutes(String(u.booked_start_time)) &&
        currentMinutes < timeToMinutes(String(u.booked_end_time))
      );
    }

    if (u.day_of_week && u.all_day) {
      return u.day_of_week === dayOfWeekLower;
    }

    if (
      u.day_of_week &&
      u.booked_start_time &&
      u.booked_end_time &&
      !u.all_day
    ) {
      if (u.day_of_week !== dayOfWeekLower) return false;
      return (
        currentMinutes >= timeToMinutes(String(u.booked_start_time)) &&
        currentMinutes < timeToMinutes(String(u.booked_end_time))
      );
    }

    // Recurring multi-day blocks stored as an array: {"type": "recurring",
    // "days_of_week": ["monday", ...], "booked_start_time": "...",
    // "booked_end_time": "...", "all_day": true/false}.
    if (Array.isArray(u.days_of_week) && u.days_of_week.length > 0) {
      if (
        !u.days_of_week.some((d) => String(d).toLowerCase() === dayOfWeekLower)
      )
        return false;
      if (u.all_day) return true;
      if (u.booked_start_time && u.booked_end_time) {
        return (
          currentMinutes >= timeToMinutes(String(u.booked_start_time)) &&
          currentMinutes < timeToMinutes(String(u.booked_end_time))
        );
      }
      return true;
    }

    if (u.start_date && u.end_date && u.range_all_day) {
      return dateIso >= String(u.start_date) && dateIso <= String(u.end_date);
    }

    if (
      u.start_date &&
      u.end_date &&
      !u.range_all_day &&
      u.range_start_time &&
      u.range_end_time
    ) {
      if (dateIso < String(u.start_date) || dateIso > String(u.end_date))
        return false;
      return (
        currentMinutes >= timeToMinutes(String(u.range_start_time)) &&
        currentMinutes < timeToMinutes(String(u.range_end_time))
      );
    }

    // Date-range block that only specifies a start time (rest of the day
    // blocked until the end of the booking window).
    if (
      u.start_date &&
      u.end_date &&
      !u.range_all_day &&
      u.range_start_time &&
      !u.range_end_time
    ) {
      if (dateIso < String(u.start_date) || dateIso > String(u.end_date))
        return false;
      return currentMinutes >= timeToMinutes(String(u.range_start_time));
    }

    if (u.start_date && u.end_date && !u.range_all_day && !u.range_start_time) {
      return dateIso >= String(u.start_date) && dateIso <= String(u.end_date);
    }

    return false;
  });
}

/**
 * Same entry shapes as isTimeUnavailable(), but returns the concrete
 * [start, end) minute intervals (0-1440) that apply on this specific date,
 * instead of a single point-in-time boolean.
 *
 * isTimeUnavailable() is a point check, so buildFreeGrid() used to sample it
 * at a handful of grid-aligned minutes (e.g. every 30) across a candidate's
 * duration. That missed real unavailability windows whose boundary falls on
 * a non-grid-aligned minute (this data has plenty: 12:18, 16:16, 20:30 is
 * fine but 03:30 lines up, real examples include ranges ending at :16, :18,
 * :51) -- a class could straddle the boundary and get sampled only at points
 * on the free side of it, showing as bookable when it genuinely overlaps.
 * Returning real intervals lets the caller do exact interval-overlap math
 * instead of point sampling, and also lets it apply the same instructor
 * travel-gap buffer already given to real Schedule blocks (see
 * blockCoversCandidate) to unavailability windows too.
 */
export function unavailabilityIntervalsForDate(
  unavailability: unknown[] | null | undefined,
  dateIso: string,
  dayOfWeekLower: string,
): Array<{ start: number; end: number }> {
  if (!unavailability || !Array.isArray(unavailability)) return [];
  const DAY_START = 0;
  const DAY_END = 24 * 60;
  const out: Array<{ start: number; end: number }> = [];

  for (const raw of unavailability) {
    const u = (raw ?? {}) as Record<string, unknown>;

    if (u.booked_date && u.all_day) {
      if (dateIso === u.booked_date)
        out.push({ start: DAY_START, end: DAY_END });
      continue;
    }

    if (
      u.booked_date &&
      !u.all_day &&
      !u.booked_start_time &&
      !u.booked_end_time
    ) {
      if (dateIso === u.booked_date)
        out.push({ start: DAY_START, end: DAY_END });
      continue;
    }

    if (
      u.booked_date &&
      u.booked_start_time &&
      u.booked_end_time &&
      !u.all_day
    ) {
      if (dateIso === u.booked_date) {
        out.push({
          start: timeToMinutes(String(u.booked_start_time)),
          end: timeToMinutes(String(u.booked_end_time)),
        });
      }
      continue;
    }

    if (u.day_of_week && u.all_day) {
      if (u.day_of_week === dayOfWeekLower)
        out.push({ start: DAY_START, end: DAY_END });
      continue;
    }

    if (
      u.day_of_week &&
      u.booked_start_time &&
      u.booked_end_time &&
      !u.all_day
    ) {
      if (u.day_of_week === dayOfWeekLower) {
        out.push({
          start: timeToMinutes(String(u.booked_start_time)),
          end: timeToMinutes(String(u.booked_end_time)),
        });
      }
      continue;
    }

    if (Array.isArray(u.days_of_week) && u.days_of_week.length > 0) {
      if (
        !u.days_of_week.some((d) => String(d).toLowerCase() === dayOfWeekLower)
      )
        continue;
      if (u.all_day) {
        out.push({ start: DAY_START, end: DAY_END });
      } else if (u.booked_start_time && u.booked_end_time) {
        out.push({
          start: timeToMinutes(String(u.booked_start_time)),
          end: timeToMinutes(String(u.booked_end_time)),
        });
      } else {
        out.push({ start: DAY_START, end: DAY_END });
      }
      continue;
    }

    if (u.start_date && u.end_date && u.range_all_day) {
      if (dateIso >= String(u.start_date) && dateIso <= String(u.end_date))
        out.push({ start: DAY_START, end: DAY_END });
      continue;
    }

    if (
      u.start_date &&
      u.end_date &&
      !u.range_all_day &&
      u.range_start_time &&
      u.range_end_time
    ) {
      if (dateIso >= String(u.start_date) && dateIso <= String(u.end_date)) {
        out.push({
          start: timeToMinutes(String(u.range_start_time)),
          end: timeToMinutes(String(u.range_end_time)),
        });
      }
      continue;
    }

    if (
      u.start_date &&
      u.end_date &&
      !u.range_all_day &&
      u.range_start_time &&
      !u.range_end_time
    ) {
      if (dateIso >= String(u.start_date) && dateIso <= String(u.end_date)) {
        out.push({
          start: timeToMinutes(String(u.range_start_time)),
          end: DAY_END,
        });
      }
      continue;
    }

    if (u.start_date && u.end_date && !u.range_all_day && !u.range_start_time) {
      if (dateIso >= String(u.start_date) && dateIso <= String(u.end_date))
        out.push({ start: DAY_START, end: DAY_END });
      continue;
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Blocking (schedule overlaps, treating expired pending holds as free)
// ---------------------------------------------------------------------------

function isExpiredHold(
  block: ScheduleBlock,
  holdMinutes: number | null | undefined,
  now: Date,
): boolean {
  if (block.status !== "pending_payment") return false;
  if (!holdMinutes || holdMinutes <= 0 || !block.bookingCreatedAt) return false;
  const created = new Date(block.bookingCreatedAt).getTime();
  return now.getTime() - created > holdMinutes * 60 * 1000;
}

function blockCoversCandidate(
  block: ScheduleBlock,
  instructorId: string,
  date: string,
  startMinute: number,
  endMinute: number,
  holdMinutes: number | null | undefined,
  now: Date,
  gapMinutes: number,
  excludeBookingId?: string | null,
): boolean {
  if (block.instructorId !== instructorId) return false;
  if (block.date !== date) return false;
  if (isExpiredHold(block, holdMinutes, now)) return false;
  if (!blocksInstructorSlot(block.status)) return false;
  const isOwn = Boolean(
    excludeBookingId && block.ownerBookingId === excludeBookingId,
  );
  const gap = isOwn ? 0 : Math.max(0, Math.floor(gapMinutes));
  return (
    block.startMinute - gap < endMinute && startMinute < block.endMinute + gap
  );
}

// ---------------------------------------------------------------------------
// Candidate generation
// ---------------------------------------------------------------------------

export function candidateStartMinutes(config: SlotConfig): number[] {
  const start = timeToMinutes(config.slotStart);
  const end = timeToMinutes(config.slotEnd);
  const round = Math.max(1, Math.floor(config.gridMinutes));
  const duration = Math.max(1, Math.floor(config.slotDurationMinutes));
  const out: number[] = [];
  for (let m = start; m + duration <= end; m += round) {
    out.push(m);
  }
  return out;
}

/**
 * For every eligible instructor, the set of free grid start minutes per date.
 * Free == no schedule overlap (expired pending holds are free again), no
 * instructor unavailability, instructor active + area eligible.
 */
export function buildInstructorFreeGrid(
  input: AvailabilityInput,
  eligible: InstructorLike[],
): Map<string, Map<string, number[]>> {
  return buildFreeGrid(input, eligible, input.slotConfig.slotDurationMinutes);
}

function buildFreeGrid(
  input: AvailabilityInput,
  eligible: InstructorLike[],
  checkDuration: number,
): Map<string, Map<string, number[]>> {
  const now = input.now ?? new Date();
  const holdMinutes = input.holdMinutes;
  const duration = Math.floor(checkDuration);
  const starts = candidateStartMinutes(input.slotConfig);
  const dates = input.dates || [];
  const blocks = input.blocks || [];
  const gapMinutes = Math.max(0, Math.floor(input.gapMinutes ?? 0));
  const excludeBookingId = input.excludeBookingId ?? null;

  const out = new Map<string, Map<string, number[]>>();
  for (const instr of eligible) {
    const perDate = new Map<string, number[]>();
    for (const date of dates) {
      const day = dateToWeekdayLower(date);
      // Computed once per instructor/date, not per candidate: exact
      // [start, end) windows instead of isTimeUnavailable()'s point-in-time
      // check, so a candidate straddling a window's boundary (which often
      // isn't grid-aligned -- e.g. 12:18, 16:16, 20:51 in real data) is
      // caught by real interval overlap instead of being missed by sampling
      // only at grid-step offsets from the candidate's own start.
      const unavailableWindows = unavailabilityIntervalsForDate(
        instr.unavailability,
        date,
        day,
      );
      const free: number[] = [];
      for (const m of starts) {
        const blocked = blocks.some((b) =>
          blockCoversCandidate(
            b,
            instr.id,
            date,
            m,
            m + duration,
            holdMinutes,
            now,
            gapMinutes,
            excludeBookingId,
          ),
        );
        if (blocked) continue;
        // Unavailability gets the same instructor travel-gap buffer as a
        // real Schedule block already does above (gapMinutes on both
        // sides) -- a class shouldn't start the instant an unavailability
        // window ends, or end the instant one begins, any more than it
        // should for a real booked class. Overlapping buffer zones from
        // adjacent blocks/unavailability aren't double-counted since this
        // is just an OR across all blocking sources, so "there's already a
        // buffer from something else" falls out for free -- no special
        // case needed.
        const hitsUnavailability = unavailableWindows.some(
          (w) => m - gapMinutes < w.end && w.start < m + duration + gapMinutes,
        );
        if (hitsUnavailability) continue;
        free.push(m);
      }
      perDate.set(date, free);
    }
    out.set(instr.id, perDate);
  }
  return out;
}

// `freeGrid` here is built by buildInstructorFreeGrid(), which checks each
// candidate start minute against a full slotDurationMinutes-long window
// (60 min — a full class length), not a 30-min window. So
// freeSlotsForDate.includes(startMinute) already means "a full 60-minute
// class starting at startMinute is completely unblocked" — that's the
// entire check needed.
//
// A previous version of this function additionally required
// freeSlotsForDate.includes(startMinute + 30), which checks a DIFFERENT,
// later 60-minute window ([startMinute+30, startMinute+90)) — e.g. for a
// 07:00 booking it would also demand 07:30-08:30 be free, which is
// unrelated to the actual 07:00-08:00 slot being booked. Any unrelated
// booking/gap-buffer sitting in that later window caused this to reject
// slots that were genuinely fully free, matching the "shows green in the
// grid but double-click says not available" reports.
export function validateOneHourBlock(
  instructorId: string,
  date: string,
  startMinute: number,
  freeGrid: Map<string, Map<string, number[]>> | null,
): boolean {
  if (!freeGrid) return false;

  const instructorGrid = freeGrid.get(instructorId);
  if (!instructorGrid) return false;

  const freeSlotsForDate = instructorGrid.get(date);
  if (!freeSlotsForDate) return false;

  return freeSlotsForDate.includes(startMinute);
}

// Canonical replacement matching for BOTH leave exact-slot replacements and
// coverage selected-availability searches. Pure/read-only; every write is revalidated
// by the database RPC. No proximity substitution for an unverified polygon.
// Still used by coverage matching even though main retired the old course
// planner: a replacement cannot create overlapping/non-consecutive lessons.
export function validateConsecutiveRule(
  lessons: Array<{
    date: string;
    start_time?: string;
    end_time?: string;
    start?: number;
    end?: number;
  }>,
): string | null {
  const minuteOf = (l: {
    date: string;
    start_time?: string;
    end_time?: string;
    start?: number;
    end?: number;
  }) => {
    const start =
      typeof l.start === "number"
        ? l.start
        : timeToMinutes(String(l.start_time ?? ""));
    const end =
      typeof l.end === "number"
        ? l.end
        : timeToMinutes(String(l.end_time ?? ""));
    return { date: l.date, start, end };
  };
  const byDate = new Map<string, Array<{ start: number; end: number }>>();
  for (const l of lessons) {
    const slot = minuteOf(l);
    const daySlots = byDate.get(slot.date) ?? [];
    daySlots.push({ start: slot.start, end: slot.end });
    byDate.set(slot.date, daySlots);
  }
  for (const [date, daySlots] of byDate) {
    if (daySlots.length > 2) return `More than 2 lessons on ${date}.`;
    if (daySlots.length === 2) {
      const [a, b] = daySlots;
      const first = a.start < b.start ? a : b;
      const second = first === a ? b : a;
      const over = first.start < second.end && second.start < first.end;
      if (over) return `Lessons overlap on ${date}.`;
      if (second.start !== first.end)
        return `Same-day lessons on ${date} are not consecutive.`;
    }
  }
  for (let i = 0; i < lessons.length; i++) {
    for (let j = i + 1; j < lessons.length; j++) {
      const a = minuteOf(lessons[i]);
      const b = minuteOf(lessons[j]);
      if (a.date !== b.date) continue;
      if (a.start < b.end && b.start < a.end)
        return `Lessons overlap on ${a.date}.`;
    }
  }
  return null;
}

export function learnerPoint(learner: CoverageLearner): GeoPoint | null {
  const lat = learner.address_lat,
    lng = learner.address_lng;
  return typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
    ? { lat, lng }
    : null;
}
export function instructorWindows(
  instructor: CoverageInstructor,
  leaves: CoverageLeave[],
  date: string,
) {
  const dayStart = Date.parse(`${date}T00:00:00+05:30`);
  return [
    ...(instructor.imported_calendar_events ?? []).flatMap((event) => {
      if (event.status === "cancelled") return [];
      const start = Date.parse(
        event.start?.dateTime ?? `${event.start?.date}T00:00:00+05:30`,
      );
      const end = Date.parse(
        event.end?.dateTime ?? `${event.end?.date}T00:00:00+05:30`,
      );
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end)
        return [{ start: 0, end: 1440 }];
      if (start >= dayStart + 86400000 || end <= dayStart) return [];
      return [
        {
          start: Math.max(0, (start - dayStart) / 60000),
          end: Math.min(1440, (end - dayStart) / 60000),
        },
      ];
    }),
    ...unavailabilityIntervalsForDate(
      instructor.unavailability,
      date,
      dateToWeekdayLower(date),
    ),
    ...leaves
      .filter(
        (l) =>
          (l.status === undefined || l.status === "approved") &&
          l.instructor_id === instructor.id_instructor &&
          l.from_date <= date &&
          l.to_date >= date,
      )
      .map((l) => ({
        start: l.all_day ? 0 : timeToMinutes(l.start_time ?? "00:00"),
        end: l.all_day ? 1440 : timeToMinutes(l.end_time ?? "23:59"),
      })),
  ];
}
export function radiusFallback(
  candidates: ReplacementCandidate[],
  radii: number[],
  desiredMatches = 1,
) {
  const minimum = Math.max(1, Math.min(desiredMatches, candidates.length));
  const searchedRadii: number[] = [];
  for (const radius of radii) {
    searchedRadii.push(radius);
    const matches = candidates.filter(
      (c) => c.distanceKm !== null && c.distanceKm <= radius,
    );
    if (matches.length >= minimum)
      return { candidates: matches, stage: radius, searchedRadii };
  }
  return { candidates, stage: "service-area" as const, searchedRadii };
}
const coverageClock = (value: unknown) => {
  if (
    typeof value !== "string" ||
    !/^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(value)
  )
    return NaN;
  const [h, m, s = 0] = value.split(":").map(Number);
  return h < 24 && m < 60 && s < 60 ? h * 60 + m + s / 60 : NaN;
};
const coverageTimed = (s: CoverageSchedule) =>
  typeof s.date === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(s.date) &&
  Number.isFinite(coverageClock(s.start_time)) &&
  Number.isFinite(coverageClock(s.end_time)) &&
  coverageClock(s.start_time) < coverageClock(s.end_time);

// schedule_preferences stores Sunday=0..Saturday=6 and hour blocks ("6-9").
// These are positive availability windows, not merely a ranking hint. Merge only
// overlapping/adjacent SELECTED windows so a full two-hour class can span them;
// never bridge an unselected gap or merge returned replacement slot alternatives.
function learnerPreferenceWindows(
  preferences: ReallocationContext["preferences"],
) {
  const days = new Map<number, { start: number; end: number }[]>();
  for (const p of Array.isArray(preferences) ? preferences : []) {
    if (
      !p ||
      !Number.isInteger(p.day_of_week) ||
      p.day_of_week < 0 ||
      p.day_of_week > 6 ||
      typeof p.time_slot !== "string" ||
      !/^\d{1,2}-\d{1,2}$/.test(p.time_slot)
    )
      continue;
    const [from, to] = p.time_slot.split("-").map(Number);
    if (from < 0 || to > 24 || from >= to) continue;
    const windows = days.get(p.day_of_week) ?? [];
    windows.push({ start: from * 60, end: to * 60 });
    days.set(p.day_of_week, windows);
  }
  for (const [day, windows] of days) {
    const merged: typeof windows = [];
    for (const window of windows.sort((a, b) => a.start - b.start)) {
      const last = merged[merged.length - 1];
      if (last && window.start <= last.end)
        last.end = Math.max(last.end, window.end);
      else merged.push({ ...window });
    }
    days.set(day, merged);
  }
  return days;
}

// The existing context RPC reads the trainer_coverage app setting. No runtime
// default: missing/invalid policy is an incomplete check, not guessed timing.
export function rescheduleWindowDays(context: ReallocationContext): number {
  const configured =
    context.coverage_config?.reschedule_search_window_days ??
    context.coverage_config?.reschedule_window_days;
  return typeof configured === "number" &&
    Number.isInteger(configured) &&
    configured >= 1 &&
    configured <= 30
    ? configured
    : NaN;
}

// Request-scoped evidence indexes: never cached across requests. A search over
// the whole roster must not rebuild every block / leave / learner window for
// every slot of every instructor (that exhausted the Edge worker CPU budget).
// These indexes change lookup cost only, never what is accepted.
// `noTravelGap`: Trainer Reallocation (broad) validates real overlaps only, so a
// free time is never refused for the class-to-class travel gap.
export function prepareReplacementIntervals(
  context: ReallocationContext,
  noTravelGap = false,
) {
  const schedules = context.schedules.filter(
    (s) => s.id !== context.schedule.id && blocksInstructorSlot(s.status),
  );
  const rowsByInstructorDay = new Map<string, CoverageSchedule[]>();
  const dayKeysByInstructor = new Map<string, Set<string>>();
  const blocksByInstructor = new Map<string, ScheduleBlock[]>();
  const blocksByInstructorDay = new Map<string, ScheduleBlock[]>();
  const learnerRowsByDay = new Map<string, CoverageSchedule[]>();
  const unresolvedDateInstructors = new Set<string>();
  let learnerHasUnresolvedDate = false;
  for (const row of schedules) {
    const key = `${row.instructor_id}|${row.date}`;
    const rows = rowsByInstructorDay.get(key) ?? [];
    rows.push(row);
    rowsByInstructorDay.set(key, rows);
    if (!row.date) unresolvedDateInstructors.add(row.instructor_id);
    const dayKeys =
      dayKeysByInstructor.get(row.instructor_id) ?? new Set<string>();
    dayKeys.add(key);
    dayKeysByInstructor.set(row.instructor_id, dayKeys);
    if (row.learner_id === context.learner.id) {
      if (!row.date) learnerHasUnresolvedDate = true;
      const learnerRows = learnerRowsByDay.get(row.date) ?? [];
      learnerRows.push(row);
      learnerRowsByDay.set(row.date, learnerRows);
    }
  }
  const blocksForKey = (key: string): ScheduleBlock[] => {
    let blocks = blocksByInstructorDay.get(key);
    if (!blocks) {
      blocks = (rowsByInstructorDay.get(key) ?? []).map((row) => {
        const valid = coverageTimed(row);
        return {
          instructorId: row.instructor_id,
          date: row.date,
          startMinute: valid ? coverageClock(row.start_time) : 0,
          endMinute: valid ? coverageClock(row.end_time) : 1440,
          status: row.status ?? "booked",
          ownerBookingId:
            row.learner_id === context.learner.id
              ? `learner:${context.learner.id}`
              : row.booking_id,
        };
      });
      blocksByInstructorDay.set(key, blocks);
    }
    return blocks;
  };
  const learnerDays = new Map<
    string,
    {
      invalid: boolean;
      hours: number;
      lessons: { date: string; start: number; end: number }[];
      windows: { start: number; end: number }[];
    }
  >();
  const instructorDays = new Map<
    string,
    {
      schedules: CoverageSchedule[];
      invalid: boolean;
      blocks: ScheduleBlock[];
      windows: { start: number; end: number }[];
    }
  >();
  return {
    config: noTravelGap
      ? {
          ...readBookingFlowConfig(context.config),
          instructor_gap_minutes: 0,
        }
      : readBookingFlowConfig(context.config),
    unresolvedDateInstructors,
    learnerHasUnresolvedDate,
    // Only this instructor's rows: blockCoversCandidate ignores every other
    // instructor and date, so nothing is lost by not passing them.
    instructorBlocks(id: string) {
      let blocks = blocksByInstructor.get(id);
      if (!blocks) {
        blocks = [...(dayKeysByInstructor.get(id) ?? [])].flatMap(blocksForKey);
        blocksByInstructor.set(id, blocks);
      }
      return blocks;
    },
    instructorDay(instructor: CoverageInstructor, date: string) {
      const key = `${instructor.id_instructor}|${date}`;
      let day = instructorDays.get(key);
      if (!day) {
        const rows = rowsByInstructorDay.get(key) ?? [];
        day = {
          schedules: rows,
          invalid: rows.some((s) => !coverageTimed(s)),
          blocks: blocksForKey(key),
          windows: instructorWindows(instructor, context.leaves, date),
        };
        instructorDays.set(key, day);
      }
      return day;
    },
    learnerDay(date: string) {
      let day = learnerDays.get(date);
      if (!day) {
        const rows = learnerRowsByDay.get(date) ?? [];
        const lessons = rows.map((s) => ({
          date: s.date,
          start: coverageClock(s.start_time),
          end: coverageClock(s.end_time),
        }));
        day = {
          invalid: rows.some((s) => !coverageTimed(s)),
          lessons,
          hours: lessons.reduce((n, s) => n + s.end - s.start, 0),
          windows: unavailabilityIntervalsForDate(
            context.learner.unavailability,
            date,
            dateToWeekdayLower(date),
          ),
        };
        learnerDays.set(date, day);
      }
      return day;
    },
  };
}

// Full-interval scheduling checks, returned as plain-language reasons. This is
// the single place a slot is accepted or refused, so the reason shown for an
// instructor who cannot take the class is the real one.
export function replacementIntervalIssues(
  context: ReallocationContext,
  instructor: CoverageInstructor,
  slot: Pick<ReplacementSlot, "date" | "start_time" | "end_time">,
  now = new Date(),
  prepared = prepareReplacementIntervals(context),
): string[] {
  const config = prepared.config;
  const start = coverageClock(slot.start_time);
  const end = coverageClock(slot.end_time);
  if (!config.enabled)
    return ["Working-hours configuration missing or disabled"];
  if (!coverageTimed(slot as CoverageSchedule))
    return ["Invalid class interval"];
  if (
    slot.date > addDaysISO(context.today, 60) &&
    !context.evidence_dates?.includes(slot.date)
  )
    return ["Requested-date scheduling evidence is incomplete"];
  const instructorDay = prepared.instructorDay(instructor, slot.date);
  const learnerDay = prepared.learnerDay(slot.date);
  const issues: string[] = [];
  if (
    prepared.unresolvedDateInstructors.has(instructor.id_instructor) ||
    prepared.learnerHasUnresolvedDate ||
    instructorDay.invalid ||
    learnerDay.invalid
  )
    issues.push(
      "An existing class has a missing or invalid time — Operations review required",
    );
  if (Date.parse(`${slot.date}T${slot.start_time}+05:30`) <= now.getTime())
    issues.push("The class time is in the past");
  if (
    start < timeToMinutes(config.slotStart) ||
    end > timeToMinutes(config.slotEnd)
  )
    issues.push("Outside the configured working hours");
  if (
    instructorDay.blocks.some((b) =>
      blockCoversCandidate(
        b,
        instructor.id_instructor,
        slot.date,
        start,
        end,
        undefined,
        now,
        config.instructor_gap_minutes,
        `learner:${context.learner.id}`,
      ),
    )
  )
    issues.push(
      "Another class overlaps this time or leaves too little travel time",
    );
  if (
    instructorDay.windows.some(
      (w) =>
        w.start - config.instructor_gap_minutes < end &&
        start < w.end + config.instructor_gap_minutes,
    )
  )
    issues.push(
      "The instructor has approved leave, unavailability or a calendar event at this time",
    );
  if (
    instructor.max_daily_classes != null &&
    instructorDay.schedules.length >= instructor.max_daily_classes
  )
    issues.push("The instructor has reached the daily class limit");
  if (learnerDay.windows.some((w) => w.start < end && start < w.end))
    issues.push("The learner is unavailable at this time");
  const consecutive = validateConsecutiveRule([
    ...learnerDay.lessons,
    { date: slot.date, start, end },
  ]);
  if (consecutive) issues.push(consecutive);
  if (end - start + learnerDay.hours > 120)
    issues.push("The learner would exceed the two-hour daily limit");
  return issues;
}

// The smallest configured radius stage (3, 5 or 8 km) that contains the
// instructor's registered base location. Null: beyond the last stage, or the
// pickup / instructor location is unknown (never a fabricated distance).
export function radiusStageFor(
  distanceKm: number | null,
  radii: readonly number[],
): number | null {
  if (distanceKm === null) return null;
  return radii.find((radius) => distanceKm <= radius) ?? null;
}

// Broad-search order. Group 1: within the first radius (3 km). Group 2: within
// the second (5 km). Group 3: within the third (8 km). Group 4: other
// instructors inside a verified service area. Group 5: everyone else. Nobody is
// dropped because an earlier group already has matches.
export function replacementRankGroup(
  candidate: Pick<ReplacementCandidate, "radiusKm" | "inServiceArea">,
  radii: readonly number[],
): 1 | 2 | 3 | 4 | 5 {
  const stage =
    candidate.radiusKm == null ? -1 : radii.indexOf(candidate.radiusKm);
  if (stage === 0) return 1;
  if (stage === 1) return 2;
  if (stage === 2) return 3;
  return candidate.inServiceArea ? 4 : 5;
}

export interface ReplacementSearchOptions {
  /**
   * Trainer Reallocation discovery. Lists EVERY active, non-backup instructor
   * instead of only those who cover the pickup, pass the vehicle / transmission /
   * language checks and have a free slot:
   *  - no service-area, vehicle, transmission or language exclusion;
   *  - no early stop at the first radius stage (3 -> 5 -> 8 km are all labelled);
   *  - an instructor who cannot take the class right now is still listed, with
   *    `unassignableReasons` and NO slots, so nothing invalid can be selected.
   * Every scheduling check (status, full duration, bookings and travel buffer,
   * leave / calendar, daily capacity, learner availability) is unchanged.
   */
  broad?: boolean;
}

export function findTrainerReplacements(
  context: ReallocationContext,
  now = new Date(),
  mode:
    | "exact"
    | "alternatives"
    | "coverage"
    | "override"
    | "reschedule" = "alternatives",
  distanceFirst = mode === "coverage",
  options: ReplacementSearchOptions = {},
): ReplacementResponse {
  const broad = options.broad === true;
  // `override`: manual fallback for an escalated class. The class keeps its exact
  // date/time and ONLY the service-area filter is relaxed; every availability,
  // double-booking, leave, capacity and compatibility rule still applies.
  // `reschedule`: the learner's own selected availability gates every slot in a
  // short window after the original date, and the time must actually change.
  const manualOverride = mode === "override";
  const rescheduleSearch = mode === "reschedule";
  // Some real classes predate schedule_preferences. Their persisted appointment
  // is a precise timing source, not permission to invent broader availability.
  const useSavedClass =
    mode !== "exact" &&
    !manualOverride &&
    !rescheduleSearch &&
    (context.preferences == null ||
      (Array.isArray(context.preferences) && context.preferences.length === 0));
  const exactSlot =
    (mode !== "alternatives" && !rescheduleSearch) || useSavedClass;
  // The class time never changes in an override, so the learner's windows are
  // irrelevant to it; they are mandatory for every other non-leave mode.
  const strictPreferences = manualOverride
    ? false
    : mode !== "exact" || context.strict_preferences === true;
  const selectedWindows = learnerPreferenceWindows(context.preferences);
  const requireSelectedAvailability =
    strictPreferences &&
    (mode !== "exact" ||
      (Array.isArray(context.preferences) && context.preferences.length > 0)) &&
    !useSavedClass;
  const reasons: Record<string, number> = {};
  const reasonCodes: Record<string, number> = {};
  const reject = (reason: string) => {
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    const code = replacementReasonCode(reason);
    reasonCodes[code] = (reasonCodes[code] ?? 0) + 1;
  };
  const raw = (context.config ?? {}) as Record<string, unknown>;
  // Trainer Reallocation (broad) never blocks a FREE time on the class-to-class
  // travel gap: the affected class's own time and the learner's preferred
  // windows stay selectable whenever the instructor has no overlapping class,
  // leave, unavailability or calendar event. Every other mode keeps the gap.
  const baseConfig = readBookingFlowConfig(raw);
  const config = broad
    ? { ...baseConfig, instructor_gap_minutes: 0 }
    : baseConfig;
  const configuredRadii =
    context.coverage_config?.search_radii_km ??
    raw.reallocation_search_radii_km;
  const radii =
    Array.isArray(configuredRadii) &&
    configuredRadii.length === 3 &&
    configuredRadii.every(
      (r, n) =>
        typeof r === "number" &&
        r > 0 &&
        r <= 50 &&
        (n === 0 || r > configuredRadii[n - 1]),
    )
      ? (configuredRadii as number[])
      : [3, 5, 8];
  const base = {
    reasons,
    reasonCodes,
    preferences: Array.isArray(context.preferences) ? context.preferences : [],
    vehicleRequirement: context.enrollment?.vehicle_type ?? null,
    strictPreferences,
    availabilitySource:
      mode === "exact" || manualOverride || useSavedClass
        ? ("scheduled_class" as const)
        : ("learner_preferences" as const),
    requiresAcceptance: context.requires_acceptance === true,
    ...(manualOverride ? { zoneRelaxed: true } : {}),
  };
  const empty = (reason: string): ReplacementResponse => {
    reject(reason);
    return {
      ...base,
      marketSearchComplete: false,
      candidates: [],
      searchedRadii: [],
      stage: "service-area",
    };
  };
  if (rescheduleSearch && !Number.isFinite(rescheduleWindowDays(context)))
    return empty(
      "Reschedule window setting missing or invalid — Operations review required",
    );
  // Pickup coordinates only drive service-area / distance labels in a broad
  // search, so a missing pickup point leaves those blank instead of hiding
  // every instructor.
  const point = learnerPoint(context.learner);
  if (!point && !broad)
    return empty(
      "Learner coordinates missing or invalid — escalation required",
    );
  if (!config.enabled)
    return empty("Booking working-hours configuration missing or disabled");
  const recovery = isRecoveryCaseStatus(context.active_case?.status);
  if (
    !isActionableCoverageClass(context.schedule, recovery) ||
    context.learner.enabled === false ||
    context.enrollment?.status !== "active"
  )
    return empty("Class or enrollment is no longer eligible for reallocation");
  if (context.active_case?.status === "awaiting_acceptance")
    return empty("Existing assignment is awaiting trainer acceptance");
  if (
    context.payment_locked ||
    !["half_paid", "full_paid"].includes(
      context.enrollment.payment_status ?? "",
    )
  )
    return empty("Class is payment-locked — use the existing payment workflow");
  if (!coverageTimed(context.schedule))
    return empty(
      "Invalid class duration or missing scheduled class times — escalation required",
    );
  const source = context.instructors.find(
    (i) => i.id_instructor === context.schedule.instructor_id,
  );
  const affected =
    source &&
    (isInstructorUnavailableForCoverage(source) ||
      affectedPairSignal(
        context.detection_signals,
        source.id_instructor,
        context.learner.id,
      ) ||
      context.leaves.some(
        (l) =>
          (l.status === undefined || l.status === "approved") &&
          l.instructor_id === source.id_instructor &&
          l.from_date <= context.schedule.date &&
          l.to_date >= context.schedule.date &&
          (l.all_day ||
            (coverageClock(l.start_time) <
              coverageClock(context.schedule.end_time) &&
              coverageClock(context.schedule.start_time) <
                coverageClock(l.end_time))),
      ));
  if (
    !affected ||
    Date.parse(
      `${context.schedule.date}T${context.schedule.start_time}+05:30`,
    ) <= now.getTime()
  )
    return empty("Current instructor is available for this class");
  const duration =
    coverageClock(context.schedule.end_time) -
    coverageClock(context.schedule.start_time);
  if (
    duration <= 0 ||
    duration > 120 ||
    duration / 60 > context.learner.remaining_classes
  )
    return empty(
      "Invalid class duration or no remaining lesson hours — escalation required",
    );
  // Vehicle matching is not part of a broad search.
  if (!broad && context.enrollment.vehicle_type === "two_wheeler")
    return empty(
      "Vehicle mismatch: instructor records only describe cars; two-wheeler eligibility cannot be verified",
    );
  if (
    mode !== "exact" &&
    !manualOverride &&
    !useSavedClass &&
    !selectedWindows.size
  )
    return empty(
      "Learner selected availability missing or invalid — saved timing preferences required",
    );
  const configuredDays = context.coverage_config?.search_days;
  const searchDays =
    typeof configuredDays === "number" &&
    Number.isInteger(configuredDays) &&
    configuredDays > 0 &&
    configuredDays <= 60
      ? configuredDays
      : context.strict_preferences
        ? 14
        : config.booking_days_ahead;
  // The automatic coverage planner keeps its configured horizon. Direct
  // reallocation of an already-booked appointment must check its exact saved
  // date, not drop it because new bookings are limited to the next 14 days.
  if (
    mode === "coverage" &&
    context.schedule.date >
      addDaysISO(
        context.today,
        Math.min(config.booking_days_ahead, searchDays, 60),
      )
  )
    return empty(
      "Saved class is outside the available search horizon — Operations review required",
    );
  // Older RPCs cover only today + 60 days. The updated SAME RPC additionally
  // supplies complete conflict/leave evidence for the saved appointment date.
  // Never extend a search using a sparse snapshot or invent other availability.
  const snapshotLimit = addDaysISO(context.today, 60);
  if (
    context.schedule.date > snapshotLimit &&
    ((exactSlot && !context.evidence_dates?.includes(context.schedule.date)) ||
      rescheduleSearch)
  )
    return empty(
      "Saved class is outside the available search horizon — Operations review required",
    );
  const dates = exactSlot
    ? [context.schedule.date]
    : rescheduleSearch
      ? Array.from({ length: rescheduleWindowDays(context) + 1 }, (_, n) =>
          addDaysISO(context.schedule.date, n),
        ).filter((date) => date >= context.today && date <= snapshotLimit)
      : Array.from(
          { length: Math.min(config.booking_days_ahead, searchDays) + 1 },
          (_, n) => addDaysISO(context.today, n),
        );
  const requiredTransmission =
    context.learner.coverage_preferences?.transmission || source.car_make;
  const requiredLanguages =
    context.learner.coverage_preferences?.languages ?? [];
  const intervalEvidence = prepareReplacementIntervals(context, broad);
  const sourceStartMinute = coverageClock(context.schedule.start_time);
  const candidates: ReplacementCandidate[] = [];
  const classStartMinute = coverageClock(context.schedule.start_time);
  const classEndMinute = coverageClock(context.schedule.end_time);
  // Approved leave overlapping ANY part of the affected class (no travel buffer: the
  // buffer is a slot-level scheduling check). Pending, rejected and cancelled leave
  // are never approved; leave without usable hours counts as overlapping.
  const approvedLeaveOverlapsClass = (instructorId: string) =>
    context.leaves.some(
      (leave) =>
        (leave.status === undefined || leave.status === "approved") &&
        leave.instructor_id === instructorId &&
        leave.from_date <= context.schedule.date &&
        leave.to_date >= context.schedule.date &&
        (leave.all_day === true ||
          !Number.isFinite(coverageClock(leave.start_time)) ||
          !Number.isFinite(coverageClock(leave.end_time)) ||
          (coverageClock(leave.start_time) < classEndMinute &&
            classStartMinute < coverageClock(leave.end_time))),
    );
  for (const instructor of context.instructors) {
    if (instructor.id_instructor === context.schedule.instructor_id) continue;
    const currentlyActive =
      resolveInstructorStatus(instructor) === "active" &&
      instructor.enabled !== false &&
      (instructor.status == null ||
        instructor.status.trim().toLowerCase() === "active");
    // A broad search judges the instructor at the AFFECTED CLASS, not by current
    // status: the database confirms they are active for the whole class with no
    // overlapping approved leave. Without that evidence only a currently active
    // instructor with no overlapping leave qualifies; nobody is assumed to become
    // active. An ineligible instructor is excluded entirely (never listed).
    const eligibleForClass = broad
      ? typeof instructor.available_at_class_time === "boolean"
        ? instructor.available_at_class_time
        : currentlyActive &&
          !approvedLeaveOverlapsClass(instructor.id_instructor)
      : currentlyActive;
    if (!eligibleForClass) {
      reject("Trainer unavailable");
      continue;
    }
    if (
      instructor.is_company_instructor ||
      isCompanyInstructor(instructor.name)
    ) {
      reject("Company backup requires Operations assignment");
      continue;
    }
    const zone = context.zones.find(
      (z) => z.instructor_id === instructor.id_instructor,
    );
    const inServiceArea =
      !!point &&
      !!zone &&
      !zone.is_rough &&
      Array.isArray(zone.coordinates) &&
      zone.coordinates.length >= 3 &&
      zone.coordinates.every(
        (p) =>
          Number.isFinite(p.lat) &&
          Number.isFinite(p.lng) &&
          Math.abs(p.lat) <= 90 &&
          Math.abs(p.lng) <= 180,
      ) &&
      pointInPolygon(point, zone.coordinates);
    // Only the manual override and a broad search relax the service area. A
    // broad search labels it (Matching Area) instead of excluding on it.
    if (!inServiceArea && !manualOverride && !broad) {
      reject("Outside verified service area");
      continue;
    }
    // Vehicle, transmission and language are not part of a broad search.
    if (!broad) {
      if (
        context.enrollment.vehicle_type === "four_wheeler" &&
        (!instructor.car_make || !instructor.car_mode)
      ) {
        reject("Vehicle details missing");
        continue;
      }
      if (
        requiredTransmission &&
        instructor.car_make?.trim().toLowerCase() !==
          requiredTransmission.trim().toLowerCase()
      ) {
        reject("Vehicle/transmission mismatch");
        continue;
      }
      if (
        requiredLanguages.length &&
        !requiredLanguages.some((language) =>
          instructor.languages?.some(
            (spoken) => spoken.toLowerCase() === language.toLowerCase(),
          ),
        )
      ) {
        reject("Language mismatch");
        continue;
      }
    }
    if (
      context.female_preference &&
      config.female_instructor_mode === "mandatory" &&
      !isFemale(instructor.gender)
    ) {
      reject("Customer preference mismatch");
      continue;
    }
    const id = instructor.id_instructor;
    // A broad search keeps an instructor who cannot take the class right now in
    // the list (with the reason and NO slots) instead of dropping them.
    const unassignable: string[] = [];
    let blocked = false;
    if (
      intervalEvidence.unresolvedDateInstructors.has(id) ||
      intervalEvidence.learnerHasUnresolvedDate
    ) {
      reject("Unresolved schedule date — Operations review required");
      if (!broad) continue;
      blocked = true;
      unassignable.push(
        "An existing class has no valid date — Operations review required",
      );
    }
    if (
      !blocked &&
      instructor.max_daily_classes != null &&
      dates.every(
        (date) =>
          intervalEvidence.instructorDay(instructor, date).schedules.length >=
          instructor.max_daily_classes!,
      )
    ) {
      reject("Trainer capacity full");
      if (!broad) continue;
      blocked = true;
      unassignable.push("The instructor has reached the daily class limit");
    }
    const slots: ReplacementSlot[] = [];
    const issues = new Set<string>();
    let sawFreeTime = false;
    if (!blocked) {
      const free = exactSlot
        ? new Map([[context.schedule.date, [sourceStartMinute]]])
        : buildInstructorFreeGrid(
            {
              instructors: [],
              learnerArea: "",
              dates,
              slotConfig: { ...config, slotDurationMinutes: duration },
              gapMinutes: config.instructor_gap_minutes,
              excludeBookingId: `learner:${context.learner.id}`,
              blocks: intervalEvidence.instructorBlocks(id),
              now,
            },
            [{ id, unavailability: instructor.unavailability }],
          ).get(id)!;
      for (const date of dates) {
        const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
        const selectedForDay = selectedWindows.get(weekday) ?? [];
        if (requireSelectedAvailability && !selectedForDay.length) continue;
        const instructorDay = intervalEvidence.instructorDay(instructor, date);
        if (instructorDay.invalid || intervalEvidence.learnerDay(date).invalid)
          continue;
        if (
          instructor.max_daily_classes != null &&
          instructorDay.schedules.length >= instructor.max_daily_classes
        )
          continue;
        for (const start of free.get(date) ?? []) {
          if (exactSlot && start !== sourceStartMinute) continue;
          sawFreeTime = true;
          const end = start + duration;
          // A reschedule must move the class; the unchanged time is the
          // normal-assignment (or manual override) path, not this one.
          if (
            rescheduleSearch &&
            date === context.schedule.date &&
            start === sourceStartMinute
          )
            continue;
          // Learner choices are a hard first gate, never a ranking bonus.
          // The whole existing lesson must fit a selected window before testing
          // this interval for conflicts or considering this trainer's distance.
          const preferred = selectedForDay.some(
            (window) => start >= window.start && end <= window.end,
          );
          if (requireSelectedAvailability && !preferred) continue;
          const slot = {
            date,
            start_time: exactSlot
              ? context.schedule.start_time!
              : minutesToTime(start),
            end_time: exactSlot
              ? context.schedule.end_time!
              : minutesToTime(end),
          };
          const found = replacementIntervalIssues(
            context,
            instructor,
            slot,
            now,
            intervalEvidence,
          );
          if (found.length) {
            for (const issue of found) issues.add(issue);
            continue;
          }
          slots.push({ ...slot, preferred });
        }
      }
    }
    if (!slots.length) {
      reject(
        "No available slot: selected learner timing, instructor constraints, conflicts, leave or daily capacity",
      );
      if (!broad) continue;
      if (!blocked)
        unassignable.push(
          ...(issues.size
            ? [...issues].slice(0, 3)
            : [
                sawFreeTime
                  ? "No free time inside the learner's selected availability"
                  : "No free time in the search window: existing classes, travel buffer, leave or unavailability",
              ]),
        );
    }
    const location = learnerPoint({
      ...context.learner,
      address_lat: instructor.latitude,
      address_lng: instructor.longitude,
    });
    const distanceKm =
      point && location
        ? haversineKm(point.lat, point.lng, location.lat, location.lng)
        : null;
    const loadDay = intervalEvidence.instructorDay(
      instructor,
      slots[0]?.date ?? context.schedule.date,
    );
    candidates.push({
      id,
      name: instructor.name,
      distanceKm,
      slots,
      dailyCapacity:
        instructor.max_daily_classes == null
          ? null
          : Math.max(
              0,
              instructor.max_daily_classes - loadDay.schedules.length,
            ),
      workload: loadDay.schedules.length,
      compatibility: broad
        ? "Active" + (slots.length ? " · valid slots" : " · no assignable slot")
        : (manualOverride && !inServiceArea
            ? "Outside normal service area (manual override)"
            : "Verified service area") +
          " · active · valid slots" +
          (requiredTransmission ? ` · ${requiredTransmission}` : "") +
          (requiredLanguages.length ? " · language matched" : ""),
      ...(manualOverride || broad
        ? { inServiceArea, radiusKm: radiusStageFor(distanceKm, radii) }
        : {}),
      ...(unassignable.length ? { unassignableReasons: unassignable } : {}),
    });
  }
  const preferFemale =
    context.female_preference && config.female_instructor_mode === "preference";
  const femaleRank = (candidateId: string) =>
    preferFemale
      ? Number(
          isFemale(
            context.instructors.find((i) => i.id_instructor === candidateId)
              ?.gender,
          ),
        )
      : 0;
  // A broad search never stops at the first radius stage: every instructor is
  // grouped (3 / 5 / 8 km, other verified service area, everyone else) and
  // ordered by distance inside the group. Exact/override searches never widen
  // by radius either: override lists everyone who is genuinely free at the
  // original time, nearest first.
  const ranked = broad
    ? {
        candidates,
        stage: "service-area" as const,
        searchedRadii: radii,
      }
    : mode === "exact" || manualOverride
      ? { candidates, stage: "service-area" as const, searchedRadii: [] }
      : radiusFallback(candidates, radii, mode === "coverage" ? 3 : 1);
  ranked.candidates.sort(
    broad
      ? (a, b) =>
          replacementRankGroup(a, radii) - replacementRankGroup(b, radii) ||
          (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity) ||
          femaleRank(b.id) - femaleRank(a.id) ||
          (a.workload ?? 0) - (b.workload ?? 0) ||
          a.name.localeCompare(b.name)
      : (a, b) =>
          (distanceFirst
            ? (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity) ||
              (a.workload ?? 0) - (b.workload ?? 0)
            : 0) ||
          femaleRank(b.id) - femaleRank(a.id) ||
          (a.workload ?? 0) - (b.workload ?? 0) ||
          (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity) ||
          a.name.localeCompare(b.name),
  );
  return {
    ...base,
    ...ranked,
    // Every instructor was evaluated before radius ranking; early validation
    // exits above are not evidence that the market has no eligible trainer.
    marketSearchComplete: true,
    ...(rescheduleSearch && dates.length
      ? { rescheduleWindow: { from: dates[0], to: dates[dates.length - 1] } }
      : {}),
    candidates:
      mode === "coverage" ? ranked.candidates.slice(0, 3) : ranked.candidates,
  };
}
export function findExactSlotReplacements(
  context: ReallocationContext,
  now = new Date(),
) {
  return findTrainerReplacements(context, now, "exact");
}
