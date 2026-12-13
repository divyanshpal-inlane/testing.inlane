// Extracted unchanged from Reschedule Request. Display-only regular hours;
// never used to discover instructors or authorize a class assignment.
interface WorkingHoursEntry {
  day_of_week?: string;
  all_day?: boolean;
  booked_start_time?: string;
  booked_end_time?: string;
  booked_date?: string;
  start_date?: string;
  end_date?: string;
  range_all_day?: boolean;
  range_start_time?: string;
  range_end_time?: string;
}
interface WorkingHoursDay {
  periods: { start: string; end: string }[];
  hasExceptions?: boolean;
}
// Function to get day name from index
const getDayName = (dayIndex: number): string => {
  const days = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ];
  return days[dayIndex];
};

// Function to get day index from name
const getDayIndex = (dayName: string): number => {
  const days = [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
  ];
  return days.indexOf(dayName.toLowerCase());
};

// Function to format time in 12-hour format
const formatTime = (timeString: string): string => {
  const [hourStr, minuteStr] = timeString.split(":");
  const hour = parseInt(hourStr);
  const minute = parseInt(minuteStr);

  const period = hour >= 12 ? "PM" : "AM";
  const displayHour = hour % 12 === 0 ? 12 : hour % 12;
  return `${displayHour}:${minute.toString().padStart(2, "0")} ${period}`;
};

// Function to parse time string to minutes since midnight
const timeToMinutes = (timeString: string): number => {
  const [hours, minutes] = timeString.split(":").map(Number);
  return hours * 60 + minutes;
};

// Function to convert minutes since midnight to time string
const minutesToTime = (minutes: number): string => {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return `${hours.toString().padStart(2, "0")}:${mins.toString().padStart(2, "0")}`;
};

// Function to calculate working hours for an instructor
// Function to calculate working hours for an instructor
export const calculateWorkingHours = (
  unavailability: WorkingHoursEntry[] | null | undefined,
) => {
  // Default working hours: 6 AM to 9 PM for all days
  const defaultWorkingHours = Array(7)
    .fill(null)
    .map(() => {
      return {
        // Each day has one continuous working period by default
        periods: [{ start: "06:00", end: "21:00" }],
      };
    });

  if (
    !unavailability ||
    !Array.isArray(unavailability) ||
    unavailability.length === 0
  ) {
    return defaultWorkingHours;
  }

  // Deep copy the default working hours
  const workingHours = JSON.parse(
    JSON.stringify(defaultWorkingHours),
  ) as WorkingHoursDay[];

  // Process each unavailability entry
  unavailability.forEach((entry) => {
    // Handle recurring weekly unavailability (all day)
    if (entry.day_of_week && entry.all_day) {
      const dayIndex = getDayIndex(entry.day_of_week);

      if (dayIndex !== -1) {
        // If all day, remove all periods for that day
        workingHours[dayIndex].periods = [];
      }
    }
    // Handle recurring weekly unavailability (specific time)
    else if (entry.day_of_week && !entry.all_day) {
      const dayIndex = getDayIndex(entry.day_of_week);

      if (dayIndex !== -1 && entry.booked_start_time && entry.booked_end_time) {
        // Remove the unavailable time from the working hours
        workingHours[dayIndex].periods = subtractTimeRange(
          workingHours[dayIndex].periods,
          entry.booked_start_time,
          entry.booked_end_time,
        );
      }
    }

    // Handle specific date unavailability
    else if (entry.booked_date) {
      // For full day unavailability
      if (entry.all_day) {
        // We'll mark this in a separate structure for specific dates
        const date = new Date(entry.booked_date);
        const dayIndex = date.getDay();

        // For the UI, we'll just note that there are exceptions to the regular schedule
        workingHours[dayIndex].hasExceptions = true;
      }
      // For specific time range on a specific date
      else if (entry.booked_start_time && entry.booked_end_time) {
        const date = new Date(entry.booked_date);
        const dayIndex = date.getDay();

        // For the UI, we'll just note that there are exceptions to the regular schedule
        workingHours[dayIndex].hasExceptions = true;
      }
    }

    // Handle date range unavailability (all day)
    else if (entry.start_date && entry.end_date && entry.range_all_day) {
      // For the UI, we'll just note that there are exceptions to the regular schedule
      for (let i = 0; i < 7; i++) {
        workingHours[i].hasExceptions = true;
      }
    }

    // Handle date range unavailability (specific time)
    else if (
      entry.start_date &&
      entry.end_date &&
      !entry.range_all_day &&
      entry.range_start_time &&
      entry.range_end_time
    ) {
      // For the UI, we'll just note that there are exceptions to the regular schedule
      for (let i = 0; i < 7; i++) {
        workingHours[i].hasExceptions = true;
      }
    }

    // Handle old format date range unavailability
    else if (entry.start_date && entry.end_date) {
      // For the UI, we'll just note that there are exceptions to the regular schedule
      for (let i = 0; i < 7; i++) {
        workingHours[i].hasExceptions = true;
      }
    }
  });

  return workingHours;
};

// Function to subtract a time range from a list of time periods
const subtractTimeRange = (
  periods: { start: string; end: string }[],
  startTime: string,
  endTime: string,
) => {
  const unavailableStart = timeToMinutes(startTime);
  const unavailableEnd = timeToMinutes(endTime);

  // If invalid time range, return original periods
  if (unavailableStart >= unavailableEnd) {
    return periods;
  }

  const result: { start: string; end: string }[] = [];

  periods.forEach((period) => {
    const periodStart = timeToMinutes(period.start);
    const periodEnd = timeToMinutes(period.end);

    // If period is completely before or after unavailable time, keep it as is
    if (periodEnd <= unavailableStart || periodStart >= unavailableEnd) {
      result.push(period);
      return;
    }

    // If unavailable time completely covers the period, skip it
    if (unavailableStart <= periodStart && unavailableEnd >= periodEnd) {
      return;
    }

    // If unavailable time is in the middle of the period, split into two periods
    if (unavailableStart > periodStart && unavailableEnd < periodEnd) {
      result.push({
        start: period.start,
        end: minutesToTime(unavailableStart),
      });
      result.push({
        start: minutesToTime(unavailableEnd),
        end: period.end,
      });
      return;
    }

    // If unavailable time overlaps with the start of the period
    if (unavailableStart <= periodStart && unavailableEnd < periodEnd) {
      result.push({
        start: minutesToTime(unavailableEnd),
        end: period.end,
      });
      return;
    }

    // If unavailable time overlaps with the end of the period
    if (unavailableStart > periodStart && unavailableEnd >= periodEnd) {
      result.push({
        start: period.start,
        end: minutesToTime(unavailableStart),
      });
      return;
    }
  });

  return result;
};

// Function to format working hours for display
export const formatWorkingHours = (workingHours: WorkingHoursDay[]) => {
  return workingHours.map((dayHours, index) => {
    const dayName = getDayName(index);

    if (dayHours.periods.length === 0) {
      return { day: dayName, hours: "Not available" };
    }

    // Sort periods by start time
    const sortedPeriods = [...dayHours.periods].sort(
      (a, b) => timeToMinutes(a.start) - timeToMinutes(b.start),
    );

    // Format each period
    const timeRanges = sortedPeriods
      .map(
        (period) => `${formatTime(period.start)} - ${formatTime(period.end)}`,
      )
      .join(", ");

    let displayHours = timeRanges;

    // Add note about exceptions if needed
    if (dayHours.hasExceptions) {
      displayHours += "";
    }

    return { day: dayName, hours: displayHours };
  });
};
