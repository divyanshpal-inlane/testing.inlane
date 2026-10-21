export const ids = {
  source: "10000000-0000-4000-8000-000000000001",
  candidate: "10000000-0000-4000-8000-000000000002",
  learner: "20000000-0000-4000-8000-000000000001",
  actor: "30000000-0000-4000-8000-000000000001",
  course: "40000000-0000-4000-8000-000000000001",
};
export const instructor = (id = ids.candidate, overrides = {}) => ({
  id_instructor: id,
  name: "Replacement",
  status: "active",
  enabled: true,
  latitude: 12,
  longitude: 77,
  is_company_instructor: false,
  car_make: "manual",
  car_mode: "i10",
  unavailability: [],
  ...overrides,
});
export const learner = {
  id: ids.learner,
  name: "Affected Learner",
  enabled: true,
  pick_up_location: "Test pickup",
  area: "Test area",
  address_lat: 12,
  address_lng: 77,
  unavailability: [],
  prefers_two_hour_classes: false,
  remaining_classes: 6,
};
export const ring = [
  { lat: 11.9, lng: 76.9 },
  { lat: 12.1, lng: 76.9 },
  { lat: 12.1, lng: 77.1 },
  { lat: 11.9, lng: 77.1 },
  { lat: 11.9, lng: 76.9 },
];
export const schedule = {
  id: 101,
  learner_id: ids.learner,
  instructor_id: ids.source,
  course_id: ids.course,
  lesson_id: null,
  date: "2030-01-02",
  start_time: "10:00:00",
  end_time: "11:00:00",
  status: "booked",
  isTentative: false,
  started_at: null,
};
export const config = {
  enabled: true,
  gateway: "razorpay",
  hold_minutes: 15,
  max_slots_per_booking: 10,
  booking_days_ahead: 2,
  slot_start: "06:00",
  slot_end: "20:00",
  slot_grid_minutes: 30,
  slot_duration_minutes: 60,
  instructor_gap_minutes: 30,
  female_instructor_mode: "off",
  installment_modes: ["full"],
};
export const now = new Date("2030-01-01T00:00:00Z");
export function context() {
  return structuredClone({
    schedule,
    learner,
    instructors: [
      instructor(ids.source, {
        name: "Unavailable",
        status: "inactive",
        enabled: false,
      }),
      instructor(),
    ],
    zones: [
      { instructor_id: ids.candidate, coordinates: ring, is_rough: false },
    ],
    schedules: [schedule],
    leaves: [],
    preferences: Array.from({ length: 7 }, (_, day_of_week) =>
      ["6-9", "9-12", "12-15", "15-18", "18-21"].map((time_slot) => ({
        day_of_week,
        time_slot,
      })),
    ).flat(),
    enrollment: {
      status: "active",
      vehicle_type: "four_wheeler",
      payment_status: "full_paid",
    },
    coverage_config: { reschedule_search_window_days: 7 },
    config,
    today: "2030-01-01",
  });
}
