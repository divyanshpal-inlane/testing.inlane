import { ArrowLeft, ChevronDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  isValidDateISO,
  isValidTime,
  timeToMinutes,
} from "@/lib/sales-dashboard/validation";
import type {
  ReplacementCandidate,
  ReplacementSlot,
} from "@/lib/trainer-reallocation/types";

// API dates/times are IST wall-clock values. Do not convert them to the
// browser's timezone; date headings use UTC solely to retain the given date.
const dateLabel = (date: string) =>
  isValidDateISO(date)
    ? new Date(`${date}T00:00:00Z`).toLocaleDateString("en-IN", {
        weekday: "short",
        day: "2-digit",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      })
    : date;
const timeLabel = (time: string | null) => {
  if (!time) return "Time not recorded";
  if (time === "24:00" || time === "24:00:00") return "12:00 AM (+1 day)";
  if (!isValidTime(time.slice(0, 5))) return "Time not recorded";
  const minutes = timeToMinutes(time);
  const hour = Math.floor(minutes / 60);
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
};
const timeRange = (slot: {
  start_time: string | null;
  end_time: string | null;
}) => `${timeLabel(slot.start_time)} – ${timeLabel(slot.end_time)}`;
export const slotLabel = (slot: {
  date: string;
  start_time: string | null;
  end_time: string | null;
}) => `${dateLabel(slot.date)} · ${timeRange(slot)} IST`;

// Presentation only: retain every returned alternative and its exact
// duration. Never merge overlapping ranges into invented free windows.
export const orderSlots = (slots: ReplacementSlot[]) =>
  [...slots].sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      timeToMinutes(a.start_time) - timeToMinutes(b.start_time) ||
      timeToMinutes(a.end_time) - timeToMinutes(b.end_time),
  );

export default function ReplacementSlots({
  candidate,
  onClose,
  onSelectSlot,
  selectedSlot,
  disabled = false,
}: {
  candidate: ReplacementCandidate;
  onClose: () => void;
  onSelectSlot?: (slot: ReplacementSlot) => void;
  selectedSlot?: ReplacementSlot | null;
  disabled?: boolean;
}) {
  const slots = orderSlots(candidate.slots);
  const byDate = new Map<string, typeof slots>();
  for (const slot of slots) {
    const day = byDate.get(slot.date) ?? [];
    day.push(slot);
    byDate.set(slot.date, day);
  }
  return (
    <section
      aria-label={`Available slots for ${candidate.name}`}
      data-testid="replacement-slots"
      className="space-y-2 rounded border p-3"
    >
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={onClose}
        disabled={disabled}
      >
        <ArrowLeft className="mr-1 h-4 w-4" />
        Back to eligible instructors
      </Button>
      <h3 className="text-sm font-semibold">
        Available slots — {candidate.name}
      </h3>
      <p className="text-xs text-muted-foreground">
        {slots.length} available {slots.length === 1 ? "slot" : "slots"} · All
        times IST · {onSelectSlot ? "Select an available slot" : "View only"}
      </p>
      {[...byDate].map(([date, day], index) => (
        <details
          key={date}
          open={index === 0}
          data-testid="replacement-slot-day"
          data-date={date}
          className="group rounded border"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 p-2 text-xs font-medium [&::-webkit-details-marker]:hidden">
            <span>{dateLabel(date)}</span>
            <span className="flex items-center gap-1 text-muted-foreground">
              {day.length} {day.length === 1 ? "slot" : "slots"}
              <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
            </span>
          </summary>
          <div className="grid grid-cols-1 gap-2 border-t p-2 sm:grid-cols-2">
            {day.map((slot, i) => {
              const isSelected =
                selectedSlot?.date === slot.date &&
                selectedSlot?.start_time === slot.start_time &&
                selectedSlot?.end_time === slot.end_time;
              return (
                <span
                  key={`${slot.start_time}-${slot.end_time}-${i}`}
                  data-testid="replacement-slot-time"
                  data-start={slot.start_time}
                  data-end={slot.end_time}
                  data-selected={onSelectSlot ? isSelected : undefined}
                  className={`rounded px-2 py-1.5 text-center text-xs tabular-nums ${
                    isSelected
                      ? "bg-primary/10 ring-2 ring-primary"
                      : "bg-muted"
                  }`}
                >
                  {onSelectSlot ? (
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={`Select ${slotLabel(slot)}`}
                      aria-pressed={isSelected}
                      onClick={() => onSelectSlot(slot)}
                      className={`w-full rounded p-1 ${
                        isSelected
                          ? "font-bold text-primary"
                          : "hover:bg-accent"
                      }`}
                    >
                      {isSelected ? "\u2713 " : ""}
                      {timeRange(slot)}
                    </button>
                  ) : (
                    timeRange(slot)
                  )}
                </span>
              );
            })}
          </div>
        </details>
      ))}
    </section>
  );
}
