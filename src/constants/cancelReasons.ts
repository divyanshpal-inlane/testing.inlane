// Stable machine codes; the DB catalog owns display names, UUIDs and activity.
export type ReplacementReasonCode =
  | "no_trainer_nearby"
  | "no_available_slot"
  | "no_trainer_accepted"
  | "trainer_capacity_full"
  | "customer_timing_mismatch"
  | "vehicle_mismatch"
  | "language_mismatch"
  | "customer_preference_mismatch"
  | "trainer_unavailable"
  | "location_outside_service_area"
  | "payment_operational_hold";
export function replacementReasonCode(label: string): ReplacementReasonCode {
  if (/capacity full/i.test(label)) return "trainer_capacity_full";
  if (/vehicle|transmission/i.test(label)) return "vehicle_mismatch";
  if (/language/i.test(label)) return "language_mismatch";
  if (/preference|company backup/i.test(label))
    return "customer_preference_mismatch";
  if (/awaiting.*acceptance/i.test(label)) return "no_trainer_accepted";
  if (/trainer unavailable/i.test(label)) return "trainer_unavailable";
  if (/outside.*service area/i.test(label))
    return "location_outside_service_area";
  if (/no available slot/i.test(label)) return "no_available_slot";
  return "payment_operational_hold";
}
