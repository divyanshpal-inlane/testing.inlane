ALTER TABLE public.lesson_alert_log
  ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.lesson_alert_log
  DROP CONSTRAINT IF EXISTS lesson_alert_log_alert_type_check;

ALTER TABLE public.lesson_alert_log
  ADD CONSTRAINT lesson_alert_log_alert_type_check CHECK (
    alert_type IN (
      'lesson_reminder_15m',
      'lesson_assignment_issue_15m',
      'lesson_start_missing_3m',
      'lesson_start_missing_5m',
      'lesson_start_escalation_10m',
      'lesson_start_location_missing_10m',
      'lesson_start_late_5m',
      'lesson_location_missing_10m',
      'lesson_location_far_10m',
      'lesson_tracking_stalled_5m',
      'lesson_end_missing_5m',
      'lesson_ended_early',
      'lesson_completed_without_otp',
      'lesson_still_not_started_end',
      'lesson_changed_after_reminder'
    )
  );

CREATE OR REPLACE FUNCTION public.finish_lesson_alert(
  p_event_key TEXT,
  p_status TEXT,
  p_error TEXT DEFAULT NULL,
  p_details JSONB DEFAULT NULL
) RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.lesson_alert_log
  SET status = p_status,
      last_error = p_error,
      details = COALESCE(p_details, details),
      updated_at = now(),
      sent_at = CASE WHEN p_status = 'sent' THEN now() ELSE sent_at END
  WHERE event_key = p_event_key
    AND p_status IN ('sent', 'failed');
$$;

REVOKE ALL ON FUNCTION public.finish_lesson_alert(TEXT, TEXT, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_lesson_alert(TEXT, TEXT, TEXT, JSONB)
  TO service_role;

CREATE TABLE IF NOT EXISTS public.lesson_alert_test_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scenario TEXT NOT NULL CHECK (
    scenario IN (
      'lesson_reminder_15m',
      'lesson_assignment_issue_15m',
      'lesson_start_missing_3m',
      'lesson_start_missing_5m',
      'lesson_start_escalation_10m',
      'lesson_start_location_missing_10m',
      'lesson_location_missing_10m',
      'lesson_location_far_10m',
      'lesson_start_late_5m',
      'lesson_tracking_stalled_5m',
      'lesson_end_missing_5m',
      'lesson_ended_early',
      'lesson_completed_without_otp',
      'lesson_still_not_started_end',
      'lesson_changed_after_reminder',
      'email_delivery_retry_test'
    )
  ),
  recipient TEXT NOT NULL,
  requested_by UUID,
  status TEXT NOT NULL DEFAULT 'sending'
    CHECK (status IN ('sending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  error TEXT,
  subject TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS lesson_alert_test_runs_created_idx
  ON public.lesson_alert_test_runs (created_at DESC);

ALTER TABLE public.lesson_alert_test_runs ENABLE ROW LEVEL SECURITY;
