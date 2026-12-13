// Display saved website availability in the existing Ops grid. These are not
// persisted as onboarding answers: pickup/licence onboarding remains required.
export function coursePreferenceSlots(input: unknown) {
  const prefs = input as {
    flexible?: boolean;
    windows?: { days?: string[]; start?: string; end?: string }[];
  } | null;
  if (!prefs) return [];
  const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const slots = ["5-6", "6-9", "9-12", "12-15", "15-18", "18-21", "21-23"];
  const minutes = (value?: string) => {
    if (!value || !/^\d{2}:\d{2}$/.test(value)) return NaN;
    const [h, m] = value.split(":").map(Number);
    return h * 60 + m;
  };
  return days.flatMap((day, day_of_week) =>
    slots
      .filter((slot) => {
        if (prefs.flexible) return true;
        const [start, end] = slot.split("-").map(Number);
        // Highlight only a whole grid bucket within the requested window, rather
        // than advertising times the customer did not choose.
        return prefs.windows?.some(
          (w) =>
            (!w.days?.length || w.days.includes(day)) &&
            minutes(w.start) <= start * 60 &&
            minutes(w.end) >= end * 60,
        );
      })
      .map((time_slot) => ({ day_of_week, time_slot })),
  );
}
