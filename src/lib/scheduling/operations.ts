import type { Json } from "../../types/database.types";
import { supabase } from "../supabaseClient";

export type ResponsibleParty =
  | "instructor"
  | "learner"
  | "operations"
  | "system"
  | "unknown";
export interface ChangeReason {
  reasonCode: string;
  responsibleParty: ResponsibleParty;
  note?: string;
}
export interface ScheduleIdentity {
  id: number;
  instructor_id: string | null;
  date: string;
  start_time: string | null;
  end_time: string | null;
  status: string | null;
}
export interface PreviousSchedule extends ScheduleIdentity {
  lesson_id: string | null;
  calendar_uid: string | null;
  calendar_sequence: number | null;
}
export interface CommittedSchedule {
  previous_schedule?: PreviousSchedule;
  id: number;
  lesson_id: string | null;
  calendar_uid: string | null;
  calendar_sequence: number | null;
}
export interface ScheduleChange {
  id: number;
  expected: ScheduleIdentity;
  instructor_id?: string;
  date?: string;
  start_time?: string;
  end_time?: string;
}
export async function applyScheduleChanges(
  changes: ScheduleChange[],
  reason: ChangeReason,
  automatic = false,
) {
  if (!reason.reasonCode) throw new Error("Select a reason for this change");
  const { data, error } = await supabase.rpc("ops_apply_schedule_changes", {
    p_changes: changes as unknown as Json,
    p_reason_code: reason.reasonCode,
    p_responsible_party: reason.responsibleParty,
    p_note: reason.note ?? undefined,
    p_automatic: automatic,
  });
  if (error) throw error;
  return data;
}
export interface ManualCompletion {
  id: number;
  expected: ScheduleIdentity;
  date: string;
  start_time: string;
  end_time: string;
}
// Records a class that ALREADY TOOK PLACE as completed on the date/time it really happened (one audited step).
// Ordinary rescheduling (applyScheduleChanges) must land in the future; this is the only way to record the past.
export async function recordManualCompletion(
  change: ManualCompletion,
  reason: ChangeReason,
) {
  if (!reason.reasonCode) throw new Error("Select a reason for this change");
  const { data, error } = await supabase.rpc("ops_record_manual_completion", {
    p_change: change as unknown as Json,
    p_reason_code: reason.reasonCode,
    p_responsible_party: reason.responsibleParty,
    p_note: reason.note ?? undefined,
  });
  if (error) throw error;
  return data;
}
export function scheduleIdentity(row: ScheduleIdentity): ScheduleIdentity {
  return {
    id: Number(row.id),
    instructor_id: row.instructor_id,
    date: row.date,
    start_time: row.start_time,
    end_time: row.end_time,
    status: row.status,
  };
}
export const schedulingQueryKeys = [
  "leave_affected",
  "replacement_candidates",
  "activeLearners-infinite",
  "scheduling-requests",
  "scheduling-requests-infinite",
  "learnerRescheduleRequests",
  "learner-schedules",
  "learner-schedules-admin",
  "learner-full",
  "instructor",
  "instructor-full",
  "schedule",
  "instructor-matrix",
  "lessons-dashboard",
  "potential_instructor_no_shows",
  "trainer-coverage",
  "trainer-replacements",
  "trainer-replacement-alternatives",
  "phase0-scheduling-health",
];
