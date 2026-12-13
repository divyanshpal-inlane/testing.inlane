import type { UseQueryResult } from "@tanstack/react-query";
import { ChevronDown, ChevronUp } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";

import { slotLabel } from "@/components/instructor-zones/ReplacementSlots";
import type { ReallocationInstructorDetails } from "@/components/instructor-zones/useReallocationInstructorDetails";
import MapWithRoute from "@/components/mapWithRoute";
import InstructorMatchBadges from "@/components/scheduling/InstructorMatchBadges";
import {
  ScheduleDayColumn,
  ScheduleWeekNavigation,
  WeeklyScheduleTable,
} from "@/components/scheduling/ScheduleDetailPresentation";
import ScheduleInstructorWorkspace from "@/components/scheduling/ScheduleInstructorWorkspace";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { blocksInstructorSlot } from "@/constants/scheduleStatus";
import { addDaysISO } from "@/lib/sales-dashboard/validation";
import {
  calculateWorkingHours,
  formatWorkingHours,
} from "@/lib/scheduling/working-hours";
import {
  canBeAssigned,
  distanceLabel,
  instructorLabel,
} from "@/lib/trainer-reallocation/instructor-label";
import {
  coversMinute,
  learnerCellStatus,
  type LearnerClass,
  learnerUnavailableAt,
  otherLearnerClasses,
  summarizePreferenceWindows,
} from "@/lib/trainer-reallocation/learner-schedule";
import {
  type ReallocationAppointment,
  replacementSlotKey,
  timetableMinute,
  validTimetableInterval,
} from "@/lib/trainer-reallocation/timetable";
import type {
  CoverageLearner,
  CoverageSchedule,
  ReplacementCandidate,
  ReplacementResponse,
  ReplacementSlot,
} from "@/lib/trainer-reallocation/types";
import { SlotConfig } from "@/types/schedule";

const clock = (minute: number) =>
  `${Math.floor(minute / 60) % 12 || 12}:${String(Math.floor(minute % 60)).padStart(2, "0")} ${minute < 720 ? "AM" : "PM"}`;
// A start is "past" once it has begun in IST (same clock the matcher uses).
const isPast = (date: string, minute: number) =>
  Date.parse(
    `${date}T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+05:30`,
  ) <= Date.now();
const localDay = (date: string) => new Date(`${date}T12:00:00`);
const inInterval = (
  date: string,
  minute: number,
  slot: { date: string; start_time: string | null; end_time: string | null },
) =>
  slot.date === date &&
  !!slot.start_time &&
  !!slot.end_time &&
  timetableMinute(slot.start_time) <= minute &&
  timetableMinute(slot.end_time) > minute;

export interface ReallocationRequestDetailProps {
  result: ReplacementResponse;
  candidate: ReplacementCandidate | undefined;
  selectedSlot: ReplacementSlot | null;
  onInstructorSelect: (id: string) => void;
  onSlotSelect: (slot: ReplacementSlot) => void;
  weekStart: string;
  onWeekChange: (date: string) => void;
  calendar: UseQueryResult<ReallocationAppointment[], Error>;
  profile: UseQueryResult<ReallocationInstructorDetails, Error>;
  eligibleSlots: readonly ReplacementSlot[];
  disabled: boolean;
  schedule: CoverageSchedule;
  learner: CoverageLearner;
  instructorRoster: readonly { id: string; name: string; status: string }[];
  onRefreshEligibility: () => void;
  refreshing: boolean;
  actions?: ReactNode;
  /** Every affected class of this learner, drawn yellow like a reschedule request. */
  affectedSchedules?: readonly CoverageSchedule[];
  /** The learner's own classes for the visible week (blue "Scheduled Lessons"). */
  learnerClasses?: UseQueryResult<LearnerClass[], Error>;
  affectedIds?: ReadonlySet<number>;
  /** False for exact-time Manual Override, which never depends on the learner's other weeks. */
  learnerScheduleRequired?: boolean;
}

