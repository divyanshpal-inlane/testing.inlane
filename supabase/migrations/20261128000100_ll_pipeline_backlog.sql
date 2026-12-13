-- Additional LL/DL intake, segmentation, meetings, follow-ups and notification audit.
ALTER TABLE public.ll_applications
  ADD COLUMN IF NOT EXISTS service_required text,
  ADD COLUMN IF NOT EXISTS vehicle_type text,
  ADD COLUMN IF NOT EXISTS other_service_details text,
  ADD COLUMN IF NOT EXISTS customer_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS customer_confirmation_version text,
  ADD COLUMN IF NOT EXISTS lifecycle_state text NOT NULL DEFAULT 'active'
    CHECK (lifecycle_state IN ('active','on_hold','cx_dropped_off','refunded','closed_lost','cancelled')),
  ADD COLUMN IF NOT EXISTS do_not_contact boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS contact_suppression_reason text;

ALTER TABLE public.payment
  ADD COLUMN IF NOT EXISTS agent_name text,
  ADD COLUMN IF NOT EXISTS package_label text,
  ADD COLUMN IF NOT EXISTS payment_origin text NOT NULL DEFAULT 'course'
    CHECK (payment_origin IN ('course','rto_fee','other'));

CREATE TABLE IF NOT EXISTS public.ll_payment_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES public.ll_applications(id) ON DELETE CASCADE,
  learner_id uuid NOT NULL REFERENCES public."Learner"(id) ON DELETE CASCADE,
  amount numeric(12,2) NOT NULL DEFAULT 0,
  payment_date timestamptz,
  transaction_details jsonb NOT NULL DEFAULT '{}'::jsonb,
  package_label text,
  agent_name text,
  payment_origin text NOT NULL DEFAULT 'rto_fee' CHECK (payment_origin IN ('course','rto_fee','other')),
  payment_status text NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('received','pending','failed','refunded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ll_payment_records_application_idx
  ON public.ll_payment_records(application_id, payment_date DESC);
ALTER TABLE public.ll_payment_records ENABLE ROW LEVEL SECURITY;
CREATE POLICY ll_payment_records_admin_all ON public.ll_payment_records FOR ALL USING (true) WITH CHECK (true);

CREATE TABLE IF NOT EXISTS public.ll_followup_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES public.ll_applications(id) ON DELETE CASCADE,
  learner_id uuid REFERENCES public."Learner"(id) ON DELETE CASCADE,
  task_type text NOT NULL,
  title text NOT NULL,
  reason text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','done','cancelled')),
  assigned_to text,
  due_at timestamptz,
  completed_at timestamptz,
  outcome text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ll_followup_tasks_open_idx
  ON public.ll_followup_tasks(status, due_at) WHERE status IN ('open','in_progress');
CREATE INDEX IF NOT EXISTS ll_followup_tasks_application_idx
  ON public.ll_followup_tasks(application_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.ll_meetings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES public.ll_applications(id) ON DELETE CASCADE,
  learner_id uuid REFERENCES public."Learner"(id) ON DELETE CASCADE,
  scheduled_at timestamptz NOT NULL,
  details text,
  assigned_to text,
  assigned_to_email text,
  conducted_by text,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','completed','missed','cancelled')),
  missed_at timestamptz,
  next_steps text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ll_meetings_due_idx
  ON public.ll_meetings(status, scheduled_at) WHERE status = 'scheduled';

CREATE TABLE IF NOT EXISTS public.ll_notification_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES public.ll_applications(id) ON DELETE CASCADE,
  learner_id uuid REFERENCES public."Learner"(id) ON DELETE CASCADE,
  event_key text NOT NULL UNIQUE,
  stage text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('whatsapp','sms','email','internal_email','call_task')),
  recipient text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','suppressed')),
  attempt_count integer NOT NULL DEFAULT 0,
  template_key text,
  subject text,
  error text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  scheduled_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ll_notification_log_application_idx
  ON public.ll_notification_log(application_id, created_at DESC);
CREATE TABLE IF NOT EXISTS public.ll_automation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_key text NOT NULL UNIQUE,
  run_type text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
ALTER TABLE public.ll_automation_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY ll_automation_runs_admin_select ON public.ll_automation_runs FOR SELECT USING (true);

ALTER TABLE public.ll_followup_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ll_meetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ll_notification_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY ll_followup_tasks_admin_all ON public.ll_followup_tasks FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY ll_meetings_admin_all ON public.ll_meetings FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY ll_notification_log_admin_select ON public.ll_notification_log FOR SELECT USING (true);

-- Any path that enters a failure/expiry stage (admin or scheduled SQL) queues
-- the required human follow-up. This is deliberately a task, not an auto-call.
CREATE OR REPLACE FUNCTION public.ll_create_failure_followup_task() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $fn$
DECLARE
  v_owner text;
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  v_owner := CASE
    WHEN NEW.status IN ('ll_test_failed','scrutiny_expired','scrutiny_rejected') THEN 'Anirban'
    WHEN NEW.status = 'dl_test_failed' THEN 'Jaishab'
    ELSE NULL
  END;
  IF v_owner IS NOT NULL THEN
    INSERT INTO public.ll_followup_tasks(application_id, learner_id, task_type, title, reason, assigned_to)
    VALUES (NEW.id, NEW.learner_id, 'failure_follow_up', 'Follow up after ' || replace(NEW.status, '_', ' '), NEW.rejection_reason, v_owner);
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_ll_create_failure_followup_task ON public.ll_applications;
CREATE TRIGGER trg_ll_create_failure_followup_task
AFTER UPDATE OF status ON public.ll_applications
FOR EACH ROW EXECUTE FUNCTION public.ll_create_failure_followup_task();

-- Proposed rules are stored but all outbound customer sends start disabled.
INSERT INTO public.app_settings(key, value)
VALUES (
  'll_pipeline_automation',
  '{"customer_messages_enabled":false,"customer_email_enabled":false,"meeting_reminders_enabled":false,"manual_call_tasks_enabled":true,"auto_calling_enabled":false,"internal_alerts_enabled":false,"daily_report_enabled":false,"alert_recipients":{"to":[],"cc":[]},"rules_version":"2026-11-19","rejected_reminder_days":7,"rejected_twice_weekly_weeks":2,"rejected_weekly_weeks":2,"ll_test_first_phase_daily":2,"ll_test_final_phase_daily":4,"dl_date_reminders_after":5,"daily_report_recipients":[]}'::jsonb
)
ON CONFLICT (key) DO NOTHING;

-- Existing pipeline users receive the companion operations page permission.
INSERT INTO public.admin_permissions(admin_phone, permission)
SELECT DISTINCT p.admin_phone, 'll_pipeline_operations'
FROM public.admin_permissions p
WHERE p.permission = 'll_pipeline'
ON CONFLICT (admin_phone, permission) DO NOTHING;

-- Daily automation runner (10:00 IST). Add Vault secret LL_PIPELINE_CRON_SECRET
-- and matching Edge Function secret before scheduling; a missing secret leaves
-- the job unscheduled and all external sends remain disabled.
DO $do$
DECLARE
  cron_secret text;
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_cron;
    CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'LL pipeline automation cron unavailable: %', SQLERRM;
  END;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    SELECT decrypted_secret INTO cron_secret FROM vault.decrypted_secrets
      WHERE name = 'll_pipeline_cron_secret' LIMIT 1;
    IF cron_secret IS NOT NULL AND cron_secret <> '' THEN
      BEGIN PERFORM cron.unschedule('ll-pipeline-automation-daily'); EXCEPTION WHEN OTHERS THEN NULL; END;
      PERFORM cron.schedule(
        'll-pipeline-automation-daily', '30 4 * * *',
        format($job$
          SELECT net.http_post(
            url := 'https://csnzgfzxnscumvjefpon.supabase.co/functions/v1/ll-pipeline-automation',
            headers := jsonb_build_object('Content-Type','application/json','x-ll-cron-secret',%L),
            body := '{}'::jsonb
          );
        $job$, cron_secret)
      );
      BEGIN PERFORM cron.unschedule('ll-flow-reminders-five-daily'); EXCEPTION WHEN OTHERS THEN NULL; END;
      PERFORM cron.schedule(
        'll-flow-reminders-five-daily', '30 2,4,6,10,12 * * *',
        format($job$
          SELECT net.http_post(
            url := 'https://csnzgfzxnscumvjefpon.supabase.co/functions/v1/ll-flow-reminders',
            headers := jsonb_build_object('Content-Type','application/json','x-ll-cron-secret',%L),
            body := '{}'::jsonb
          );
        $job$, cron_secret)
      );
    ELSE
      RAISE NOTICE 'Vault secret ll_pipeline_cron_secret missing; LL automation job was not scheduled';
    END IF;
  END IF;
END;
$do$;
