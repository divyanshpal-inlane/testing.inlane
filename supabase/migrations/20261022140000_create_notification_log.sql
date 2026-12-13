-- Phase 2.1: notification tracking only. No dispatch, triggers, or cron jobs.
-- Execute transactionally through the migration runner.
CREATE TABLE public.notification_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  learner_id uuid REFERENCES public."Learner"(id),
  instructor_id uuid REFERENCES public."Instructor"(id_instructor),
  channel text NOT NULL DEFAULT 'whatsapp'
    CHECK (channel IN ('whatsapp', 'in_app')),
  message_type text NOT NULL,
  related_schedule_id bigint REFERENCES public."Schedule"(id),
  payload jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed')),
  provider_ref text,
  error_message text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_log_one_recipient CHECK (
    (learner_id IS NOT NULL AND instructor_id IS NULL)
    OR
    (learner_id IS NULL AND instructor_id IS NOT NULL)
  )
);

-- This is a new table; its only implicit index is the UUID primary key.
CREATE INDEX notification_log_learner_idx
  ON public.notification_log (learner_id);
CREATE INDEX notification_log_instructor_idx
  ON public.notification_log (instructor_id);
CREATE INDEX notification_log_schedule_idx
  ON public.notification_log (related_schedule_id);
CREATE INDEX notification_log_status_idx
  ON public.notification_log (status);

ALTER TABLE public.notification_log ENABLE ROW LEVEL SECURITY;

-- Payloads and delivery errors may contain customer information. Follow the
-- service-only operational-table pattern, not the older broad email grants.
-- Supabase defaults grant ALL to browser roles: remove those grants explicitly.
REVOKE ALL ON TABLE public.notification_log
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.notification_log TO service_role;
-- No browser policies yet. The existing trusted service_role bypasses RLS.
-- DELETE/TRUNCATE/REFERENCES/TRIGGER are deliberately not granted to it.

NOTIFY pgrst, 'reload schema';