// The Reschedule Request composition, with supplied canonical results instead
// of its legacy instructor/radius discovery or request-fulfilment mechanism.
export default function ReallocationRequestDetail({
  result,
  candidate,
  selectedSlot,
  onInstructorSelect,
  onSlotSelect,
  weekStart,
  onWeekChange,
  calendar,
  profile,
  eligibleSlots,
  disabled,
  schedule,
  learner,
  instructorRoster,
  onRefreshEligibility,
  refreshing,
  actions,
  affectedSchedules,
  learnerClasses,
  affectedIds,
  learnerScheduleRequired = true,
}: ReallocationRequestDetailProps) {
  const [showDetails, setShowDetails] = useState(false);
  const [inspected, setInspected] = useState<ReallocationAppointment | null>(
    null,
  );
  useEffect(() => setInspected(null), [candidate?.id]);
  const dates = Array.from({ length: 7 }, (_, i) => addDaysISO(weekStart, i));
  // The visible week auto-jumps to the selected instructor's nearest available
  // time, which can be a different week than the affected class's own date —
  // say so, or it reads as the table having silently lost the original class.
  const showsDifferentWeek = candidate && !dates.includes(schedule.date);
  const rows = [
    ...new Set([
      ...Array.from(
        { length: SlotConfig.numSlotsPerDay },
        (_, i) =>
          SlotConfig.startHourOfDay * 60 + i * SlotConfig.numMinutesPerSlot,
      ),
      ...(candidate?.slots.flatMap((slot) => {
        if (!validTimetableInterval(slot)) return [];
        const points: number[] = [];
        for (
          let minute = timetableMinute(slot.start_time);
          minute < timetableMinute(slot.end_time);
          minute += SlotConfig.numMinutesPerSlot
        )
          points.push(minute);
        return points;
      }) ?? []),
    ]),
  ].sort((a, b) => a - b);
  const details = profile.isSuccess ? profile.data : undefined;
  const origin = useMemo(
    () => ({ lat: learner.address_lat, lng: learner.address_lng }),
    [learner.address_lat, learner.address_lng],
  );
  const destination = useMemo(
    () => ({ lat: details?.latitude, lng: details?.longitude }),
    [details?.latitude, details?.longitude],
  );
  const hours = useMemo(() => {
    if (!details) return null;
    try {
      const raw =
        typeof details.unavailability === "string"
          ? JSON.parse(details.unavailability)
          : details.unavailability;
      if (raw !== null && raw !== undefined && !Array.isArray(raw)) return null;
      return formatWorkingHours(calculateWorkingHours(raw));
    } catch {
      return null;
    }
  }, [details]);
  const preferred = (date: string, minute: number) =>
    result.preferences.some((p) => {
      if (
        p.day_of_week !== localDay(date).getDay() ||
        !/^\d{1,2}-\d{1,2}$/.test(p.time_slot)
      )
        return false;
      const [start, end] = p.time_slot.split("-").map(Number);
      return minute >= start * 60 && minute < end * 60;
    });
  const preferenceSummary = useMemo(
    () => summarizePreferenceWindows(result.preferences),
    [result.preferences],
  );
  const learnerOthers = learnerClasses?.data
    ? otherLearnerClasses(
        learnerClasses.data,
        affectedIds ??
          new Set((affectedSchedules ?? [schedule]).map((s) => s.id)),
      )
    : [];
  const learnerUnavailability = learner.unavailability;
  const sameAsAffected = (slot: ReplacementSlot) =>
    (affectedSchedules ?? [schedule]).some(
      (s) =>
        s.date === slot.date &&
        !!s.start_time &&
        !!s.end_time &&
        timetableMinute(s.start_time) === timetableMinute(slot.start_time) &&
        timetableMinute(s.end_time) === timetableMinute(slot.end_time),
    );
  const usable =
    !disabled &&
    (!learnerClasses ||
      !learnerScheduleRequired ||
      (learnerClasses.isSuccess &&
        !learnerClasses.isFetching &&
        !learnerClasses.error)) &&
    calendar.isSuccess &&
    !calendar.isFetching &&
    !calendar.error &&
    profile.isSuccess &&
    !profile.isFetching &&
    !profile.error;

  const instructorPicker = (
    <Card className="mb-4">
      <CardContent>
        <h3 className="mb-4 mt-4 font-medium">Select Instructor</h3>
        <div
          data-testid="reallocation-instructor-picker"
          data-candidate-ids={result.candidates.map((c) => c.id).join(",")}
        >
          <Select
            value={candidate?.id ?? ""}
            onValueChange={onInstructorSelect}
            disabled={disabled || !result.candidates.length}
          >
            <SelectTrigger aria-label="Select replacement instructor">
              <SelectValue placeholder="Select an instructor">
                {candidate ? instructorLabel(candidate) : undefined}
              </SelectValue>
            </SelectTrigger>
            <SelectContent className="max-h-[360px] max-w-[calc(100vw-2rem)]">
              {result.candidates.map((c) => (
                <SelectItem
                  key={c.id}
                  value={c.id}
                  data-testid="replacement-instructor"
                  data-instructor-id={c.id}
                  data-assignable={canBeAssigned(c)}
                  aria-label={`${c.name} · ${distanceLabel(c)}`}
                >
                  <div className="flex w-full flex-wrap items-center gap-2">
                    <span
                      className={`font-semibold ${canBeAssigned(c) ? "" : "text-muted-foreground"}`}
                    >
                      {instructorLabel(c)}
                    </span>
                    <InstructorMatchBadges candidate={c} />
                    <span className="whitespace-nowrap text-xs font-medium text-gray-500">
                      {distanceLabel(c)}
                    </span>
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {candidate && profile.isFetching && (
          <p role="status" className="mt-2 text-xs">
            Checking selected instructor details…
          </p>
        )}
        {candidate && profile.error && !showDetails && (
          <p role="alert" className="mt-2 text-xs">
            Instructor details could not be verified. Open Instructor Details to
            retry.
          </p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            {result.candidates.length} instructor(s) listed ·{" "}
            {result.candidates.filter(canBeAssigned).length} with available time
            ·{" "}
            {result.searchedRadii.length
              ? `${result.searchedRadii.join(" / ")} km searched`
              : "service-area search"}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={refreshing}
            onClick={onRefreshEligibility}
          >
            Refresh replacement options
          </Button>
        </div>
        {!result.candidates.length && (
          <p role="status" className="mt-2 text-sm">
            {result.marketSearchComplete === false
              ? "Replacement eligibility could not be fully checked. Operations review required."
              : "No eligible replacement instructor found."}
          </p>
        )}
        {result.candidates.length > 0 &&
          result.marketSearchComplete !== false &&
          !result.candidates.some(canBeAssigned) && (
            <p role="status" className="mt-2 text-sm">
              None of the listed instructors can take this class right now.
            </p>
          )}
        {candidate && !canBeAssigned(candidate) && (
          <div
            role="status"
            data-testid="instructor-unassignable"
            className="mt-2 text-sm"
          >
            <p className="font-medium">
              {candidate.name} cannot be assigned to this class right now.
            </p>
            <ul className="list-disc pl-5 text-xs">
              {(candidate.unassignableReasons?.length
                ? candidate.unassignableReasons
                : ["No valid time is available for the full class."]
              ).map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </div>
        )}
        {result.marketSearchComplete === false &&
          result.candidates.length > 0 && (
            <p role="alert">
              Eligibility checking is incomplete. No slot can be assigned until
              verified.
            </p>
          )}
      </CardContent>
    </Card>
  );

  const instructorDetails = (
    <Card className="mb-4">
      <CardContent>
        <div className="mb-[18px] mt-10">
          <Button
            type="button"
            variant="outline"
            className="flex w-full justify-between"
            aria-expanded={showDetails}
            onClick={() => setShowDetails((open) => !open)}
          >
            Instructor Details
            {showDetails ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </Button>
          {showDetails && !candidate && (
            <p className="mt-2 text-sm text-muted-foreground">
              Select an instructor to view their details.
            </p>
          )}
          {showDetails && candidate && (
            <>
              {profile.isFetching && (
                <p role="status" className="mt-2 text-sm">
                  Loading instructor details…
                </p>
              )}
              {profile.error && (
                <p role="alert" className="mt-2 text-sm">
                  {profile.error.message}{" "}
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void profile.refetch()}
                  >
                    Retry instructor details
                  </Button>
                </p>
              )}
              <div
                className="mt-2 grid grid-cols-2 gap-1 rounded bg-gray-50 p-2 text-sm"
                data-testid="replacement-instructor-details"
              >
                <p data-testid="replacement-instructor-location">
                  <strong>Address:</strong>{" "}
                  {details?.address?.trim() ||
                    candidate.address?.trim() ||
                    "Address not recorded"}
                </p>
                <p>
                  <strong>Radius:</strong>{" "}
                  {details?.radius === null || details?.radius === undefined
                    ? "Not recorded"
                    : `${details.radius} km`}
                </p>
                <p className="col-span-2">
                  <strong>Areas:</strong>{" "}
                  {details?.areas.join(", ") || "Not recorded"}
                </p>
                <p className="col-span-2">
                  <strong>Status:</strong>{" "}
                  {details?.status ??
                    instructorRoster.find((i) => i.id === candidate.id)
                      ?.status ??
                    "Not recorded"}
                  {details?.car_make ? ` · Vehicle: ${details.car_make}` : ""}
                  {details?.car_mode ? ` · ${details.car_mode}` : ""}
                </p>
                <p className="col-span-2">
                  <strong>Distance from learner:</strong>{" "}
                  {candidate.distanceKm === null
                    ? "Not recorded"
                    : `${candidate.distanceKm.toFixed(1)} km`}{" "}
                  <Badge variant="outline">Matcher distance</Badge>
                </p>
                <p className="col-span-2 text-xs">{candidate.compatibility}</p>
                <div className="col-span-2 mt-3">
                  <p className="mb-2 font-bold">Regular Working Hours:</p>
                  {hours ? (
                    <div className="max-h-40 overflow-y-auto rounded border border-gray-200 p-2">
                      <table className="w-full text-sm">
                        <tbody>
                          {hours.map((row, index) => (
                            <tr
                              key={row.day}
                              className={index % 2 === 0 ? "bg-gray-50" : ""}
                            >
                              <td
                                className="py-1 pr-2 font-medium"
                                style={{ width: "100px" }}
                              >
                                {row.day}
                              </td>
                              <td className="py-1">{row.hours}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      Working hours are not available.
                    </p>
                  )}
                  <p className="mt-2 text-xs text-gray-500">
                    Working hours may vary on specific dates. Profile
                    areas/radius are informational; the reallocation matcher
                    determines serviceability and valid class times.
                  </p>
                </div>
              </div>
              {details && (
                <MapWithRoute
                  origin={origin}
                  destination={destination}
                  apiKey={import.meta.env.VITE_GOOGLE_MAPS_API_KEY}
                  instructorName={candidate.name}
                />
              )}
            </>
          )}
        </div>
      </CardContent>
    </Card>
  );

  const instructorSchedule = (
    <Card>
      <CardContent>
        <h3 className="mb-3 text-xl font-bold text-black">
          Instructor&apos;s Schedule
        </h3>
        <section
          aria-label={
            candidate
              ? `Availability matrix for ${candidate.name}`
              : "Instructor availability matrix"
          }
          data-testid="reallocation-availability-matrix"
        >
          <ScheduleWeekNavigation
            start={localDay(weekStart)}
            onPrevious={() => onWeekChange(addDaysISO(weekStart, -7))}
            onNext={() => onWeekChange(addDaysISO(weekStart, 7))}
          />
          {candidate ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={calendar.isFetching}
                onClick={() => void calendar.refetch()}
              >
                Refresh timetable
              </Button>
              {calendar.isFetching && (
                <p role="status">Loading instructor timetable…</p>
              )}
              {calendar.error && (
                <p role="alert">
                  {calendar.error.message}{" "}
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void calendar.refetch()}
                  >
                    Retry instructor timetable
                  </Button>
                </p>
              )}
            </>
          ) : (
            <p className="mb-2 text-sm text-muted-foreground">
              Select an instructor to view their weekly timetable.
            </p>
          )}
          <p className="my-2 text-xs text-muted-foreground">
            All times IST · Green: occupied · White: matcher-approved interval ·
            Grey: not an eligible class start. Select the learner&apos;s time on
            the right.
          </p>
          <WeeklyScheduleTable days={dates.map(localDay)}>
            {rows.map((minute) => (
              <tr key={minute} className="h-10">
                <td className="sticky left-0 z-10 border border-gray-200 bg-white px-2 py-0 text-center text-base text-gray-700">
                  {clock(minute)}
                </td>
                {dates.map((date) => {
                  const busy = calendar.data?.find(
                    (row) =>
                      row.date === date &&
                      blocksInstructorSlot(row.status) &&
                      inInterval(date, minute, row),
                  );
                  const allowed = eligibleSlots.some((slot) =>
                    inInterval(date, minute, slot),
                  );
                  const label =
                    !!busy &&
                    rows.find((point) => inInterval(date, point, busy)) ===
                      minute;
                  return (
                    <td
                      key={date}
                      className={`h-12 border border-gray-200 px-2 py-0 text-center align-middle ${busy ? (busy.isTentative ? "bg-orange-200" : "bg-green-500 text-white") : candidate && !allowed ? "bg-gray-300 text-gray-600" : "bg-white"}`}
                    >
                      {busy ? (
                        <button
                          type="button"
                          className="min-h-10 w-full text-xs"
                          aria-label={`View scheduled class ${busy.date} ${busy.start_time}`}
                          onClick={() => setInspected(busy)}
                        >
                          {label && (
                            <>
                              <strong>
                                {busy.learner?.name ??
                                  (busy.isTentative
                                    ? "Tentative"
                                    : "Scheduled class")}
                              </strong>
                              {busy.learner?.area && (
                                <span className="block">
                                  {busy.learner.area}
                                </span>
                              )}
                              <span className="block">
                                {busy.start_time.slice(0, 5)}–
                                {busy.end_time.slice(0, 5)}
                              </span>
                            </>
                          )}
                        </button>
                      ) : (
                        <span
                          title={
                            candidate && !allowed
                              ? "Not returned by the reallocation matcher for this class"
                              : "Verified interval; select its start in learner timings"
                          }
                        />
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </WeeklyScheduleTable>
        </section>
      </CardContent>
    </Card>
  );

  const learnerSchedule = (
    <Card>
      <CardContent>
        <h3 className="mb-4 mt-4 font-medium">
          Learner&apos;s Selected Time Slots
        </h3>
        <section
          data-testid="reallocation-learner-times"
          aria-label="Learner time selection"
        >
          <div
            data-testid="learner-preferences"
            className="mb-3 space-y-1 text-sm"
          >
            {preferenceSummary.length > 0 ? (
              <>
                <p className="font-medium">
                  Learner&apos;s saved time preferences
                </p>
                <ul className="space-y-0.5">
                  {preferenceSummary.map((entry) => (
                    <li key={entry.day} data-testid="learner-preference-day">
                      <strong>{entry.day}:</strong> {entry.windows.join(", ")}
                    </li>
                  ))}
                </ul>
                {result.availabilitySource === "scheduled_class" && (
                  <p className="text-xs text-muted-foreground">
                    This option keeps the class at its saved time:{" "}
                    {slotLabel(schedule)}. Preferences are shown for reference.
                  </p>
                )}
              </>
            ) : result.availabilitySource === "scheduled_class" ? (
              <p>
                No saved learner-selected windows. Only the saved affected-class
                time can be used: {slotLabel(schedule)}.
              </p>
            ) : (
              <p>No saved learner-selected windows.</p>
            )}
            {showsDifferentWeek && (
              <p role="status" data-testid="different-week-notice">
                Showing a different week than the affected class&apos;s own date
                ({slotLabel(schedule)}) — the selected instructor&apos;s nearest
                available time within the learner&apos;s preferred hours. Use
                the arrows below to browse other weeks.
              </p>
            )}
          </div>
          <ScheduleWeekNavigation
            start={localDay(weekStart)}
            onPrevious={() => onWeekChange(addDaysISO(weekStart, -7))}
            onNext={() => onWeekChange(addDaysISO(weekStart, 7))}
          />
          {learnerClasses?.isFetching && (
            <p role="status" className="mt-2 text-sm">
              Loading learner&apos;s scheduled lessons…
            </p>
          )}
          {learnerClasses?.error && (
            <p role="alert" className="mt-2 text-sm">
              {learnerClasses.error.message}{" "}
              <Button
                type="button"
                variant="outline"
                onClick={() => void learnerClasses.refetch()}
              >
                Retry learner schedule
              </Button>
            </p>
          )}
          <ScrollArea className="relative">
            <div className="mt-4 flex space-x-4">
              {dates.map((date) => (
                <ScheduleDayColumn key={date} date={localDay(date)}>
                  {rows.map((minute) => {
                    // A 1-hour class covers two half-hour rows. The row it starts
                    // on is the slot's own cell; every other row it covers selects
                    // the SAME server-returned slot, so no part of an offered class
                    // looks or behaves like a dead cell. Nothing is generated here:
                    // a row no returned slot covers stays disabled.
                    const startSlot = eligibleSlots.find(
                      (s) =>
                        s.date === date &&
                        timetableMinute(s.start_time) === minute,
                    );
                    const slot =
                      startSlot ??
                      eligibleSlots.find((s) => inInterval(date, minute, s));
                    const selected =
                      !!selectedSlot && inInterval(date, minute, selectedSlot);
                    const isPreferred = preferred(date, minute);
                    const isLearnerClass = learnerOthers.some((row) =>
                      coversMinute(row, date, minute),
                    );
                    const isTentative = !!calendar.data?.some(
                      (row) =>
                        row.isTentative && coversMinute(row, date, minute),
                    );
                    const isLearnerBlocked = learnerUnavailableAt(
                      learnerUnavailability,
                      date,
                      minute,
                    );
                    const isAffected = (affectedSchedules ?? [schedule]).some(
                      (s) => inInterval(date, minute, s),
                    );
                    const status = learnerCellStatus({
                      hasInstructorSelected: !!candidate,
                      hasEligibleSlot: !!slot,
                      isSelected: selected,
                      isPast: isPast(date, minute),
                      isLearnerClass,
                      isAffected,
                      isTentative,
                      isLearnerBlocked,
                      isPreferred,
                      isSameAsAffected: !!slot && sameAsAffected(slot),
                    });
                    return (
                      <button
                        key={minute}
                        type="button"
                        data-testid={
                          startSlot
                            ? "replacement-slot-time"
                            : "learner-time-cell"
                        }
                        data-start={startSlot?.start_time}
                        data-end={startSlot?.end_time}
                        data-date={date}
                        data-selected={slot ? selected : undefined}
                        data-preferred={isPreferred}
                        data-status={status}
                        className={`h-10 w-full rounded ${selected ? "bg-primary font-bold text-white" : isPast(date, minute) ? "bg-gray-400" : isLearnerClass ? "bg-blue-200" : isAffected ? "bg-yellow-200" : isTentative ? "bg-orange-200" : isLearnerBlocked ? "bg-gray-300" : candidate ? (!slot ? "bg-gray-300" : isPreferred ? "bg-primary/30" : "bg-white") : isPreferred ? "bg-primary/30" : "bg-gray-300"} ${slot && usable ? "cursor-pointer hover:opacity-80" : "cursor-default"}`}
                        disabled={!slot || !usable}
                        aria-label={
                          slot
                            ? startSlot
                              ? `Select ${slotLabel(slot)} — ${status}`
                              : `${date} ${clock(minute)} — part of ${slotLabel(slot)} — ${status}`
                            : `${date} ${clock(minute)} — ${status}`
                        }
                        aria-pressed={
                          slot
                            ? !!selectedSlot &&
                              replacementSlotKey(slot) ===
                                replacementSlotKey(selectedSlot)
                            : undefined
                        }
                        title={slot ? `${slotLabel(slot)} — ${status}` : status}
                        onClick={() => {
                          if (slot && usable) onSlotSelect(slot);
                        }}
                      >
                        {clock(minute)}
                      </button>
                    );
                  })}
                </ScheduleDayColumn>
              ))}
            </div>
            <ScrollBar orientation="horizontal" />
          </ScrollArea>
          <div
            className="mt-4 flex flex-wrap gap-4 text-sm"
            data-testid="reallocation-legend"
          >
            {[
              ["bg-primary/30", "Preferred"],
              ["bg-primary", "Selected"],
              ["bg-yellow-200", "Affected class"],
              ["bg-blue-200", "Scheduled Lessons"],
              ["bg-gray-300", "Unavailable"],
              ["bg-gray-400", "Past Time"],
              ["bg-orange-200", "Tentative Schedule"],
            ].map(([color, label]) => (
              <div key={label} className="flex items-center gap-2">
                <div className={`h-3 w-3 rounded ${color}`} />
                <span>{label}</span>
              </div>
            ))}
          </div>
          {candidate && selectedSlot && !actions && (
            <p className="mt-3 text-sm">
              Selected: {candidate.name} · {slotLabel(selectedSlot)}
            </p>
          )}
        </section>
        {actions}
      </CardContent>
    </Card>
  );

  return (
    <div
      data-testid="affected-replacement-detail"
      data-layout="reschedule-request"
    >
      <ScheduleInstructorWorkspace
        instructorPicker={instructorPicker}
        instructorSchedule={instructorSchedule}
        instructorDetails={instructorDetails}
        learnerSchedule={learnerSchedule}
        responsive
      />
      <Dialog
        open={!!inspected}
        onOpenChange={(open) => {
          if (!open) setInspected(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Schedule Details</DialogTitle>
          </DialogHeader>
          {inspected && (
            <div className="space-y-2">
              <p className="font-medium">
                {inspected.learner?.name ?? "Scheduled class"}
              </p>
              <p>{inspected.learner?.area}</p>
              <p>{slotLabel(inspected)}</p>
              <p>{inspected.status}</p>
              <p className="text-xs text-muted-foreground">
                View only. This class cannot be changed from reallocation.
              </p>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
