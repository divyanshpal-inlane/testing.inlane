import { supabase } from "@/lib/supabaseClient";

export type NotificationStatus = "all" | "pending" | "sent" | "failed";
export type NotificationRecipient = "all" | "learner" | "instructor";
export interface NotificationHistoryFilters {
  search: string;
  recipient: NotificationRecipient;
  status: NotificationStatus;
  page: number;
}
export interface NotificationHistoryRow {
  id: string;
  learner_id: string | null;
  instructor_id: string | null;
  user_id?: string | null;
  admin_id?: string | null;
  user?: { id: string; name: string | null } | null;
  admin?: { id: string; name: string | null } | null;
  message_type: string;
  channel: string;
  related_schedule_id: number | null;
  status: Exclude<NotificationStatus, "all">;
  created_at: string;
  sent_at: string | null;
  error_message: string | null;
  provider_ref: string | null;
  learner: { id: string; name: string | null } | null;
  instructor: { id_instructor: string; name: string | null } | null;
  schedule: {
    id: number;
    date: string | null;
    start_time: string | null;
    end_time: string | null;
  } | null;
}
export interface NotificationHistoryPage {
  rows: NotificationHistoryRow[];
  page: number;
  page_size: number;
  has_next: boolean;
}
export class NotificationHistoryError extends Error {
  constructor(public status?: number) {
    super(
      status === 401
        ? "Sign in required to view notification history."
        : status === 403
          ? "Trainer Operations access required to view notification history."
          : "Unable to load notification history. Check local function/schema setup and access, then refresh.",
    );
  }
}

export async function fetchNotificationHistory(
  filters: NotificationHistoryFilters,
): Promise<NotificationHistoryPage> {
  const { data, error } =
    await supabase.functions.invoke<NotificationHistoryPage>(
      "notification-history",
      { body: filters },
    );
  if (error)
    throw new NotificationHistoryError(
      error.context instanceof Response ? error.context.status : undefined,
    );
  if (!data || !Array.isArray(data.rows)) throw new NotificationHistoryError();
  return data;
}
