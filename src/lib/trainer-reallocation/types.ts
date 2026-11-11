// Shared transport types; deliberately independent of browser/Maps modules.
export interface CoverageInstructor {
  id_instructor: string;
  name: string;
  status: string | null;
  enabled: boolean | null;
  latitude: number | null;
  longitude: number | null;
  is_company_instructor: boolean;
  car_make: string | null;
  car_mode: string | null;
  // Judged by the DATABASE at the AFFECTED class (trainer_available_at_class_time):
  // confirmed ACTIVE for the whole class and no approved leave overlapping any
  // part of it. Absent on older payloads, where only a currently active
  // instructor with no overlapping approved leave qualifies.
  available_at_class_time?: boolean | null;
  // Effective status at the class start (recorded changes, else current status).
  status_at_class?: string | null;
  gender?: string | null;
  languages?: string[] | null;
  max_daily_classes?: number | null;
  imported_calendar_events?:
    | {
        status?: string;
        start?: { date?: string; dateTime?: string };
        end?: { date?: string; dateTime?: string };
      }[]
    | null;
  unavailability: unknown[] | null;
}
export interface CoverageLearner {
  id: string;
  name: string;
  enabled: boolean | null;
  pick_up_location: string | null;
  area: string | null;
  address_lat: number | null;
  address_lng: number | null;
  unavailability: unknown[] | null;
  prefers_two_hour_classes: boolean | null;
  remaining_classes: number;
  coverage_preferences?: { transmission?: string; languages?: string[] };
}
export interface CoverageSchedule {
  id: number;
  learner_id: string;
  instructor_id: string;
  course_id: string | null;
  lesson_id: string | null;
  enrollment_id?: string | null;
  booking_id?: string | null;
  ended_at?: string | null;
  date: string;
  start_time: string | null;
  end_time: string | null;
  status: string | null;
  isTentative: boolean | null;
  started_at: string | null;
  pause_reason?: string | null;
  // Computed against this class's own enrollment/lesson, not learner-wide pay.
  payment_locked?: boolean;
}
export interface CoverageLeave {
  // Context RPCs filter to approved requests; older projections omit status.
  status?: string | null;
  instructor_id: string;
  from_date: string;
  to_date: string;
  all_day: boolean;
  start_time: string | null;
  end_time: string | null;
}
export interface ReallocationHistory {
  id: string;
  learner_id: string;
  learner_name: string;
  previous_instructor_name: string;
  new_instructor_name: string;
  previous_slot: { date: string; start_time: string; end_time: string } | null;
  new_slot: { date: string; start_time: string; end_time: string } | null;
  reason: string;
  status: string;
  performed_by: string;
  created_at: string;
  notification_status: Record<string, string>;
}
export interface CoverageCase {
  id: string;
  schedule_id: number | null;
  learner_id?: string;
  status: string;
  escalation_reason: string | null;
  created_at?: string;
  updated_at?: string;
  no_replacement?: boolean;
}
// Derived by the database from existing Phase 0 logs; not a second tracker.
export interface CoverageDetectionSignal {
  instructor_id: string;
  learner_id: string;
  reschedule_count: number;
  trainer_missed_count: number;
  is_affected: boolean;
}
export interface AffectedContext {
  detection_signals?: CoverageDetectionSignal[];
  instructor: CoverageInstructor;
  learners: CoverageLearner[];
  schedules: CoverageSchedule[];
  leaves: CoverageLeave[];
  history: ReallocationHistory[];
  cases?: CoverageCase[];
}
// Per-class reassignment record (read-only audit projection).
export interface ReassignmentDetails {
  reason_code: string | null;
  reason_label: string | null;
  // instructor | learner | operations | system | unknown
  responsible_party: string;
  // Optional additional context entered by Operations.
  context: string | null;
  actor_id: string | null;
  occurred_at: string | null;
  // The class's slot before this reassignment.
  previous_schedule: {
    date: string;
    start_time: string;
    end_time: string;
  } | null;
  // The reallocation event whose manual notification state is shown/sent.
  notification_event_id?: string | null;
  // Per-recipient WhatsApp state for THIS class: { learner, instructor }, each
  // pending | sending | stalled | sent | failed. "stalled" is a claim still
  // sending after the 10-minute lease (a crashed/hung worker): it can be
  // retried. Nothing is sent when a class is reassigned.
  notifications: Record<string, string> | null;
  // When each open (sending / stalled) claim started, by recipient.
  notification_claimed_at?: Record<string, string> | null;
  notification_errors: Record<string, string> | null;
}
export interface ReassignedClass {
  audit_id: string;
  original_instructor_id: string;
  learner_id: string;
  schedule_id: number;
  new_instructor_id: string;
  new_instructor_name: string;
  reassigned_at: string;
  awaiting_acceptance: boolean;
  schedule: CoverageSchedule;
  // Missing when the audit rows could not be read; never fabricated.
  details?: ReassignmentDetails | null;
}
export interface ReallocationProgress {
  learners: CoverageLearner[];
  reassignments: ReassignedClass[];
}
export interface AffectedLearner {
  detection?: CoverageDetectionSignal;
  learner: CoverageLearner;
  coverageStatus?: "pending" | "reallocated";
  reallocatedClasses?: ReassignedClass[];
  unconfirmedScheduleIds?: number[];
  schedules: CoverageSchedule[];
  risk: "At Risk" | "Reallocation Required" | "Reallocated";
  reallocationStatus: string;
}
export interface AffectedResponse {
  cases?: CoverageCase[];
  instructor: CoverageInstructor;
  learners: AffectedLearner[];
  history: ReallocationHistory[];
}
export interface ReallocationContext {
  detection_signals?: CoverageDetectionSignal[];
  schedule: CoverageSchedule;
  learner: CoverageLearner;
  instructors: CoverageInstructor[];
  zones: {
    instructor_id: string;
    coordinates: { lat: number; lng: number }[];
    is_rough: boolean;
  }[];
  schedules: CoverageSchedule[];
  leaves: CoverageLeave[];
  preferences: { day_of_week: number; time_slot: string }[];
  enrollment: {
    id?: string;
    status: string;
    vehicle_type: string | null;
    payment_status?: string | null;
  } | null;
  active_case?: CoverageCase | null;
  female_preference?: boolean;
  requires_acceptance?: boolean;
  payment_locked?: boolean;
  strict_preferences?: boolean;
  coverage_config?: {
    search_days?: number;
    search_radii_km?: number[];
    // App settings provide the window; missing/invalid policy fails closed.
    reschedule_search_window_days?: number;
    reschedule_window_days?: number; // Compatibility with older settings.
  } | null;
  config: unknown;
  today: string;
  // The existing context RPC also loads all conflicts/approved leave on these
  // persisted appointment dates, even outside its rolling 60-day window.
  evidence_dates?: string[];
}
export interface ReplacementSlot {
  date: string;
  start_time: string;
  end_time: string;
  preferred: boolean;
}
export interface ReplacementCandidate {
  id: string;
  name: string;
  distanceKm: number | null;
  // Registered `Instructor.address`, attached after ranking for display only.
  // Null/absent when none is recorded; never used to filter or rank.
  address?: string | null;
  // Registered `Instructor.areas`, attached with the address for the picker label.
  areas?: string[] | null;
  // Assignable intervals. EMPTY for an instructor a broad search lists but who
  // cannot take the class right now (see `unassignableReasons`).
  slots: ReplacementSlot[];
  compatibility: string;
  dailyCapacity: number | null;
  workload?: number;
  // Broad and manual-override searches: whether the learner pickup is inside
  // this instructor's verified, non-rough service-area polygon.
  inServiceArea?: boolean;
  // Broad and manual-override searches: the smallest configured proximity stage
  // (3, 5 or 8 km) containing the instructor's registered base location. Null:
  // beyond the last stage, or a location is unknown. Display/ordering only.
  radiusKm?: number | null;
  // Broad search: why this instructor has no assignable slot right now. Absent
  // when `slots` is non-empty.
  unassignableReasons?: string[];
}
export interface ReplacementResponse {
  // False means evidence/configuration prevented a complete eligibility check.
  marketSearchComplete?: boolean;
  // Missing preference rows may use only the exact persisted affected class.
  availabilitySource?: "learner_preferences" | "scheduled_class";
  candidates: ReplacementCandidate[];
  searchedRadii: number[];
  reasonCodes?: Record<string, number>;
  stage: number | "service-area";
  reasons: Record<string, number>;
  preferences: ReallocationContext["preferences"];
  vehicleRequirement: string | null;
  strictPreferences: boolean;
  requiresAcceptance: boolean;
  escalation?: { id: string; status: string };
  // Manual override search: the service-area filter was relaxed.
  zoneRelaxed?: boolean;
  // Escalation reschedule search: the dates that were actually searched.
  rescheduleWindow?: { from: string; to: string };
}
