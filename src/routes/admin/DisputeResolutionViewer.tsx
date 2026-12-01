import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Filter,
  History,
  Info,
  Loader2,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  User,
  Users,
  XCircle,
} from "lucide-react";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { supabase } from "@/lib/supabaseClient";

// =============================================================================
// Constants & Regex
// =============================================================================
const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const REQUEST_TIMEOUT_MS = 15000;

// =============================================================================
// Types & Interfaces
// =============================================================================

type RequestState = "idle" | "loading" | "success" | "empty" | "error";
type ErrorCause =
  | "invalid_input"
  | "not_found"
  | "server_error"
  | "timeout"
  | null;

interface ScheduleRecord {
  id: number;
  instructor_id: string;
  learner_id: string | null;
  date: string;
  start_time: string;
  end_time: string;
  status: string;
  created_at: string;
  created_by_actor_id?: string | null;
  created_by_source?: string | null;
  last_updated_by_actor_id?: string | null;
  last_updated_by_source?: string | null;
  reassignment_batch_id?: string | null;
  reassigned_by?: string | null;
  reassigned_at?: string | null;
  reassignment_reason_id?: string | null;
  Instructor?: {
    name?: string | null;
    phone?: string | null;
  } | null;
  Learner?: {
    name?: string | null;
    phone?: string | null;
  } | null;
}

interface ScheduleAuditEntry {
  id: string;
  schedule_id: number;
  actor_id: string | null;
  source: string | null;
  action: string;
  old_data: Record<string, unknown> | null;
  new_data: Record<string, unknown> | null;
  changed_at: string;
}

interface ReassignmentBatch {
  id: string;
  actor_id: string | null;
  source: string;
  affected_count: number;
  created_at: string;
  note: string | null;
  reason_id: string | null;
}

interface ReconstructedBlock {
  availability_block_id: string;
  type: string;
  all_day: boolean;
  start_time: string;
  end_time: string;
  reason?: string;
  actor_id: string | null;
  source?: string | null;
  last_changed_at: string;
}

interface ReconstructedCalendar {
  instructor_id: string;
  date: string;
  cutoff_time: string;
  cutoff_inclusive: boolean;
  coverage: {
    status: "complete" | "partial" | "unavailable";
    notes: string[];
    earliest_schedule_audit?: string | null;
    earliest_block_audit?: string | null;
  };
  classes: Array<{
    schedule_id: number;
    start_time: string;
    end_time: string;
    status: string;
    learner_id: string;
    actor_id: string;
    last_event_action: string;
    last_changed_at: string;
  }>;
  blocks: ReconstructedBlock[];
}

interface InstructorRecord {
  id_instructor: string;
  name: string | null;
  phone: string | null;
  unavailability?: unknown;
}

interface TimelineClassRecord {
  id: number;
  date: string;
  start_time: string;
  end_time: string;
  status: string;
  learner_id: string | null;
  created_by_actor_id?: string | null;
  created_by_source?: string | null;
  last_updated_by_actor_id?: string | null;
  last_updated_by_source?: string | null;
  reassigned_by?: string | null;
  reassignment_batch_id?: string | null;
  Instructor?: { name?: string | null } | null;
  Learner?: { name?: string | null } | null;
}

// Untyped client alias for new audit tables/columns not yet in generated database.types.ts
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const auditSupabase = supabase as any;

// =============================================================================
// Time & Date Helpers (Standardized IST)
// =============================================================================

function formatTime12h(timeStr?: string | null): string {
  if (!timeStr) return "—";
  const parts = timeStr.trim().split(":");
  if (parts.length < 2) return timeStr;
  let hours = parseInt(parts[0], 10);
  const minutes = parts[1];
  if (isNaN(hours)) return timeStr;
  const ampm = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  hours = hours ? hours : 12;
  return `${hours}:${minutes} ${ampm}`;
}

function formatHourLabel(hour: number): string {
  if (hour === 0 || hour === 24) return "12 AM";
  if (hour === 12) return "12 PM";
  return hour > 12 ? `${hour - 12} PM` : `${hour} AM`;
}

function formatSlotCompact(
  startStr?: string | null,
  endStr?: string | null,
): string {
  if (!startStr || !endStr) return "";
  const sParts = startStr.trim().split(":");
  const eParts = endStr.trim().split(":");
  const sH = parseInt(sParts[0], 10);
  const sM = parseInt(sParts[1] || "0", 10);
  const eH = parseInt(eParts[0], 10);
  const eM = parseInt(eParts[1] || "0", 10);

  const sAmpm = sH >= 12 && sH < 24 ? "PM" : "AM";
  const eAmpm = eH >= 12 && eH < 24 ? "PM" : "AM";

  const sH12 = sH % 12 === 0 ? 12 : sH % 12;
  const eH12 = eH % 12 === 0 ? 12 : eH % 12;

  const sTime = sM === 0 ? `${sH12}` : `${sH12}:${sM < 10 ? "0" + sM : sM}`;
  const eTime = eM === 0 ? `${eH12}` : `${eH12}:${eM < 10 ? "0" + eM : eM}`;

  if (sAmpm === eAmpm) {
    return `${sTime} - ${eTime} ${eAmpm}`;
  }
  return `${sTime} ${sAmpm} - ${eTime} ${eAmpm}`;
}

function formatSlotIST(start?: string | null, end?: string | null): string {
  if (!start && !end) return "—";
  if (!start) return `${formatTime12h(end)} IST`;
  if (!end) return `${formatTime12h(start)} IST`;
  return `${formatTime12h(start)} - ${formatTime12h(end)} IST`;
}

function formatDateStandard(dateStr?: string | null): string {
  if (!dateStr) return "—";
  try {
    const parts = dateStr.split("T")[0].split("-");
    if (parts.length === 3) {
      const year = parseInt(parts[0], 10);
      const month = parseInt(parts[1], 10) - 1;
      const day = parseInt(parts[2], 10);
      const d = new Date(Date.UTC(year, month, day, 12, 0, 0));
      return new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(d);
    }
    const d = new Date(dateStr);
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(d);
  } catch {
    return dateStr;
  }
}

function formatDateTimeIST(isoString?: string | null): string {
  if (!isoString) return "—";
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return "—";
    return (
      new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }).format(d) + " IST"
    );
  } catch {
    return isoString;
  }
}

function formatDateWithDay(dateStr?: string | null): string {
  if (!dateStr) return "—";
  try {
    const parts = dateStr.split("T")[0].split("-");
    if (parts.length === 3) {
      const year = parseInt(parts[0], 10);
      const month = parseInt(parts[1], 10) - 1;
      const day = parseInt(parts[2], 10);
      const d = new Date(Date.UTC(year, month, day, 12, 0, 0));
      return new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata",
        weekday: "short",
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(d);
    }
    const d = new Date(dateStr);
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(d);
  } catch {
    return dateStr;
  }
}

function getDurationString(start?: string | null, end?: string | null): string {
  if (!start || !end) return "1 h";
  const s = parseTimeToDecimal(start);
  const e = parseTimeToDecimal(end);
  const diff = Math.max(0, e - s);
  if (Math.abs(diff - 1) < 0.05) return "1 h";
  if (diff < 1) return `${Math.round(diff * 60)} min`;
  const hours = Math.floor(diff);
  const mins = Math.round((diff - hours) * 60);
  if (mins === 0) return `${hours} h`;
  return `${hours} h ${mins} min`;
}

function parseTimeToDecimal(timeStr?: string | null): number {
  if (!timeStr) return 0;
  const parts = timeStr.split(":");
  const h = parseInt(parts[0], 10) || 0;
  const m = parseInt(parts[1], 10) || 0;
  return h + m / 60;
}

function intervalsOverlap(
  startA?: string | null,
  endA?: string | null,
  startB?: string | null,
  endB?: string | null,
): boolean {
  if (!startA || !endA || !startB || !endB) return false;
  const sA = parseTimeToDecimal(startA);
  const eA = parseTimeToDecimal(endA);
  const sB = parseTimeToDecimal(startB);
  const eB = parseTimeToDecimal(endB);
  return sA < eB && eA > sB;
}

