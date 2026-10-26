import { trainerRequest } from "@/lib/trainer-reallocation/client";
import type { CoverageSchedule } from "@/lib/trainer-reallocation/types";

export const ESCALATION_FILTERS = [
  { value: "all", label: "All" },
  { value: "general", label: "General Queue" },
  { value: "l1", label: "L1" },
  { value: "l2", label: "L2" },
  { value: "l3", label: "L3" },
] as const;
export type EscalationFilter = (typeof ESCALATION_FILTERS)[number]["value"];
export interface EscalationQueueRow {
  id: string;
  learner_id: string;
  learner_name: string | null;
  source_instructor_id: string;
  previous_trainer_name: string | null;
  schedule_id: number | null;
  class_date: string | null;
  start_time: string | null;
  end_time: string | null;
  class_status: string | null;
  level: 1 | 2 | 3 | null;
  owner: { name: string | null; role: string };
  status: string;
  unresolved: boolean;
  no_replacement: boolean;
  reason: string | null;
  created_at: string;
  age_seconds: number;
  escalated_to_level_at: string | null;
  next_level: number | null;
  next_due_at: string | null;
  next_due_seconds: number | null;
}
export interface EscalationQueuePage {
  rows: EscalationQueueRow[];
  page: number;
  page_size: number;
  has_next: boolean;
  level: EscalationFilter;
  evaluated_at: string;
}
export interface EscalationCaseDetail {
  row: EscalationQueueRow;
  schedule: CoverageSchedule | null;
  can_resolve: boolean;
}
export const fetchEscalationQueue = (
  level: EscalationFilter,
  page: number,
  signal?: AbortSignal,
) =>
  trainerRequest<EscalationQueuePage>(
    { action: "escalationQueue", level, page },
    signal,
  );
export const fetchEscalationCase = (caseId: string, signal?: AbortSignal) =>
  trainerRequest<EscalationCaseDetail>(
    { action: "escalationCase", caseId },
    signal,
  );
