import { ScheduleChangeReason } from "@/components/scheduling/ScheduleChangeReason";
import { Button } from "@/components/ui/button";
import type { ChangeReason } from "@/lib/scheduling/operations";
import type { ReplacementSlot } from "@/lib/trainer-reallocation/types";

/** The server rejects a combined audit note over 500 characters. */
export const CHANGE_NOTE_MAX = 400;

const hoursLabel = (hours: number) =>
  Number.isFinite(hours) ? String(Math.round(hours * 100) / 100) : "0";

// Reschedule Request's footer: reason above, "Selected: x of y hours" on the
// left and the commit button on the right.
export default function ReallocationAssignmentControls({
  slot,
  change,
  onChange,
  onConfirm,
  ready,
  pending,
  selectedHours,
  requiredHours,
  requestStyle = false,
}: {
  slot: ReplacementSlot | null;
  instructorName?: string;
  change: ChangeReason;
  onChange: (change: ChangeReason) => void;
  onConfirm: () => void;
  ready: boolean;
  pending: boolean;
  selectedHours: number;
  requiredHours: number;
  requestStyle?: boolean;
}) {
  return (
    <div data-testid="reschedule-class-actions" className="mt-4 space-y-4">
      {slot && (
        <ScheduleChangeReason
          reassignment
          value={change}
          onChange={onChange}
          noteMaxLength={CHANGE_NOTE_MAX}
        />
      )}
      <div className="flex items-center justify-between gap-3">
        <span
          data-testid="reallocation-selected-hours"
          className="text-md text-gray-500"
        >
          Selected: {hoursLabel(slot ? selectedHours : 0)} of{" "}
          {hoursLabel(requiredHours)} hours
        </span>
        <Button
          type="button"
          className="whitespace-nowrap"
          disabled={!ready}
          onClick={onConfirm}
        >
          {pending
            ? requestStyle
              ? "Reallocating…"
              : "Rescheduling…"
            : requestStyle
              ? "Reallocate Class"
              : "Reschedule Class"}
        </Button>
      </div>
    </div>
  );
}
