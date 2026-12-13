import { readBookingPreferences } from "@/lib/sales-dashboard/bookingPreferences";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function SavedBookingPreferences({ preferences, pickupLocation }: { preferences?: unknown; pickupLocation?: string | null }) {
  const saved = readBookingPreferences(preferences);
  if (!saved && !pickupLocation) return null;
  return (
    <div className="space-y-0.5 px-1 py-1 text-xs text-muted-foreground">
      {pickupLocation && <p>Pickup: {pickupLocation}</p>}
      {saved?.startDate && <p>Preferred start: {saved.startDate}</p>}
      {saved?.flexible ? <p>Flexible on lesson times</p> : saved?.slots.length ? (
        <p>Preferred slots: {saved.slots.map(({ day, timeSlot }) => `${DAYS[day]} ${timeSlot}`).join(", ")}</p>
      ) : null}
    </div>
  );
}
