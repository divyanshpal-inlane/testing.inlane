-- Final Phase 2/3 app_settings configuration. Run AFTER the existing feature
-- migrations, including 20261025180000_trainer_escalation_queue.sql.
-- Policy/default settings already come from:
--   20261013122000_phase0_daily_closeout.sql (closeout disabled)
--   20261021140000_phase1_stuck_and_sla.sql (six coverage policy keys)
--   20261024150000_trainer_coverage_automatic_escalation.sql (24/36/48 total
--     hours and escalation_job_enabled=false).
-- Do not duplicate/overwrite those settings or the existing booking_flow.
-- This migration ONLY inserts the five missing exact approved templates.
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
  policy jsonb;
  conflict_key text;
  -- JSON escapes make stored line breaks LF even from a Windows/CRLF checkout.
  templates constant jsonb := $templates$
  {
    "whatsapp_reassignment_customer_template": {
      "name": "reassignment_customer",
      "language": "en",
      "content": "Hi {{1}}, your upcoming driving class on {{2}} at {{3}} has been reassigned to a new Lane trainer, {{4}}, to ensure your training continues without delay. Full details are available in your Lane account. Thank you for your understanding."
    },
    "whatsapp_reassignment_trainer_template": {
      "name": "reassignment_trainer",
      "language": "en",
      "content": "Hi {{1}}, we’re pleased to let you know that a new driving class has been assigned to you with {{2}} on {{3}} at {{4}}. The pickup location is {{5}}. You can find the complete class details in your Lane app. Thank you."
    },
    "whatsapp_trainer_coverage_escalation_l1_template": {
      "name": "trainer_coverage_escalation_l1",
      "language": "en",
      "content": "Hi {{1}}, a trainer coverage case has been escalated to L1 and requires your attention.\nLearner: {{2}}\nClass: {{3}} at {{4}}\nPrevious trainer: {{5}}\nReason: {{6}}\nPlease review and take the required action in the Lane admin system. Thank you."
    },
    "whatsapp_trainer_coverage_escalation_l2_template": {
      "name": "trainer_coverage_escalation_l2",
      "language": "en",
      "content": "Hi {{1}}, a trainer coverage case has been escalated to L2 and requires your attention.\nLearner: {{2}}\nClass: {{3}} at {{4}}\nPrevious trainer: {{5}}\nReason: {{6}}\nThe case has remained unresolved within the L1 escalation window. Please review and take the required action in the Lane admin system. Thank you."
    },
    "whatsapp_trainer_coverage_escalation_l3_template": {
      "name": "trainer_coverage_escalation_l3",
      "language": "en",
      "content": "Hi {{1}}, a trainer coverage case has been escalated to L3 and requires your attention.\nLearner: {{2}}\nClass: {{3}} at {{4}}\nPrevious trainer: {{5}}\nReason: {{6}}\nThe case has remained unresolved through the previous escalation levels. Please review and take the required action in the Lane admin system. Thank you."
    }
  }
  $templates$::jsonb;
BEGIN
  IF to_regprocedure('public.trainer_escalation_policy()') IS NULL
    OR to_regprocedure('public.trainer_coverage_escalation_queue(text,integer,uuid)') IS NULL
    OR to_regclass('cron.job') IS NULL THEN
    RAISE EXCEPTION 'Install/reconcile the Phase 0/1/2/3 migrations before seeding Trainer Coverage settings';
  END IF;

  -- Reuse the canonical policy validation. Never reset tuned production values,
  -- timestamps, existing flags, or legacy reschedule-window configuration.
  policy := public.trainer_escalation_policy();
  IF policy->'escalation_job_enabled' IS DISTINCT FROM 'false'::jsonb
    OR (SELECT value->'enabled' FROM public.app_settings WHERE key='phase0_closeout')
      IS DISTINCT FROM 'false'::jsonb
    OR EXISTS (
      SELECT 1 FROM cron.job
      WHERE jobname IN ('phase0-stale-class-closeout','trainer-coverage-escalation')
        AND active
    ) THEN
    RAISE EXCEPTION 'Keep Trainer Coverage escalation and Phase 0 closeout paused during configuration; review activation separately';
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
