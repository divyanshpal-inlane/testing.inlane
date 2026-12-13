import type { ReactNode } from "react";

// The Reschedule Request's two-column composition. Data, discovery and commits
// are deliberately owned by its caller, not by this presentation component.
export default function ScheduleInstructorWorkspace({
  instructorPicker,
  instructorSchedule,
  instructorDetails,
  learnerSchedule,
  responsive = false,
}: {
  instructorPicker: ReactNode;
  instructorSchedule: ReactNode;
  instructorDetails: ReactNode;
  learnerSchedule: ReactNode;
  responsive?: boolean;
}) {
  return (
    <div
      className={
        responsive
          ? "grid w-full min-w-0 grid-cols-1 gap-4 md:grid-cols-2"
          : "flex w-full space-x-4"
      }
      data-testid="schedule-instructor-workspace"
    >
      <div className={responsive ? "min-w-0" : "w-1/2"}>
        {instructorPicker}
        {instructorSchedule}
      </div>
      <div className={responsive ? "min-w-0" : "w-1/2"}>
        {instructorDetails}
        {learnerSchedule}
      </div>
    </div>
  );
}
