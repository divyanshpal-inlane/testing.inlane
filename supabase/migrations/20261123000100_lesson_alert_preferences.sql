ALTER TABLE public.lesson_alert_log
  DROP CONSTRAINT IF EXISTS lesson_alert_log_alert_type_check;

ALTER TABLE public.lesson_alert_log
  ADD CONSTRAINT lesson_alert_log_alert_type_check CHECK (
    alert_type IN (
      'lesson_reminder_15m',
      'lesson_assignment_issue_15m',
      'lesson_start_missing_3m',
      'lesson_start_missing_5m',
      'lesson_start_missing_15m',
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

ALTER TABLE public.lesson_alert_test_runs
  DROP CONSTRAINT IF EXISTS lesson_alert_test_runs_scenario_check;

ALTER TABLE public.lesson_alert_test_runs
  ADD CONSTRAINT lesson_alert_test_runs_scenario_check CHECK (
    scenario IN (
      'lesson_reminder_15m',
      'lesson_assignment_issue_15m',
      'lesson_start_missing_3m',
      'lesson_start_missing_5m',
      'lesson_start_missing_15m',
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
  );

CREATE TABLE IF NOT EXISTS public.lesson_alert_snapshots (
  event_key TEXT PRIMARY KEY,
  schedule_id BIGINT NOT NULL REFERENCES public."Schedule"(id) ON DELETE CASCADE,
  details JSONB NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lesson_alert_snapshots_captured_at_idx
  ON public.lesson_alert_snapshots (captured_at);

ALTER TABLE public.lesson_alert_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.lesson_alert_snapshots FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.lesson_alert_snapshots TO service_role;

INSERT INTO public.app_settings (key, value, description)
VALUES (
  'lesson_alerts_enabled',
  '["lesson_start_missing_15m", "lesson_ended_early", "lesson_completed_without_otp", "lesson_changed_after_reminder"]'::jsonb,
  'Alert types enabled for operational lesson emails'
)
ON CONFLICT (key) DO NOTHING;