// Timeout helper wrapped with AbortController
async function withTimeout<T = unknown>(
  promise: Promise<T> | PromiseLike<T>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error("Request timed out");
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
  });
  try {
    const res = await Promise.race([Promise.resolve(promise), timeoutPromise]);
    clearTimeout(timer);
    return res as T;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

// =============================================================================
// Micro Components
// =============================================================================

function CopyButton({
  text,
  label = "Copy",
}: {
  text: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <button
      type="button"
      onClick={handleCopy}
      title={`Copy ${label}`}
      className="inline-flex items-center gap-1 rounded p-0.5 text-slate-500 transition hover:text-slate-800"
      aria-label={`Copy ${label}`}
    >
      {copied ? (
        <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-600">
          <Check className="h-3 w-3" /> Copied
        </span>
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </button>
  );
}

function StatusBadge({ status }: { status?: string | null }) {
  const s = (status || "unknown").toLowerCase();
  if (s === "booked" || s === "completed" || s === "confirmed") {
    return (
      <Badge className="border-emerald-300 bg-emerald-50 font-medium capitalize text-emerald-800">
        {status}
      </Badge>
    );
  }
  if (s === "hold" || s === "tentative" || s === "pending_payment") {
    return (
      <Badge className="border-amber-300 bg-amber-50 font-medium capitalize text-amber-800">
        {status}
      </Badge>
    );
  }
  if (s === "cancelled" || s === "rejected" || s === "missed") {
    return (
      <Badge className="border-red-300 bg-red-50 font-medium capitalize text-red-800">
        {status}
      </Badge>
    );
  }
  if (s === "paused" || s === "reschedule_requested") {
    return (
      <Badge className="border-blue-300 bg-blue-50 font-medium capitalize text-blue-800">
        {status}
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      className="border-slate-300 bg-slate-50 capitalize text-slate-700"
    >
      {status || "Unknown"}
    </Badge>
  );
}

function SourceBadge({ source }: { source?: string | null }) {
  const s = source?.toLowerCase() ?? "";
  if (s.includes("sales") || s.includes("cratio")) {
    return (
      <Badge className="border-purple-300 bg-purple-100 text-purple-900">
        Sales Dashboard
      </Badge>
    );
  }
  if (s.includes("leave") || s.includes("reallocation")) {
    return (
      <Badge className="border-indigo-300 bg-indigo-100 text-indigo-900">
        {s.includes("leave") ? "Leave Replacement" : "Trainer Reallocation"}
      </Badge>
    );
  }
  if (s.includes("ops") || s === "tentative_edit") {
    return (
      <Badge className="border-blue-300 bg-blue-100 text-blue-900">
        {s === "ops_request_fulfillment"
          ? "Ops (Request)"
          : s === "ops_direct"
            ? "Ops Direct"
            : "Ops Console"}
      </Badge>
    );
  }
  if (s.includes("learner") || s.includes("booking_slot_change")) {
    return (
      <Badge className="border-emerald-300 bg-emerald-100 text-emerald-900">
        Learner App
      </Badge>
    );
  }
  if (s.includes("instructor")) {
    return (
      <Badge className="border-amber-300 bg-amber-100 text-amber-900">
        Instructor App
      </Badge>
    );
  }
  if (s.includes("system") || s.includes("cron") || s.includes("closeout")) {
    return (
      <Badge className="border-slate-300 bg-slate-100 text-slate-800">
        System Automation
      </Badge>
    );
  }
  if (s === "legacy_baseline") {
    return (
      <Badge
        variant="outline"
        className="border-slate-300 bg-slate-50 text-slate-600"
      >
        Pre-Audit Baseline
      </Badge>
    );
  }
  if (s === "unknown") {
    return (
      <Badge
        variant="outline"
        className="border-slate-300 bg-slate-50 text-slate-600"
      >
        Unknown Source
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="text-slate-700">
      {source || "Legacy (pre-audit)"}
    </Badge>
  );
}

function CoverageBadge({
  status,
}: {
  status: "complete" | "partial" | "unavailable";
}) {
  if (status === "complete") {
    return (
      <Badge className="gap-1.5 whitespace-nowrap border-emerald-300 bg-emerald-50 font-medium text-emerald-800">
        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" /> Audit
        Coverage: Verified
      </Badge>
    );
  }
  if (status === "partial") {
    return (
      <Badge className="gap-1.5 whitespace-nowrap border-amber-300 bg-amber-50 font-medium text-amber-800">
        <AlertTriangle className="h-3.5 w-3.5 text-amber-600" /> Audit Coverage:
        Partial
      </Badge>
    );
  }
  return (
    <Badge className="gap-1.5 whitespace-nowrap border-amber-300 bg-amber-50 font-medium text-amber-800">
      <AlertCircle className="h-3.5 w-3.5 text-amber-600" /> Pre-Audit Cutoff
      (Unavailable)
    </Badge>
  );
}

// Loading Skeleton Placeholders
function DetailsSkeleton() {
  return (
    <div
      className="animate-pulse space-y-6"
      aria-busy="true"
      aria-label="Loading class details"
    >
      <div className="h-24 rounded-lg bg-slate-200" />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="h-44 rounded-lg bg-slate-200" />
        <div className="h-44 rounded-lg bg-slate-200" />
        <div className="h-44 rounded-lg bg-slate-200" />
      </div>
      <div className="h-48 rounded-lg bg-slate-200" />
      <div className="h-36 rounded-lg bg-slate-200" />
    </div>
  );
}

function InstructorTimelineSkeleton() {
  return (
    <div
      className="animate-pulse space-y-6"
      aria-busy="true"
      aria-label="Loading instructor timeline"
    >
      <div className="h-24 rounded-lg bg-slate-200" />
      <div className="h-32 rounded-lg bg-slate-200" />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="h-64 rounded-lg bg-slate-200" />
        <div className="h-64 rounded-lg bg-slate-200" />
      </div>
    </div>
  );
}

// Horizontal Visual Day-Timeline Bar (Enhanced Structure & Details matching modern ops design)
function VisualDayTimeline({
  classes,
  blocks,
  onSelectSchedule,
  activeDate,
}: {
  classes: TimelineClassRecord[];
  blocks: ReconstructedBlock[];
  onSelectSchedule?: (id: number) => void;
  activeDate?: string;
}) {
  // Selected class state (defaults to the first class on this date)
  const [selectedClassId, setSelectedClassId] = useState<number | null>(null);

  // Compute active selected class
  const activeSelectedClassId = useMemo(() => {
    if (selectedClassId && classes.some((c) => c.id === selectedClassId)) {
      return selectedClassId;
    }
    return classes[0]?.id || null;
  }, [selectedClassId, classes]);

  const selectedClass = useMemo(() => {
    return classes.find((c) => c.id === activeSelectedClassId) || null;
  }, [activeSelectedClassId, classes]);

  // Conflict calculation on this date (ignoring cancelled/rejected/missed classes)
  const conflictInfo = useMemo(() => {
    const activeClasses = classes.filter(
      (c) =>
        !["cancelled", "rejected", "missed"].includes(
          (c.status || "").toLowerCase(),
        ),
    );
    for (let i = 0; i < activeClasses.length; i++) {
      for (let j = i + 1; j < activeClasses.length; j++) {
        const c1 = activeClasses[i];
        const c2 = activeClasses[j];
        if (
          intervalsOverlap(
            c1.start_time,
            c1.end_time,
            c2.start_time,
            c2.end_time,
          )
        ) {
          return { hasConflict: true, count: 1 };
        }
      }
    }
    for (const c of activeClasses) {
      for (const b of blocks) {
        if (b.all_day) return { hasConflict: true, count: 1 };
        if (
          intervalsOverlap(c.start_time, c.end_time, b.start_time, b.end_time)
        ) {
          return { hasConflict: true, count: 1 };
        }
      }
    }
    return { hasConflict: false, count: 0 };
  }, [classes, blocks]);

  // Continuous Full-Day Timeline (5:00 AM to 12:00 AM Midnight IST, expanding to 12 AM if earlier blocks exist)
  const { startHour, endHour, hours, totalHours } = useMemo(() => {
    let minH = 5; // 5:00 AM default start
    let maxH = 24; // 12:00 AM Midnight (24:00) default end

    for (const c of classes) {
      if (c.start_time)
        minH = Math.min(minH, Math.floor(parseTimeToDecimal(c.start_time)));
      if (c.end_time)
        maxH = Math.max(maxH, Math.ceil(parseTimeToDecimal(c.end_time)));
    }
    for (const b of blocks) {
      if (!b.all_day) {
        if (b.start_time)
          minH = Math.min(minH, Math.floor(parseTimeToDecimal(b.start_time)));
        if (b.end_time)
          maxH = Math.max(maxH, Math.ceil(parseTimeToDecimal(b.end_time)));
      }
    }

    const s = Math.min(5, Math.max(0, minH));
    const e = Math.max(24, maxH);
    const hrs: number[] = [];
    for (let h = s; h <= e; h++) {
      hrs.push(h);
    }
    return { startHour: s, endHour: e, hours: hrs, totalHours: e - s };
  }, [classes, blocks]);

  // Direct proportional mapping across continuous full-day timeline
  const getTimePercent = useCallback(
    (timeDecimal: number) => {
      if (totalHours <= 0) return 0;
      const pct = ((timeDecimal - startHour) / totalHours) * 100;
      return Math.max(0, Math.min(100, pct));
    },
    [startHour, totalHours],
  );

  return (
    <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      {/* 1. Card Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
        <div>
          <div className="flex items-center gap-2">
            <Calendar className="h-5 w-5 text-[#19D18D]" />
            <h3 className="text-base font-bold text-slate-900">Day schedule</h3>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            {formatDateWithDay(activeDate)} · all times in IST
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Badge
            variant="outline"
            className="border-slate-300 bg-slate-50 font-mono text-xs text-slate-700"
          >
            {classes.length} {classes.length === 1 ? "class" : "classes"}
          </Badge>
          <Badge
            variant="outline"
            className="border-slate-300 bg-slate-50 font-mono text-xs text-slate-700"
          >
            {blocks.length} grey {blocks.length === 1 ? "block" : "blocks"}
          </Badge>
          {conflictInfo.hasConflict ? (
            <Badge className="border-red-300 bg-red-50 font-medium text-red-800">
              ⚠ Conflict detected
            </Badge>
          ) : (
            <Badge className="border-emerald-300 bg-emerald-50 font-medium text-emerald-800">
              ✓ No conflict
            </Badge>
          )}
        </div>
      </div>

      {/* 2. Legend & Info */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
        <div className="flex items-center gap-4">
          <span className="flex items-center gap-1.5 font-medium">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-500" />{" "}
            Booked / completed
          </span>
          <span className="flex items-center gap-1.5 font-medium">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-amber-500" />{" "}
            Hold
          </span>
          <span className="flex items-center gap-1.5 font-medium">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-indigo-500" />{" "}
            Other
          </span>
          <span className="flex items-center gap-1.5 font-medium">
            <span className="inline-block h-2.5 w-2.5 rounded border border-dashed border-slate-400 bg-amber-100/60" />{" "}
            Grey block
          </span>
        </div>

        <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
          <span>
            {formatHourLabel(startHour)} – {formatHourLabel(endHour)} IST
          </span>
          <span className="text-slate-400">·</span>
          <span>Scroll horizontally to view full day →</span>
        </div>
      </div>

      {/* 3. Continuous Single Timeline Grid (No separate boxes per hour, clean full day) */}
      <div className="flex overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        {/* Left Sticky Row Labels Column */}
        <div className="sticky left-0 z-30 w-28 flex-shrink-0 select-none border-r border-slate-200 bg-slate-50 shadow-[2px_0_6px_-2px_rgba(0,0,0,0.06)]">
          <div className="h-8 border-b border-slate-200 bg-slate-100/80" />
          <div className="flex h-20 items-center justify-center px-2 text-center text-xs font-bold text-slate-700">
            Classes
          </div>
          <div className="flex h-16 items-center justify-center border-t border-slate-200 px-2 text-center text-xs font-bold text-slate-700">
            Grey blocks
          </div>
        </div>

        {/* Right Scrollable Timeline Track */}
        <div className="flex-1 overflow-x-auto pb-1">
          <div
            className="relative"
            style={{ minWidth: `${Math.max(2600, totalHours * 140)}px` }}
          >
            {/* Top Hour Axis Labels: clean, open, no individual boxes, with generous padding so 5 AM & 12 AM are fully visible */}
            <div className="relative h-8 select-none border-b border-slate-200 bg-slate-50/80 px-10">
              <div className="relative h-full text-[11px] font-semibold text-slate-500">
                {hours.map((h) => {
                  const pct = ((h - startHour) / totalHours) * 100;
                  return (
                    <div
                      key={`axis-${h}`}
                      className="absolute top-1.5 -translate-x-1/2 whitespace-nowrap font-mono text-[11px] font-medium text-slate-600"
                      style={{ left: `${pct}%` }}
                    >
                      {formatHourLabel(h)}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Row 1: Classes Track (h-20 for spacious, clear, bigger cards, padded to match axis) */}
            <div className="relative h-20 bg-white px-10">
              <div className="relative h-full">
                {/* Subtle Vertical Hour Guidelines (faint guidelines, NOT rigid boxes) */}
                {hours.map((h) => {
                  const pct = ((h - startHour) / totalHours) * 100;
                  return (
                    <div
                      key={`c-tick-${h}`}
                      className="pointer-events-none absolute bottom-0 top-0 border-r border-slate-100"
                      style={{ left: `${pct}%` }}
                    />
                  );
                })}

                {/* Render Class Cards */}
                {classes.map((c) => {
                  const s = parseTimeToDecimal(c.start_time);
                  const e = parseTimeToDecimal(c.end_time);
                  const leftPct = getTimePercent(s);
                  const rightPct = getTimePercent(e);
                  const widthPct = Math.max(2.0, rightPct - leftPct);
                  const isCompleted =
                    c.status === "completed" || c.status === "booked";
                  const isHold = c.status === "hold";
                  const isSelected = c.id === activeSelectedClassId;

                  return (
                    <button
                      type="button"
                      key={c.id}
                      onClick={() => setSelectedClassId(c.id)}
                      className={`absolute bottom-2 top-2 z-20 flex cursor-pointer flex-col items-center justify-center overflow-hidden rounded-xl px-1.5 py-1.5 text-white shadow-sm transition-all hover:z-30 hover:scale-[1.03] ${
                        isSelected
                          ? "font-bold shadow-md ring-2 ring-[#19D18D] ring-offset-2 ring-offset-white"
                          : "opacity-95 hover:opacity-100"
                      } ${
                        isCompleted
                          ? "border border-emerald-700 bg-emerald-600 hover:bg-emerald-700"
                          : isHold
                            ? "border border-amber-700 bg-amber-600 hover:bg-amber-700"
                            : "border border-indigo-700 bg-indigo-600 hover:bg-indigo-700"
                      }`}
                      style={{
                        left: `calc(${leftPct}% + 3px)`,
                        width: `calc(${widthPct}% - 6px)`,
                      }}
                      title={`Class #${c.id} (${formatSlotIST(c.start_time, c.end_time)}) - ${c.status}\nClick to inspect details`}
                    >
                      <span className="whitespace-nowrap text-sm font-extrabold leading-tight tracking-tight text-white drop-shadow-sm">
                        #{c.id}
                      </span>
                      <span className="mt-1 whitespace-nowrap font-mono text-[11px] font-semibold leading-tight tracking-tighter text-white/95">
                        {formatSlotCompact(c.start_time, c.end_time)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Row 2: Grey Blocks Track (h-16, padded to match axis) */}
            <div className="relative h-16 border-t border-slate-200 bg-white px-10">
              <div className="relative h-full">
                {/* Subtle Vertical Hour Guidelines */}
                {hours.map((h) => {
                  const pct = ((h - startHour) / totalHours) * 100;
                  return (
                    <div
                      key={`b-tick-${h}`}
                      className="pointer-events-none absolute bottom-0 top-0 border-r border-slate-100"
                      style={{ left: `${pct}%` }}
                    />
                  );
                })}

                {/* Render Grey Blocks or Empty text */}
                {blocks.length === 0 ? (
                  <div className="flex h-full items-center text-xs font-normal italic text-slate-500">
                    No grey blocks on this date
                  </div>
                ) : (
                  blocks.map((b, idx) => {
                    if (b.all_day) {
                      return (
                        <div
                          key={`blk-${idx}`}
                          className="absolute inset-y-2 z-10 flex items-center justify-center rounded-lg border border-amber-300 bg-amber-100/90 px-3 text-xs font-medium text-amber-950 shadow-sm"
                          style={{ left: "0%", width: "100%" }}
                          title={`All Day Grey Block: ${b.reason || b.type}`}
                        >
                          <span className="font-bold">All Day Block:</span>
                          <span className="ml-1.5 text-amber-800">
                            {b.reason || b.type.replace("_", " ")}
                          </span>
                        </div>
                      );
                    }
                    const s = parseTimeToDecimal(b.start_time);
                    const e = parseTimeToDecimal(b.end_time);
                    const leftPct = getTimePercent(s);
                    const rightPct = getTimePercent(e);
                    const widthPct = Math.max(3, rightPct - leftPct);

                    return (
                      <div
                        key={`blk-${idx}`}
                        className="absolute bottom-2 top-2 z-10 flex flex-col items-center justify-center overflow-hidden rounded-lg border border-amber-400 bg-amber-200/95 px-2 text-center text-xs font-medium leading-tight text-amber-950 shadow-sm hover:z-30 hover:shadow"
                        style={{
                          left: `calc(${leftPct}% + 2px)`,
                          width: `calc(${widthPct}% - 4px)`,
                        }}
                        title={`Grey Block (${formatSlotIST(b.start_time, b.end_time)}): ${b.reason || b.type}`}
                      >
                        <span className="max-w-full truncate text-xs font-bold">
                          {b.reason || b.type.replace("_", " ")}
                        </span>
                        <span className="mt-0.5 whitespace-nowrap font-mono text-[11px] font-semibold text-amber-900">
                          {formatSlotCompact(b.start_time, b.end_time)}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 4. Selected Class Details Bottom Card (matching user mockup) */}
      {selectedClass && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-slate-50/80 p-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-slate-900">
                Class #{selectedClass.id} ·{" "}
                {selectedClass.Learner?.name ||
                  (selectedClass.learner_id ? "Learner Assigned" : "Held Slot")}
              </span>
              <StatusBadge status={selectedClass.status} />
            </div>
            <div className="font-mono text-xs text-slate-600">
              {formatSlotIST(selectedClass.start_time, selectedClass.end_time)}{" "}
              ·{" "}
              {getDurationString(
                selectedClass.start_time,
                selectedClass.end_time,
              )}
            </div>
          </div>
          <Button
            onClick={() =>
              onSelectSchedule && onSelectSchedule(selectedClass.id)
            }
            className="gap-2 bg-[#19D18D] pb-1.5 pt-2.5 font-bold text-white shadow-sm hover:bg-[#15b87b] focus-visible:ring-2 focus-visible:ring-[#19D18D]"
          >
            Investigate class <ExternalLink className="h-4 w-4" />
          </Button>
        </div>
      )}
    </div>
  );
}

// =============================================================================
// Main Component
// =============================================================================

export default function DisputeResolutionViewer() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialScheduleId = searchParams.get("schedule_id") || "";

  // Active Tab state (controlled)
  const [activeTab, setActiveTab] = useState<string>("per-class");

  // Tab 1 (Per-Class) State
  const [scheduleIdInput, setScheduleIdInput] = useState(initialScheduleId);
  const [activeScheduleId, setActiveScheduleId] = useState<number | null>(
    initialScheduleId && /^\d+$/.test(initialScheduleId)
      ? Number(initialScheduleId)
      : null,
  );
  const [scheduleRequestState, setScheduleRequestState] =
    useState<RequestState>(
      initialScheduleId && /^\d+$/.test(initialScheduleId) ? "loading" : "idle",
    );
  const [scheduleErrorCause, setScheduleErrorCause] =
    useState<ErrorCause>(null);

  // Tab 2 (Per-Instructor) State
  const todayIST = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
  }).format(new Date());
  const [selectedInstructorId, setSelectedInstructorId] = useState<string>("");
  const [activeInstructorId, setActiveInstructorId] = useState<string>("");
  const [selectedDate, setSelectedDate] = useState<string>(todayIST);
  const [activeDate, setActiveDate] = useState<string>(todayIST);
  const [instructorRequestState, setInstructorRequestState] =
    useState<RequestState>("idle");
  const [instructorErrorCause, setInstructorErrorCause] =
    useState<ErrorCause>(null);
  const [instructorSourceFilter, setInstructorSourceFilter] =
    useState<string>("all");
  const [instructorActionFilter, setInstructorActionFilter] =
    useState<string>("all");
  const [instructorActorFilter, setInstructorActorFilter] =
    useState<string>("");

  // Request counter to cancel stale in-flight responses
  const activeClassRequestIdRef = useRef(0);
  const activeInstructorRequestIdRef = useRef(0);

  // Client-side Input Validation
  const trimmedScheduleInput = scheduleIdInput.trim();
  const isScheduleUUID =
    trimmedScheduleInput.includes("-") && trimmedScheduleInput.length > 15;
  const isScheduleNumeric = /^\d+$/.test(trimmedScheduleInput);
  const isScheduleInvalid =
    trimmedScheduleInput.length > 0 && !isScheduleNumeric && !isScheduleUUID;

  const trimmedInstructorInput = selectedInstructorId.trim();
  const isInstructorUUIDValid = UUID_REGEX.test(trimmedInstructorInput);
  const isInstructorInvalid =
    trimmedInstructorInput.length > 0 && !isInstructorUUIDValid;

  // ---------------------------------------------------------------------------
  // Helper Query: When user pastes an Instructor UUID in the Class tab
  // ---------------------------------------------------------------------------
  const {
    data: matchedInstructorClasses = [],
    isLoading: isLoadingInstructorClasses,
  } = useQuery<TimelineClassRecord[]>({
    queryKey: ["matched_instructor_classes", trimmedScheduleInput],
    enabled: isScheduleUUID,
    queryFn: async () => {
      const { data, error } = await auditSupabase
        .from("Schedule")
        .select(
          "id, date, start_time, end_time, status, Instructor:instructor_id(name)",
        )
        .eq("instructor_id", trimmedScheduleInput)
        .order("id", { ascending: false })
        .limit(6);

      if (error) return [];
      return (data || []) as TimelineClassRecord[];
    },
  });

  // ---------------------------------------------------------------------------
  // Tab 1 Queries: Per-Class Schedule Details
  // ---------------------------------------------------------------------------
  const {
    data: schedule,
    isLoading: isScheduleLoading,
    refetch: refetchSchedule,
  } = useQuery<ScheduleRecord | null>({
    queryKey: ["dispute_schedule", activeScheduleId],
    enabled: !!activeScheduleId && !isNaN(activeScheduleId),
    retry: 1,
    queryFn: async () => {
      const currentRequestId = ++activeClassRequestIdRef.current;
      setScheduleRequestState("loading");
      setScheduleErrorCause(null);

      try {
        const queryPromise = auditSupabase
          .from("Schedule")
          .select(
            `
            id, instructor_id, learner_id, date, start_time, end_time, status, created_at,
            created_by_actor_id, created_by_source, last_updated_by_actor_id, last_updated_by_source,
            reassignment_batch_id, reassigned_by, reassigned_at, reassignment_reason_id,
            Instructor:instructor_id(name, phone),
            Learner:learner_id(name, phone)
          `,
          )
          .eq("id", activeScheduleId)
          .maybeSingle();

        const { data, error } = (await withTimeout(
          queryPromise,
          REQUEST_TIMEOUT_MS,
        )) as { data: ScheduleRecord | null; error: unknown };

        if (currentRequestId !== activeClassRequestIdRef.current) return null;

        if (error) {
          setScheduleRequestState("error");
          setScheduleErrorCause("server_error");
          throw error;
        }

        if (!data) {
          setScheduleRequestState("empty");
          setScheduleErrorCause("not_found");
          return null;
        }

        setScheduleRequestState("success");
        return data;
      } catch (err: unknown) {
        if (currentRequestId === activeClassRequestIdRef.current) {
          setScheduleRequestState("error");
          if (err instanceof Error && err.name === "TimeoutError") {
            setScheduleErrorCause("timeout");
          } else {
            setScheduleErrorCause("server_error");
          }
        }
        throw err;
      }
    },
  });

  // Schedule Audit Log History
  const { data: auditLog = [], isLoading: isAuditLoading } = useQuery<
    ScheduleAuditEntry[]
  >({
    queryKey: ["dispute_schedule_audit", activeScheduleId],
    enabled: !!activeScheduleId && scheduleRequestState === "success",
    queryFn: async () => {
      const { data, error } = await auditSupabase
        .from("schedule_audit_log")
        .select("*")
        .eq("schedule_id", activeScheduleId)
        .order("changed_at", { ascending: false });

      if (error) return [];
      return (data || []) as ScheduleAuditEntry[];
    },
  });

  // Reassignment Batch Details
  const { data: batchDetails } = useQuery<ReassignmentBatch | null>({
    queryKey: ["dispute_batch", schedule?.reassignment_batch_id],
    enabled: !!schedule?.reassignment_batch_id,
    queryFn: async () => {
      const { data, error } = await auditSupabase
        .from("reassignment_batches")
        .select("*")
        .eq("id", schedule?.reassignment_batch_id)
        .maybeSingle();

      if (error) return null;
      return data as ReassignmentBatch | null;
    },
  });

  // Point-in-Time Calendar Reconstruction (RPC)
  const { data: reconstructedCalendar, isLoading: isReconstructionLoading } =
    useQuery<ReconstructedCalendar | null>({
      queryKey: [
        "dispute_calendar_reconstruction",
        schedule?.instructor_id,
        schedule?.date,
        schedule?.created_at,
      ],
      enabled:
        !!schedule?.instructor_id && !!schedule?.date && !!schedule?.created_at,
      queryFn: async () => {
        const { data, error } = await auditSupabase.rpc(
          "reconstruct_calendar_at_timestamp",
          {
            p_instructor_id: schedule!.instructor_id,
            p_date: schedule!.date,
            p_cutoff_time: schedule!.created_at,
            p_inclusive: false, // State strictly prior to booking creation
          },
        );

        if (error) throw error;
        return data as ReconstructedCalendar | null;
      },
    });

  // ---------------------------------------------------------------------------
  // Tab 2 Queries: Per-Instructor Timeline
  // ---------------------------------------------------------------------------
  const {
    data: instructorData,
    isLoading: isInstructorLoading,
    refetch: refetchInstructor,
  } = useQuery<InstructorRecord | null>({
    queryKey: ["instructor_info", activeInstructorId],
    enabled: !!activeInstructorId,
    retry: 1,
    queryFn: async () => {
      const currentRequestId = ++activeInstructorRequestIdRef.current;
      setInstructorRequestState("loading");
      setInstructorErrorCause(null);

      try {
        const queryPromise = auditSupabase
          .from("Instructor")
          .select("id_instructor, name, phone, unavailability")
          .eq("id_instructor", activeInstructorId)
          .maybeSingle();

        const { data, error } = (await withTimeout(
          queryPromise,
          REQUEST_TIMEOUT_MS,
        )) as { data: InstructorRecord | null; error: unknown };

        if (currentRequestId !== activeInstructorRequestIdRef.current)
          return null;

        if (error) {
          setInstructorRequestState("error");
          setInstructorErrorCause("server_error");
          throw error;
        }

        if (!data) {
          setInstructorRequestState("empty");
          setInstructorErrorCause("not_found");
          return null;
        }

        setInstructorRequestState("success");
        return data;
      } catch (err: unknown) {
        if (currentRequestId === activeInstructorRequestIdRef.current) {
          setInstructorRequestState("error");
          if (err instanceof Error && err.name === "TimeoutError") {
            setInstructorErrorCause("timeout");
          } else {
            setInstructorErrorCause("server_error");
          }
        }
        throw err;
      }
    },
  });

  // Calendar Replay for Instructor
  const { data: instructorCalendarReplay, isLoading: isReplayLoading } =
    useQuery<ReconstructedCalendar | null>({
      queryKey: ["instructor_replay", activeInstructorId, activeDate],
      enabled:
        !!activeInstructorId &&
        !!activeDate &&
        instructorRequestState === "success",
      queryFn: async () => {
        const { data, error } = await auditSupabase.rpc(
          "reconstruct_calendar_at_timestamp",
          {
            p_instructor_id: activeInstructorId,
            p_date: activeDate,
            p_cutoff_time: new Date().toISOString(),
            p_inclusive: true,
          },
        );

        if (error) throw error;
        return data as ReconstructedCalendar | null;
      },
    });

  // Scheduled Classes on date (with actor & source attribution for Tab 2 filtering)
  const { data: instructorClassesOnDate = [], isLoading: isClassesLoading } =
    useQuery<TimelineClassRecord[]>({
      queryKey: ["instructor_classes_on_date", activeInstructorId, activeDate],
      enabled:
        !!activeInstructorId &&
        !!activeDate &&
        instructorRequestState === "success",
      queryFn: async () => {
        const { data, error } = await auditSupabase
          .from("Schedule")
          .select(
            "id, date, start_time, end_time, status, learner_id, created_by_actor_id, created_by_source, last_updated_by_actor_id, last_updated_by_source, reassigned_by, reassignment_batch_id, Learner:learner_id(name)",
          )
          .eq("instructor_id", activeInstructorId)
          .eq("date", activeDate)
          .order("start_time", { ascending: true });

        if (error) return [];
        return (data || []) as TimelineClassRecord[];
      },
    });

  // ---------------------------------------------------------------------------
  // Action Handlers
  // ---------------------------------------------------------------------------
  const handleSearchClass = (e: React.FormEvent) => {
    e.preventDefault();
    if (isScheduleNumeric) {
      const id = Number(trimmedScheduleInput);
      setActiveScheduleId(id);
      setSearchParams({ schedule_id: id.toString() });
    }
  };

  const handleSelectScheduleId = useCallback(
    (id: number) => {
      setScheduleIdInput(id.toString());
      setActiveScheduleId(id);
      setSearchParams({ schedule_id: id.toString() });
      setActiveTab("per-class");
      window.scrollTo({ top: 0, behavior: "smooth" });
    },
    [setSearchParams],
  );

  const handleFilterInstructor = (e: React.FormEvent) => {
    e.preventDefault();
    if (isInstructorUUIDValid && selectedDate) {
      setActiveInstructorId(trimmedInstructorInput);
      setActiveDate(selectedDate);
    }
  };

  // Filtered classes and blocks for Tab 2 (Actor / Source / Action filters)
  const filteredInstructorClasses = useMemo(() => {
    const actorNeedle = instructorActorFilter.trim().toLowerCase();
    return instructorClassesOnDate.filter((c) => {
      const effectiveSource = (
        c.last_updated_by_source ||
        c.created_by_source ||
        "unknown"
      ).toLowerCase();
      const effectiveActor = (
        c.last_updated_by_actor_id ||
        c.created_by_actor_id ||
        c.reassigned_by ||
        ""
      ).toLowerCase();
      const isReassigned = !!(c.reassignment_batch_id || c.reassigned_by);
      const isRemoved = ["cancelled", "rejected", "missed"].includes(
        (c.status || "").toLowerCase(),
      );

      if (instructorSourceFilter !== "all") {
        if (
          instructorSourceFilter === "sales" &&
          !effectiveSource.includes("sales") &&
          !effectiveSource.includes("cratio")
        )
          return false;
        if (
          instructorSourceFilter === "ops" &&
          !effectiveSource.includes("ops") &&
          effectiveSource !== "tentative_edit"
        )
          return false;
        if (
          instructorSourceFilter === "reallocation" &&
          !effectiveSource.includes("leave") &&
          !effectiveSource.includes("reallocation")
        )
          return false;
        if (
          instructorSourceFilter === "instructor" &&
          !effectiveSource.includes("instructor")
        )
          return false;
        if (
          instructorSourceFilter === "system" &&
          !effectiveSource.includes("system") &&
          !effectiveSource.includes("cron") &&
          !effectiveSource.includes("closeout")
        )
          return false;
        if (
          instructorSourceFilter === "learner" &&
          !effectiveSource.includes("learner") &&
          !effectiveSource.includes("booking_slot_change")
        )
          return false;
        if (
          instructorSourceFilter === "legacy" &&
          effectiveSource !== "unknown" &&
          effectiveSource !== "legacy_baseline"
        )
          return false;
      }

      if (instructorActionFilter === "reassigned" && !isReassigned)
        return false;
      if (instructorActionFilter === "removed" && !isRemoved) return false;
      if (instructorActionFilter === "created" && (isReassigned || isRemoved))
        return false;

      if (actorNeedle && !effectiveActor.includes(actorNeedle)) return false;
      return true;
    });
  }, [
    instructorClassesOnDate,
    instructorSourceFilter,
    instructorActionFilter,
    instructorActorFilter,
  ]);

  const filteredInstructorBlocks = useMemo(() => {
    const blocks = instructorCalendarReplay?.blocks || [];
    const actorNeedle = instructorActorFilter.trim().toLowerCase();
    return blocks.filter((b) => {
      const effectiveSource = (b.source || "unknown").toLowerCase();
      const effectiveActor = (b.actor_id || "").toLowerCase();

      if (instructorSourceFilter !== "all") {
        if (
          instructorSourceFilter === "sales" &&
          !effectiveSource.includes("sales")
        )
          return false;
        if (
          instructorSourceFilter === "ops" &&
          !effectiveSource.includes("ops")
        )
          return false;
        if (
          instructorSourceFilter === "reallocation" &&
          !effectiveSource.includes("leave") &&
          !effectiveSource.includes("reallocation")
        )
          return false;
        if (
          instructorSourceFilter === "instructor" &&
          !effectiveSource.includes("instructor")
        )
          return false;
        if (
          instructorSourceFilter === "system" &&
          !effectiveSource.includes("system") &&
          !effectiveSource.includes("cron")
        )
          return false;
        if (instructorSourceFilter === "learner") return false;
        if (
          instructorSourceFilter === "legacy" &&
          effectiveSource !== "unknown" &&
          effectiveSource !== "legacy_baseline"
        )
          return false;
      }
      if (
        instructorActionFilter === "reassigned" ||
        instructorActionFilter === "removed"
      )
        return false;
      if (actorNeedle && !effectiveActor.includes(actorNeedle)) return false;
      return true;
    });
  }, [
    instructorCalendarReplay?.blocks,
    instructorSourceFilter,
    instructorActionFilter,
    instructorActorFilter,
  ]);

  // ---------------------------------------------------------------------------
  // Conflict & Verdict Computation (Section A: 3-State Verdict)
  // ---------------------------------------------------------------------------
  const conflictDetected = useMemo(() => {
    if (!schedule || !reconstructedCalendar) return null;
    const bookingStart = schedule.start_time;
    const bookingEnd = schedule.end_time;

    // Overlapping grey blocks
    const conflictingBlock = reconstructedCalendar.blocks?.find((b) => {
      if (b.all_day) return true;
      return intervalsOverlap(
        bookingStart,
        bookingEnd,
        b.start_time,
        b.end_time,
      );
    });

    if (conflictingBlock) {
      return {
        type: "block",
        reason: conflictingBlock.reason || conflictingBlock.type,
        actor: conflictingBlock.actor_id,
        time: formatSlotIST(
          conflictingBlock.start_time,
          conflictingBlock.end_time,
        ),
      };
    }

    // Overlapping other classes
    const conflictingClass = reconstructedCalendar.classes?.find((c) => {
      if (c.schedule_id === schedule.id) return false;
      return intervalsOverlap(
        bookingStart,
        bookingEnd,
        c.start_time,
        c.end_time,
      );
    });

    if (conflictingClass) {
      return {
        type: "class",
        scheduleId: conflictingClass.schedule_id,
        time: formatSlotIST(
          conflictingClass.start_time,
          conflictingClass.end_time,
        ),
      };
    }

    return null;
  }, [schedule, reconstructedCalendar]);

  // 3-State Verdict: "open" | "conflict" | "inconclusive"
  const verdictState = useMemo<"open" | "conflict" | "inconclusive">(() => {
    if (!schedule || isScheduleLoading || isReconstructionLoading) {
      return "inconclusive";
    }

    const coverageStatus = reconstructedCalendar?.coverage?.status;

    // If coverage is explicitly unavailable or missing
    if (
      !reconstructedCalendar ||
      !coverageStatus ||
      coverageStatus === "unavailable"
    ) {
      return "inconclusive";
    }

    // If conflict detected (even under partial coverage, a detected overlap is proven)
    if (conflictDetected) {
      return "conflict";
    }

    // Partial coverage when cutoff predates schedule audit log -> inconclusive
    if (coverageStatus === "partial") {
      const predatesScheduleAudit = reconstructedCalendar.coverage.notes?.some(
        (n) => n.toLowerCase().includes("predates schedule audit"),
      );
      if (predatesScheduleAudit) {
        return "inconclusive";
      }
      return "open";
    }

    // Complete verified audit coverage
    if (coverageStatus === "complete") {
      return "open";
    }

    return "inconclusive";
  }, [
    schedule,
    reconstructedCalendar,
    conflictDetected,
    isScheduleLoading,
    isReconstructionLoading,
  ]);

  // Wording: "booking was created" vs "slot was held"
  const actionVerb = useMemo(() => {
    if (schedule?.status?.toLowerCase() === "hold" && !schedule?.learner_id) {
      return "slot was held";
    }
    return "booking was created";
  }, [schedule]);

  return (
    <div className="min-h-screen bg-slate-50 p-6 text-slate-800">
      {/* Top Header */}
      <header className="mx-auto mb-6 max-w-7xl">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4">
          <div className="flex items-center gap-3">
            <Link to="/admin">
              <Button
                variant="ghost"
                size="sm"
                className="gap-2 text-slate-700 hover:text-slate-900 focus-visible:ring-2 focus-visible:ring-[#19D18D]"
              >
                <ArrowLeft className="h-4 w-4" /> Admin Console
              </Button>
            </Link>
            <div className="h-4 w-px bg-slate-300" />
            <h1 className="flex items-center gap-2 text-xl font-bold text-slate-900">
              <Shield className="h-5 w-5 text-[#19D18D]" />
              Booking Actor Identity & Calendar Audit Trail
            </h1>
          </div>
          <Badge
            variant="outline"
            className="border-slate-300 bg-white font-medium text-slate-600"
          >
            Ops Control Tower / Dispute Resolution
          </Badge>
        </div>
      </header>

      <main className="mx-auto max-w-7xl">
        <Tabs
          value={activeTab}
          onValueChange={setActiveTab}
          className="space-y-6"
        >
          <TabsList className="rounded-lg border border-slate-200 bg-white p-1">
            <TabsTrigger
              value="per-class"
              className="gap-2 font-medium focus-visible:ring-2 focus-visible:ring-[#19D18D] data-[state=active]:bg-[#19D18D] data-[state=active]:font-bold data-[state=active]:text-white"
            >
              <History className="h-4 w-4" /> Per-Class Dispute Investigation
            </TabsTrigger>
            <TabsTrigger
              value="per-instructor"
              className="gap-2 font-medium focus-visible:ring-2 focus-visible:ring-[#19D18D] data-[state=active]:bg-[#19D18D] data-[state=active]:font-bold data-[state=active]:text-white"
            >
              <Users className="h-4 w-4" /> Per-Instructor Audit Trail
            </TabsTrigger>
          </TabsList>

          {/* ================================================================= */}
          {/* TAB 1: PER-CLASS DISPUTE INVESTIGATION                            */}
          {/* ================================================================= */}
          <TabsContent value="per-class" className="space-y-6">
            <Card className="border-slate-200 bg-white shadow-sm">
              <CardHeader className="pb-3">
                <CardTitle className="text-base font-semibold text-slate-900">
                  Inspect Schedule Booking History
                </CardTitle>
                <CardDescription className="text-xs text-slate-600">
                  Enter any numeric <strong>Schedule ID</strong> to uncover who
                  booked it, through which surface, and reconstruct what the
                  instructor&apos;s calendar looked like at that exact second.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <form
                  onSubmit={handleSearchClass}
                  className="max-w-lg space-y-2"
                >
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      <Input
                        placeholder="Enter Schedule ID (e.g. 12345)"
                        value={scheduleIdInput}
                        onChange={(e) => setScheduleIdInput(e.target.value)}
                        className={`h-11 pl-10 focus-visible:ring-2 focus-visible:ring-[#19D18D] ${
                          isScheduleInvalid
                            ? "border-red-400 focus-visible:ring-red-500"
                            : ""
                        }`}
                        aria-invalid={isScheduleInvalid}
                        aria-describedby={
                          isScheduleInvalid ? "schedule-input-error" : undefined
                        }
                      />
                    </div>
                    <Button
                      type="submit"
                      disabled={
                        isScheduleLoading ||
                        isScheduleInvalid ||
                        !trimmedScheduleInput
                      }
                      className="h-11 bg-[#19D18D] px-6 pb-1.5 pt-2.5 font-bold text-white shadow-sm hover:bg-[#15b87b] focus-visible:ring-2 focus-visible:ring-[#19D18D]"
                    >
                      {isScheduleLoading ? (
                        <>
                          <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                          Investigating...
                        </>
                      ) : (
                        "Investigate"
                      )}
                    </Button>
                  </div>

                  {/* Inline Validation Error */}
                  {isScheduleInvalid && (
                    <p
                      id="schedule-input-error"
                      className="text-xs font-medium text-red-600"
                    >
                      Enter a valid numeric Schedule ID (digits only).
                    </p>
                  )}
                </form>

                {/* UUID Warning Helper Banner */}
                {isScheduleUUID && (
                  <Alert
                    className="mt-2 border-blue-200 bg-blue-50 text-blue-900"
                    role="alert"
                  >
                    <User className="h-4 w-4 text-blue-600" />
                    <AlertTitle className="text-sm font-semibold">
                      You entered an Instructor UUID!
                    </AlertTitle>
                    <AlertDescription className="mt-1 space-y-2 text-xs text-blue-800">
                      <p>
                        Schedule IDs are numbers (e.g. <code>93759</code>). To
                        inspect this instructor&apos;s classes, click any class
                        below:
                      </p>
                      {isLoadingInstructorClasses ? (
                        <div className="flex items-center gap-2 py-1 text-slate-600">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />{" "}
                          Fetching instructor classes...
                        </div>
                      ) : matchedInstructorClasses.length > 0 ? (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {matchedInstructorClasses.map((c) => (
                            <Button
                              key={c.id}
                              size="sm"
                              variant="outline"
                              onClick={() => handleSelectScheduleId(c.id)}
                              className="h-7 border-blue-300 bg-white text-xs text-blue-800 hover:bg-blue-100"
                            >
                              Class #{c.id} ({formatDateStandard(c.date)} •{" "}
                              {formatTime12h(c.start_time)})
                            </Button>
                          ))}
                        </div>
                      ) : (
                        <p className="italic text-slate-600">
                          No classes found for this instructor UUID.
                        </p>
                      )}
                    </AlertDescription>
                  </Alert>
                )}
              </CardContent>
            </Card>

            {/* Loading State: Skeletons */}
            {scheduleRequestState === "loading" && <DetailsSkeleton />}

            {/* Error & Empty States (Section B.4) */}
            {scheduleRequestState === "empty" &&
              scheduleErrorCause === "not_found" && (
                <Alert variant="destructive" role="alert" aria-live="polite">
                  <AlertCircle className="h-4 w-4" />
                  <AlertTitle>Schedule Not Found</AlertTitle>
                  <AlertDescription>
                    No schedule found with ID #{activeScheduleId}. Check the ID
                    and try again.
                  </AlertDescription>
                </Alert>
              )}

            {scheduleRequestState === "error" &&
              scheduleErrorCause === "timeout" && (
                <Alert
                  className="border-amber-300 bg-amber-50 text-amber-900"
                  role="alert"
                  aria-live="polite"
                >
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                  <AlertTitle>Request Timed Out</AlertTitle>
                  <AlertDescription className="mt-1 flex items-center justify-between gap-2">
                    <span>
                      The database took longer than 15 seconds to reply. Check
                      your connection.
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => refetchSchedule()}
                      className="border-amber-400 bg-white text-amber-900 hover:bg-amber-100"
                    >
                      <RefreshCw className="mr-1 h-3 w-3" /> Retry
                    </Button>
                  </AlertDescription>
                </Alert>
              )}

            {scheduleRequestState === "error" &&
              scheduleErrorCause === "server_error" && (
                <Alert variant="destructive" role="alert" aria-live="polite">
                  <XCircle className="h-4 w-4" />
                  <AlertTitle>Server Error</AlertTitle>
                  <AlertDescription className="mt-1 flex items-center justify-between gap-2">
                    <span>
                      Something went wrong on our side retrieving schedule #
                      {activeScheduleId}.
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => refetchSchedule()}
                      className="border-red-400 bg-white text-red-900 hover:bg-red-100"
                    >
                      <RefreshCw className="mr-1 h-3 w-3" /> Retry
                    </Button>
                  </AlertDescription>
                </Alert>
              )}

            {/* Schedule Details Loaded (Success State) */}
            {scheduleRequestState === "success" && schedule && (
              <div className="space-y-6">
                {/* 1. Primary Verdict Banner (Section A: 3-State Verdict) */}
                {verdictState === "open" && (
                  <Alert
                    className="border-emerald-300 bg-emerald-50 text-emerald-950 shadow-sm"
                    role="status"
                  >
                    <div className="flex w-full items-start justify-between">
                      <div className="flex items-start gap-3">
                        <ShieldCheck className="mt-0.5 h-6 w-6 flex-shrink-0 text-emerald-600" />
                        <div>
                          <AlertTitle className="text-base font-bold text-emerald-900">
                            Dispute Finding: Slot was Open at Booking Time
                          </AlertTitle>
                          <AlertDescription className="mt-1 text-sm leading-relaxed text-emerald-800">
                            The instructor&apos;s calendar had verified audit
                            coverage with no conflicting grey blocks or classes
                            at{" "}
                            <strong>
                              {formatSlotIST(
                                schedule.start_time,
                                schedule.end_time,
                              )}
                            </strong>{" "}
                            when this {actionVerb}.
                          </AlertDescription>
                        </div>
                      </div>
                      <CoverageBadge status="complete" />
                    </div>
                  </Alert>
                )}

                {verdictState === "conflict" && conflictDetected && (
                  <Alert
                    className="border-red-300 bg-red-50 text-red-950 shadow-sm"
                    role="status"
                  >
                    <div className="flex w-full items-start justify-between">
                      <div className="flex items-start gap-3">
                        <ShieldAlert className="mt-0.5 h-6 w-6 flex-shrink-0 text-red-600" />
                        <div>
                          <AlertTitle className="text-base font-bold text-red-900">
                            Dispute Finding: Conflict Present at Booking Time
                          </AlertTitle>
                          <AlertDescription className="mt-1 text-sm leading-relaxed text-red-800">
                            {conflictDetected.type === "block" ? (
                              <span>
                                At the exact moment this {actionVerb} on{" "}
                                <strong>
                                  {formatDateTimeIST(schedule.created_at)}
                                </strong>
                                , the instructor had an active{" "}
                                <strong>
                                  unavailability block ({conflictDetected.time})
                                </strong>{" "}
                                recorded as{" "}
                                <em>&ldquo;{conflictDetected.reason}&rdquo;</em>
                                . The class was assigned into an already blocked
                                slot!
                              </span>
                            ) : (
                              <span>
                                At the moment this {actionVerb}, another class
                                (#
                                {conflictDetected.scheduleId} at{" "}
                                {conflictDetected.time}) was already scheduled
                                on this instructor&apos;s calendar.
                              </span>
                            )}
                          </AlertDescription>
                        </div>
                      </div>
                      <CoverageBadge
                        status={
                          reconstructedCalendar?.coverage?.status || "complete"
                        }
                      />
                    </div>
                  </Alert>
                )}

                {verdictState === "inconclusive" && (
                  <Alert
                    className="border-amber-300 bg-amber-50 text-amber-950 shadow-sm"
                    role="status"
                  >
                    <div className="flex w-full items-start justify-between">
                      <div className="flex items-start gap-3">
                        <AlertCircle className="mt-0.5 h-6 w-6 flex-shrink-0 text-amber-600" />
                        <div>
                          <AlertTitle className="text-base font-bold text-amber-900">
                            Inconclusive: Audit Data Not Available for This
                            Booking
                          </AlertTitle>
                          <AlertDescription className="mt-1 text-sm leading-relaxed text-amber-800">
                            This class was created on{" "}
                            <strong>
                              {formatDateTimeIST(schedule.created_at)}
                            </strong>
                            , which predates the activation of the audit log
                            system. Historical calendar state cannot be verified
                            without baseline audit snapshots.
                          </AlertDescription>
                        </div>
                      </div>
                      <CoverageBadge
                        status={
                          reconstructedCalendar?.coverage?.status ||
                          "unavailable"
                        }
                      />
                    </div>
                  </Alert>
                )}

                {/* 2. Three Identity Cards */}
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  {/* Class Info */}
                  <Card className="border-slate-200">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                        Class Details
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-2 text-sm">
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 font-mono text-base font-bold text-slate-900">
                          Schedule #{schedule.id}
                        </span>
                        <CopyButton
                          text={schedule.id.toString()}
                          label="Schedule ID"
                        />
                      </div>
                      <div className="text-slate-700">
                        Date:{" "}
                        <strong>{formatDateStandard(schedule.date)}</strong>
                      </div>
                      <div className="text-slate-700">
                        Slot:{" "}
                        <strong className="font-medium text-slate-900">
                          {formatSlotIST(
                            schedule.start_time,
                            schedule.end_time,
                          )}
                        </strong>
                      </div>
                      <div className="flex items-center gap-2 pt-1">
                        <span className="text-xs text-slate-600">Status:</span>
                        <StatusBadge status={schedule.status} />
                      </div>
                      <div className="space-y-1 border-t border-slate-100 pt-2 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="text-slate-600">Instructor:</span>
                          <span className="font-medium text-slate-900">
                            {schedule.Instructor?.name || "Unassigned"}
                          </span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span className="text-slate-600">Learner:</span>
                          <span className="font-medium text-slate-900">
                            {schedule.Learner?.name ||
                              (schedule.learner_id
                                ? "Learner Assigned"
                                : "No Learner (Held Slot)")}
                          </span>
                        </div>
                      </div>
                    </CardContent>
                  </Card>

                  {/* Creation Actor Attribution */}
                  <Card className="border-slate-200">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                        Creation Actor Attribution
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-2 text-sm">
                      <div>
                        <div className="text-xs text-slate-600">
                          Booked By (Actor ID):
                        </div>
                        <div className="mt-0.5 flex items-center justify-between font-mono text-xs font-medium text-slate-900">
                          <span>
                            {schedule.created_by_actor_id ||
                              "Legacy (pre-audit)"}
                          </span>
                          {schedule.created_by_actor_id && (
                            <CopyButton
                              text={schedule.created_by_actor_id}
                              label="Actor ID"
                            />
                          )}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-slate-600">
                          Booking Channel / Source:
                        </div>
                        <div className="mt-0.5">
                          <SourceBadge source={schedule.created_by_source} />
                        </div>
                      </div>
                      <div className="border-t border-slate-100 pt-1">
                        <div className="text-xs text-slate-600">
                          Created At:
                        </div>
                        <div
                          className="mt-0.5 flex items-center justify-between text-xs font-medium text-slate-900"
                          title={`UTC ISO: ${schedule.created_at}`}
                        >
                          <span>{formatDateTimeIST(schedule.created_at)}</span>
                          <CopyButton
                            text={schedule.created_at}
                            label="Created At"
                          />
                        </div>
                      </div>
                    </CardContent>
                  </Card>

                  {/* Last Modification & Batches (Section C.5) */}
                  <Card className="border-slate-200">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                        Last Modification & Batches
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-2 text-sm">
                      {!schedule.last_updated_by_actor_id &&
                      !schedule.reassignment_batch_id ? (
                        <div className="py-2 text-slate-600">
                          <div className="font-medium text-slate-800">
                            No modifications recorded
                          </div>
                          <p className="mt-1 text-xs text-slate-500">
                            This class remains in its original created state
                            with no subsequent reassignments or edits.
                          </p>
                        </div>
                      ) : (
                        <>
                          <div>
                            <div className="text-xs text-slate-600">
                              Last Updated By:
                            </div>
                            <div className="mt-0.5 font-mono text-xs font-medium text-slate-900">
                              {schedule.last_updated_by_actor_id ||
                                "Legacy (pre-audit)"}
                            </div>
                            {schedule.last_updated_by_source && (
                              <div className="mt-1">
                                <SourceBadge
                                  source={schedule.last_updated_by_source}
                                />
                              </div>
                            )}
                          </div>
                          {schedule.reassignment_batch_id && (
                            <div className="border-t border-slate-100 pt-1">
                              <div className="text-xs text-slate-600">
                                Bulk Reassignment Batch:
                              </div>
                              <div className="mt-0.5 flex items-center justify-between">
                                <Badge
                                  variant="secondary"
                                  className="font-mono text-[10px]"
                                >
                                  {schedule.reassignment_batch_id.slice(0, 13)}
                                  ...
                                </Badge>
                                <CopyButton
                                  text={schedule.reassignment_batch_id}
                                  label="Batch ID"
                                />
                              </div>
                              {batchDetails && (
                                <div className="mt-1 space-y-0.5 text-xs text-slate-600">
                                  <div>
                                    Part of {batchDetails.affected_count} class
                                    move
                                  </div>
                                  {batchDetails.note && (
                                    <div className="text-[11px] italic text-slate-500">
                                      Note: {batchDetails.note}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </CardContent>
                  </Card>
                </div>

                {/* 3. Point-in-Time Calendar Snapshot (Section A.2) */}
                <Card className="border-indigo-100 shadow-sm">
                  <CardHeader className="border-b border-indigo-100 bg-indigo-50/50 pb-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Clock className="h-5 w-5 text-indigo-600" />
                        <div>
                          <CardTitle className="text-base font-semibold text-indigo-950">
                            Point-in-Time Calendar Snapshot
                          </CardTitle>
                          <CardDescription className="text-xs text-indigo-800">
                            Instructor&apos;s calendar state as of immediately
                            before {formatDateTimeIST(schedule.created_at)}
                          </CardDescription>
                        </div>
                      </div>
                      {reconstructedCalendar?.coverage && (
                        <CoverageBadge
                          status={reconstructedCalendar.coverage.status}
                        />
                      )}
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-4 pt-4">
                    {/* Coverage Notes (Section A.3) */}
                    {reconstructedCalendar?.coverage?.notes &&
                      reconstructedCalendar.coverage.notes.length > 0 && (
                        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                          <div className="flex items-center gap-1.5 font-semibold text-amber-950">
                            <Info className="h-4 w-4 text-amber-600" /> Audit
                            Log Activation Notice:
                          </div>
                          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-amber-900">
                            {reconstructedCalendar.coverage.notes.map(
                              (note, idx) => (
                                <li key={idx}>{note}</li>
                              ),
                            )}
                          </ul>
                        </div>
                      )}

                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                      {/* Classes on Calendar */}
                      <div className="rounded-lg border border-slate-200 bg-white p-3">
                        <div className="mb-2 flex items-center justify-between text-xs font-semibold text-slate-800">
                          <span>Classes on Calendar</span>
                          <Badge
                            variant="outline"
                            className="bg-slate-50 font-mono text-[11px]"
                          >
                            {verdictState === "inconclusive"
                              ? "—"
                              : (reconstructedCalendar?.classes?.length ?? "0")}
                          </Badge>
                        </div>
                        {verdictState === "inconclusive" ? (
                          <div className="py-4 text-center text-xs italic text-slate-500">
                            Cannot be determined (booking predates audit
                            logging).
                          </div>
                        ) : reconstructedCalendar?.classes?.length === 0 ? (
                          <div className="py-4 text-center text-xs text-slate-500">
                            No other classes were scheduled at booking time.
                          </div>
                        ) : (
                          <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
                            {reconstructedCalendar?.classes?.map((cls) => (
                              <div
                                key={cls.schedule_id}
                                className={`flex items-center justify-between rounded border p-2 text-xs ${
                                  cls.schedule_id === schedule.id
                                    ? "border-indigo-200 bg-indigo-50"
                                    : "border-slate-200 bg-slate-50"
                                }`}
                              >
                                <span className="font-medium text-slate-900">
                                  Class #{cls.schedule_id}
                                </span>
                                <span className="font-mono text-[11px] text-slate-700">
                                  {formatSlotIST(cls.start_time, cls.end_time)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Unavailable / Grey Blocks */}
                      <div className="rounded-lg border border-slate-200 bg-white p-3">
                        <div className="mb-2 flex items-center justify-between text-xs font-semibold text-slate-800">
                          <span>Unavailable / Grey Blocks</span>
                          <Badge
                            variant="outline"
                            className="bg-slate-50 font-mono text-[11px]"
                          >
                            {verdictState === "inconclusive"
                              ? "—"
                              : (reconstructedCalendar?.blocks?.length ?? "0")}
                          </Badge>
                        </div>
                        {verdictState === "inconclusive" ? (
                          <div className="py-4 text-center text-xs italic text-slate-500">
                            Cannot be determined (booking predates audit
                            logging).
                          </div>
                        ) : reconstructedCalendar?.blocks?.length === 0 ? (
                          <div className="py-4 text-center text-xs text-slate-500">
                            No unavailability blocks existed at booking time.
                          </div>
                        ) : (
                          <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
                            {reconstructedCalendar?.blocks?.map((blk) => (
                              <div
                                key={blk.availability_block_id}
                                className="rounded border border-amber-200 bg-amber-50 p-2 text-xs"
                              >
                                <div className="flex items-center justify-between">
                                  <span className="font-semibold capitalize text-amber-900">
                                    {blk.type.replace("_", " ")}
                                  </span>
                                  <span className="font-mono text-[11px] text-amber-900">
                                    {blk.all_day
                                      ? "All Day"
                                      : formatSlotIST(
                                          blk.start_time,
                                          blk.end_time,
                                        )}
                                  </span>
                                </div>
                                {blk.reason && (
                                  <div className="mt-0.5 text-[11px] text-amber-800">
                                    Reason: {blk.reason}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </CardContent>
                </Card>

                {/* 4. Complete Audit History Table (Section A.4 & C.2) */}
                <Card className="border-slate-200">
                  <CardHeader className="pb-3">
                    <CardTitle className="flex items-center gap-2 text-base font-semibold text-slate-900">
                      <History className="h-4 w-4 text-slate-700" />
                      Class Change History
                    </CardTitle>
                    <CardDescription className="text-xs text-slate-600">
                      Immutable ledger of every insert, update, and reassignment
                      event for this class.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {isAuditLoading ? (
                      <div className="flex items-center justify-center gap-2 py-6 text-center text-xs text-slate-500">
                        <Loader2 className="h-4 w-4 animate-spin" /> Loading
                        history...
                      </div>
                    ) : auditLog.length === 0 ? (
                      <div className="py-4 text-center text-xs italic text-slate-500">
                        {verdictState === "inconclusive"
                          ? "Not available: this class was created before audit logging started."
                          : "No change events recorded for this class."}
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full border-collapse text-left text-xs">
                          <thead>
                            <tr className="border-b border-slate-200 bg-slate-50 font-semibold text-slate-700">
                              <th className="px-3 py-2.5">Timestamp (IST)</th>
                              <th className="px-3 py-2.5">Action</th>
                              <th className="px-3 py-2.5">Actor ID</th>
                              <th className="px-3 py-2.5">Source Channel</th>
                              <th className="px-3 py-2.5">Details / Diff</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {auditLog.map((log) => (
                              <tr
                                key={log.id}
                                className="transition hover:bg-slate-50/70"
                              >
                                <td className="px-3 py-2.5 font-mono text-slate-700">
                                  {formatDateTimeIST(log.changed_at)}
                                </td>
                                <td className="px-3 py-2.5">
                                  <Badge
                                    variant="outline"
                                    className={
                                      log.action === "insert"
                                        ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                                        : log.action === "update"
                                          ? "border-blue-300 bg-blue-50 text-blue-800"
                                          : "border-red-300 bg-red-50 text-red-800"
                                    }
                                  >
                                    {log.action}
                                  </Badge>
                                </td>
                                <td className="px-3 py-2.5 font-mono text-slate-800">
                                  {log.actor_id || "—"}
                                </td>
                                <td className="px-3 py-2.5">
                                  <SourceBadge source={log.source} />
                                </td>
                                <td className="px-3 py-2.5">
                                  <details className="cursor-pointer text-indigo-600">
                                    <summary className="font-medium hover:underline">
                                      View JSON Diff
                                    </summary>
                                    <pre className="mt-1 max-w-md overflow-x-auto rounded bg-slate-900 p-2 font-mono text-[10px] text-slate-100">
                                      {JSON.stringify(
                                        {
                                          old: log.old_data,
                                          new: log.new_data,
                                        },
                                        null,
                                        2,
                                      )}
                                    </pre>
                                  </details>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </CardContent>
                </Card>
              </div>
            )}
          </TabsContent>

          {/* ================================================================= */}
          {/* TAB 2: PER-INSTRUCTOR AUDIT TIMELINE                              */}
          {/* ================================================================= */}
          <TabsContent value="per-instructor" className="space-y-6">
            <Card className="border-slate-200 bg-white shadow-sm">
              <CardHeader className="pb-3">
                <CardTitle className="text-base font-semibold text-slate-900">
                  Instructor Activity & Availability Timeline
                </CardTitle>
                <CardDescription className="text-xs text-slate-600">
                  Filter all classes and availability blocks for an instructor
                  to track calendar coverage, grey blocks, and scheduling
                  conflicts.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <form
                  onSubmit={handleFilterInstructor}
                  className="flex max-w-4xl flex-col gap-3 md:flex-row md:items-start"
                >
                  <div className="w-full md:min-w-[385px] md:max-w-[420px] md:flex-1">
                    <label
                      htmlFor="instructor-uuid-input"
                      className="mb-1 block text-xs font-semibold text-slate-700"
                    >
                      Instructor UUID
                    </label>
                    <Input
                      id="instructor-uuid-input"
                      placeholder="e.g. 1a490058-f31a-4598-b7e5-9f7ac2263242"
                      value={selectedInstructorId}
                      onChange={(e) =>
                        setSelectedInstructorId(e.target.value.trim())
                      }
                      className={`h-11 font-mono text-[15px] focus-visible:ring-2 focus-visible:ring-[#19D18D] ${
                        isInstructorInvalid
                          ? "border-red-400 focus-visible:ring-red-500"
                          : ""
                      }`}
                      aria-invalid={isInstructorInvalid}
                      aria-describedby={
                        isInstructorInvalid
                          ? "instructor-uuid-error"
                          : undefined
                      }
                    />
                    {isInstructorInvalid && (
                      <p
                        id="instructor-uuid-error"
                        className="mt-1 text-[11px] font-medium text-red-600"
                      >
                        Enter a valid UUID (8-4-4-4-12 hex characters).
                      </p>
                    )}
                  </div>
                  <div className="w-full shrink-0 md:w-40">
                    <label
                      htmlFor="instructor-target-date-input"
                      className="mb-1 block text-xs font-semibold text-slate-700"
                    >
                      Target Date
                    </label>
                    <Input
                      id="instructor-target-date-input"
                      type="date"
                      value={selectedDate}
                      onChange={(e) => setSelectedDate(e.target.value)}
                      className="h-11 text-sm focus-visible:ring-2 focus-visible:ring-[#19D18D]"
                    />
                  </div>
                  <div className="w-full shrink-0 md:w-auto md:pt-5">
                    <Button
                      type="submit"
                      disabled={
                        isInstructorLoading ||
                        instructorRequestState === "loading" ||
                        !isInstructorUUIDValid ||
                        !selectedDate
                      }
                      className="h-11 w-full gap-2 bg-[#19D18D] px-6 pb-1.5 pt-2.5 font-bold text-white shadow-sm hover:bg-[#15b87b] focus-visible:ring-2 focus-visible:ring-[#19D18D] md:w-auto"
                    >
                      {instructorRequestState === "loading" ? (
                        <>
                          <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                          Inspecting...
                        </>
                      ) : (
                        <>
                          <Filter className="h-4 w-4" />
                          Inspect Timeline
                        </>
                      )}
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>

            {/* Instructor Loading State: Skeleton */}
            {instructorRequestState === "loading" && (
              <InstructorTimelineSkeleton />
            )}

            {/* Instructor Error & Empty States (Section B.4) */}
            {instructorRequestState === "empty" &&
              instructorErrorCause === "not_found" && (
                <Alert variant="destructive" role="alert" aria-live="polite">
                  <AlertCircle className="h-4 w-4" />
                  <AlertTitle>Instructor Not Found</AlertTitle>
                  <AlertDescription>
                    No instructor found with UUID{" "}
                    <code>{activeInstructorId}</code>. Check the UUID and try
                    again.
                  </AlertDescription>
                </Alert>
              )}

            {instructorRequestState === "error" &&
              instructorErrorCause === "timeout" && (
                <Alert
                  className="border-amber-300 bg-amber-50 text-amber-900"
                  role="alert"
                  aria-live="polite"
                >
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                  <AlertTitle>Request Timed Out</AlertTitle>
                  <AlertDescription className="mt-1 flex items-center justify-between gap-2">
                    <span>
                      Retrieving instructor timeline timed out after 15 seconds.
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => refetchInstructor()}
                      className="border-amber-400 bg-white text-amber-900 hover:bg-amber-100"
                    >
                      <RefreshCw className="mr-1 h-3 w-3" /> Retry
                    </Button>
                  </AlertDescription>
                </Alert>
              )}

            {instructorRequestState === "error" &&
              instructorErrorCause === "server_error" && (
                <Alert variant="destructive" role="alert" aria-live="polite">
                  <XCircle className="h-4 w-4" />
                  <AlertTitle>Server Error</AlertTitle>
                  <AlertDescription className="mt-1 flex items-center justify-between gap-2">
                    <span>
                      Could not retrieve data for instructor{" "}
                      {activeInstructorId}.
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => refetchInstructor()}
                      className="border-red-400 bg-white text-red-900 hover:bg-red-100"
                    >
                      <RefreshCw className="mr-1 h-3 w-3" /> Retry
                    </Button>
                  </AlertDescription>
                </Alert>
              )}

            {/* Instructor Success State */}
            {instructorRequestState === "success" && instructorData && (
              <div className="space-y-6">
                {/* Profile Header */}
                <Card className="border-indigo-100 bg-indigo-50/40">
                  <CardContent className="flex flex-wrap items-center justify-between gap-4 pt-4">
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wider text-indigo-700">
                        Instructor Profile
                      </div>
                      <div className="mt-0.5 text-lg font-bold text-slate-900">
                        {instructorData.name || "Unnamed Instructor"}{" "}
                        <span className="text-xs font-normal text-slate-600">
                          ({instructorData.phone || "No phone listed"})
                        </span>
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 font-mono text-xs text-slate-600">
                        <span>{activeInstructorId}</span>
                        <CopyButton
                          text={activeInstructorId}
                          label="Instructor UUID"
                        />
                      </div>
                    </div>
                    {isReplayLoading ? (
                      <Badge variant="outline" className="gap-1.5 text-xs">
                        <Loader2 className="h-3 w-3 animate-spin" /> Loading
                        audit coverage...
                      </Badge>
                    ) : (
                      instructorCalendarReplay?.coverage && (
                        <CoverageBadge
                          status={instructorCalendarReplay.coverage.status}
                        />
                      )
                    )}
                  </CardContent>
                </Card>

                {/* Section E.8: Visual Horizontal Day Timeline Bar */}
                <VisualDayTimeline
                  classes={instructorClassesOnDate}
                  blocks={instructorCalendarReplay?.blocks || []}
                  onSelectSchedule={handleSelectScheduleId}
                  activeDate={activeDate}
                />

                {/* Filter Bar: Actor / Source / Action (Phase 4 Spec 2.1) */}
                <Card className="border-slate-200 bg-white">
                  <CardContent className="flex flex-wrap items-center gap-3 py-3">
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                      <Filter className="h-3.5 w-3.5 text-slate-500" /> Filter:
                    </span>
                    <select
                      aria-label="Filter by source"
                      value={instructorSourceFilter}
                      onChange={(e) =>
                        setInstructorSourceFilter(e.target.value)
                      }
                      className="h-9 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#19D18D]"
                    >
                      <option value="all">All Sources</option>
                      <option value="sales">Sales Dashboard</option>
                      <option value="ops">Ops Console</option>
                      <option value="reallocation">Leave / Reallocation</option>
                      <option value="instructor">Instructor App</option>
                      <option value="learner">Learner App</option>
                      <option value="system">System Automation</option>
                      <option value="legacy">Legacy / Pre-Audit</option>
                    </select>
                    <select
                      aria-label="Filter by action"
                      value={instructorActionFilter}
                      onChange={(e) =>
                        setInstructorActionFilter(e.target.value)
                      }
                      className="h-9 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#19D18D]"
                    >
                      <option value="all">All Actions</option>
                      <option value="created">Created / Active</option>
                      <option value="reassigned">Reassigned</option>
                      <option value="removed">Removed / Cancelled</option>
                    </select>
                    <Input
                      key="tab2-actor-uuid-filter"
                      id="tab2-actor-uuid-filter"
                      name="tab2-actor-uuid-filter"
                      type="search"
                      autoComplete="off"
                      data-lpignore="true"
                      placeholder="Filter by Actor UUID..."
                      value={instructorActorFilter}
                      onChange={(e) => setInstructorActorFilter(e.target.value)}
                      className="h-9 w-80 font-mono text-xs focus-visible:ring-2 focus-visible:ring-[#19D18D]"
                    />
                    {(instructorSourceFilter !== "all" ||
                      instructorActionFilter !== "all" ||
                      instructorActorFilter.trim() !== "") && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setInstructorSourceFilter("all");
                          setInstructorActionFilter("all");
                          setInstructorActorFilter("");
                        }}
                        className="h-9 px-3 text-xs text-slate-700"
                      >
                        Reset Filters
                      </Button>
                    )}
                  </CardContent>
                </Card>

                {/* Two-Column Grid: Classes & Grey Blocks */}
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {/* Scheduled Classes */}
                  <Card className="border-slate-200">
                    <CardHeader className="pb-2">
                      <CardTitle className="flex items-center justify-between text-sm font-semibold text-slate-900">
                        <span>
                          Scheduled Classes on {formatDateStandard(activeDate)}
                        </span>
                        <Badge variant="outline" className="font-mono">
                          {filteredInstructorClasses.length !==
                          instructorClassesOnDate.length
                            ? `${filteredInstructorClasses.length} / ${instructorClassesOnDate.length}`
                            : filteredInstructorClasses.length}
                        </Badge>
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      {/* Section B.7: Empty success state */}
                      {isClassesLoading ? (
                        <div className="flex items-center justify-center gap-2 py-6 text-xs text-slate-500">
                          <Loader2 className="h-4 w-4 animate-spin" /> Loading
                          classes...
                        </div>
                      ) : filteredInstructorClasses.length === 0 ? (
                        <div className="py-6 text-center text-xs italic text-slate-500">
                          {instructorClassesOnDate.length === 0
                            ? `No classes scheduled on ${formatDateStandard(activeDate)}.`
                            : "No classes match the active filters."}
                        </div>
                      ) : (
                        <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                          {filteredInstructorClasses.map((c) => (
                            <div
                              key={c.id}
                              className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-white p-2.5 text-xs transition hover:border-indigo-300"
                            >
                              <div className="min-w-0">
                                <div className="truncate font-semibold text-slate-900">
                                  Class #{c.id}{" "}
                                  <span className="font-normal text-slate-600">
                                    •{" "}
                                    {c.Learner?.name ||
                                      (c.learner_id
                                        ? "Learner Assigned"
                                        : "Held Slot")}
                                  </span>
                                </div>
                                <div className="mt-0.5 font-mono text-[11px] text-slate-600">
                                  {formatSlotIST(c.start_time, c.end_time)}
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                  <SourceBadge
                                    source={
                                      c.last_updated_by_source ||
                                      c.created_by_source
                                    }
                                  />
                                  {(c.last_updated_by_actor_id ||
                                    c.created_by_actor_id) && (
                                    <span className="font-mono text-[10px] text-slate-500">
                                      Actor:{" "}
                                      {(
                                        c.last_updated_by_actor_id ||
                                        c.created_by_actor_id
                                      )?.slice(0, 8)}
                                      ...
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-2">
                                <StatusBadge status={c.status} />
                                <Button
                                  size="sm"
                                  onClick={() => handleSelectScheduleId(c.id)}
                                  className="shadow-xs h-6 rounded-md bg-[#19D18D] px-2.5 pb-0.5 pt-1 text-[11px] font-bold leading-none text-white hover:bg-[#15b87b]"
                                >
                                  Investigate
                                </Button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  {/* Grey Blocks on that Date */}
                  <Card className="border-slate-200">
                    <CardHeader className="pb-2">
                      <CardTitle className="flex items-center justify-between text-sm font-semibold text-slate-900">
                        <span>Grey / Unavailability Blocks</span>
                        <Badge variant="outline" className="font-mono">
                          {filteredInstructorBlocks.length}
                        </Badge>
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      {filteredInstructorBlocks.length === 0 ? (
                        <div className="py-6 text-center text-xs italic text-slate-500">
                          {!instructorCalendarReplay?.blocks ||
                          instructorCalendarReplay.blocks.length === 0
                            ? `No grey blocks registered on ${formatDateStandard(activeDate)}.`
                            : "No grey blocks match the active filters."}
                        </div>
                      ) : (
                        <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                          {filteredInstructorBlocks.map((b) => (
                            <div
                              key={b.availability_block_id}
                              className="rounded border border-amber-200 bg-amber-50 p-2.5 text-xs"
                            >
                              <div className="flex items-center justify-between font-semibold text-amber-950">
                                <span className="capitalize">
                                  {b.type.replace("_", " ")}
                                </span>
                                <span className="font-mono text-[11px]">
                                  {b.all_day
                                    ? "All Day"
                                    : formatSlotIST(b.start_time, b.end_time)}
                                </span>
                              </div>
                              {b.reason && (
                                <div className="mt-1 text-[11px] text-amber-900">
                                  Reason: {b.reason}
                                </div>
                              )}
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                {b.source && <SourceBadge source={b.source} />}
                                {b.actor_id && (
                                  <span className="font-mono text-[10px] text-amber-800">
                                    Actor: {b.actor_id.slice(0, 8)}...
                                  </span>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                </div>
              </div>
            )}
          </TabsContent>
        </Tabs>
      </main>
    </div>
  );
}
