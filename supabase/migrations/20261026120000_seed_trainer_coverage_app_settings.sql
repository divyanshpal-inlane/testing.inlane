-- Normal committed reassignment notification settings only. Run after the
-- existing assignment RPC and service-only notification-log migrations.
-- Do not duplicate/overwrite policy settings or the existing booking_flow.
-- This migration ONLY inserts the two missing exact approved templates.
-- Existing matching template rows (including timestamps/extra keys) are left
-- untouched; conflicting content stops the entire transaction for review.
-- No owner/grant/account changes, Vault credentials, providers or job activation.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SELECT pg_advisory_xact_lock(730093001);
LOCK TABLE public.app_settings IN SHARE ROW EXCLUSIVE MODE;

DO $configuration$
DECLARE
  conflict_key text;
  -- JSON escapes make stored line breaks LF even from a Windows/CRLF checkout.
  templates constant jsonb := $templates$
  {
    "whatsapp_reassignment_customer_template": {
      "name": "reassignment_customer",
      "language": "en",
      "content": "Hi {{1}}, your upcoming driving class on {{2}} at {{3}} has been reassigned to a new Lane trainer, {{4}}, to ensure your training continues without delay. Full details are available in your Lane account. Thank you for your understanding.\nSupport Number: 08040266972\nSupport Email ID: support@inlane.in"
    },
    "whatsapp_reassignment_trainer_template": {
      "name": "reassignment_trainer",
      "language": "en",
      "content": "Hi {{1}}, we’re pleased to let you know that a new driving class has been assigned to you with {{2}} on {{3}} at {{4}}. The pickup location is {{5}}. You can find the complete class details in your Lane app. Thank you.\nSupport Number: 08040266972\nSupport Email ID: support@inlane.in"

    }
  }
  $templates$::jsonb;
BEGIN
  IF to_regclass('public.notification_log') IS NULL
    OR to_regprocedure('public.assign_trainer_slot(bigint,uuid,date,time without time zone,time without time zone,text,uuid,date,text)') IS NULL
    OR to_regclass('cron.job') IS NULL THEN
    RAISE EXCEPTION 'Install/reconcile assignment and notification logging before seeding reassignment settings';
  END IF;

  -- Preserve the existing closeout safety gate. This seed does not enable any
  -- job or alter tuned policy, timestamps or reschedule-window configuration.
  IF (SELECT value->'enabled' FROM public.app_settings WHERE key='phase0_closeout')
      IS DISTINCT FROM 'false'::jsonb
    OR EXISTS (
      SELECT 1 FROM cron.job
      WHERE jobname='phase0-stale-class-closeout'
        AND active
    ) THEN
    RAISE EXCEPTION 'Keep Phase 0 closeout paused during configuration; review activation separately';
  END IF;

  SELECT s.key INTO conflict_key
  FROM public.app_settings s
  JOIN jsonb_each(templates) AS expected(key,value) ON expected.key=s.key
  WHERE jsonb_typeof(s.value) IS DISTINCT FROM 'object'
    OR s.value->'name' IS DISTINCT FROM expected.value->'name'
    OR s.value->'language' IS DISTINCT FROM expected.value->'language'
    OR s.value->'content' IS DISTINCT FROM expected.value->'content'
  ORDER BY s.key
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Existing approved template differs: %. Review its name, language and exact body before retrying; no settings changed', conflict_key;
  END IF;

  INSERT INTO public.app_settings(key,value)
  SELECT key,value FROM jsonb_each(templates)
  ON CONFLICT(key) DO NOTHING;
END $configuration$;

-- Existing senders read app_settings directly; no schema refresh, HTTP request,
-- notification claim, cron execution or provider call is needed here.
COMMIT;
