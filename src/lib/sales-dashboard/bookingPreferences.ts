export interface BookingPreferences {
  startDate: string | null;
  flexible: boolean;
  slots: Array<{ day: number; timeSlot: string }>;
}

export function readBookingPreferences(value: unknown): BookingPreferences | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const startDate = typeof input.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.startDate) ? input.startDate : null;
  const flexible = input.flexible === true;
  const slots = Array.isArray(input.slots) ? input.slots.flatMap((slot) => {
    if (!slot || !Number.isInteger(slot.day) || slot.day < 0 || slot.day > 6 || typeof slot.timeSlot !== "string" || !/^\d{1,2}-\d{1,2}$/.test(slot.timeSlot)) return [];
    return [{ day: slot.day as number, timeSlot: slot.timeSlot as string }];
  }) : [];
  return startDate || flexible || slots.length ? { startDate, flexible, slots } : null;
}
