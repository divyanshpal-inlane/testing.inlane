// Presentation only. Callers own discovery, availability and all write paths.
import { addDays, format } from "date-fns";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

export function InstructorResultCard({
  selected,
  visual,
  children,
}: {
  selected: boolean;
  visual?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card
      className={`border-2 ${selected ? "border-blue-500 bg-blue-50" : "border-gray-200"}`}
    >
      <CardContent className="p-4">
        {visual ? (
          <div className="grid grid-cols-[2fr_1fr] gap-6">
            <div className="min-h-[300px]">{visual}</div>
            <div className="flex flex-col justify-between">{children}</div>
          </div>
        ) : (
          children
        )}
      </CardContent>
    </Card>
  );
}

export function ScheduleWeekNavigation({
  start,
  onPrevious,
  onNext,
}: {
  start: Date;
  onPrevious: () => void;
  onNext: () => void;
}) {
  return (
    <div className="mb-4 flex items-center justify-between">
      <Button
        variant="outline"
        size="icon"
        aria-label="Previous week"
        onClick={onPrevious}
      >
        <ChevronLeft className="h-4 w-4" />
      </Button>
      <div className="text-lg font-medium">
        {format(start, "MMM d, yyyy")} -{" "}
        {format(addDays(start, 6), "MMM d, yyyy")}
      </div>
      <Button
        variant="outline"
        size="icon"
        aria-label="Next week"
        onClick={onNext}
      >
        <ChevronRight className="h-4 w-4" />
      </Button>
    </div>
  );
}

export function WeeklyScheduleTable({
  days,
  children,
  bounded = false,
}: {
  days: readonly Date[];
  children: ReactNode;
  bounded?: boolean;
}) {
  return (
    <div
      className={
        bounded
          ? "max-h-[32rem] w-full overflow-auto"
          : "w-full overflow-x-auto"
      }
    >
      <table className="table-fixed border-collapse border border-gray-200">
        <thead className={bounded ? "sticky top-0 z-20 bg-white" : undefined}>
          <tr>
            <th className="sticky left-0 z-10 min-w-24 border border-gray-200 bg-white p-2 text-base font-semibold text-gray-700">
              Time
            </th>
            {days.map((day, index) => (
              <th
                key={index}
                className="min-w-24 border border-gray-200 p-2 text-center text-base font-semibold text-gray-700"
              >
                <div>{format(day, "EEE")}</div>
                <div className="text-sm text-gray-500">
                  {format(day, "MMM d")}
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function ScheduleDayColumn({
  date,
  children,
}: {
  date: Date;
  children: ReactNode;
}) {
  return (
    <Card className="w-[120px] flex-shrink-0">
      <CardContent className="p-4">
        <div className="mb-3 text-sm font-medium">
          {format(date, "EEE, MMM d")}
        </div>
        <div className="space-y-2">{children}</div>
      </CardContent>
    </Card>
  );
}
