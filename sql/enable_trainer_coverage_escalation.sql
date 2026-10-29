-- MANUAL LAST-STEP ACTIVATION ONLY. Deliberately NOT an automatic migration.
-- Run only after production reconciliation/migrations, compatible frontend and
-- Edge deployments, owner/access verification, exact approved template settings,
-- Vault/pg_net setup and an explicit review of the old eligible-case backlog.
-- Old cases can jump directly to L3. This file never resets their queue age.
-- Processing can start on the next cron tick immediately after COMMIT.
-- If WhatsApp is part of this rollout, run the separate notification-flag script
-- AFTER verification while cron is still paused, THEN execute this activation.
-- Otherwise the first ticks can claim disabled WhatsApp attempts with no retry.
--
-- Keep the committed copy's confirmation false. Change it to 'true' only in
-- your SQL Editor execution copy after those checks.
-- This file enables the escalation policy AND its one-minute cron together.
-- It does NOT enable daily closeout, change permissions/owners/templates, send
-- an immediate HTTP request, or change the Edge notification environment flag.
-- SQL can check Vault presence/URL/key format, but cannot verify a deployed
-- worker, provider approval, actual delivery or the worker's matching credential.
-- Verify those separately. Never paste actual credentials into this file.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SET LOCAL trainer_coverage.activation_approved = 'false';

DO $confirmation$
BEGIN
  IF current_setting('trainer_coverage.activation_approved',true) IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'Activation not confirmed. Review deployment, owners/access, templates, Vault and backlog, then change activation_approved to true';
  END IF;
END $confirmation$;

-- Same lock order as the existing job: do not race an already-running tick
-- or a scheduling assignment while changing its operational gate.
SELECT pg_advisory_xact_lock(730093003);
SELECT pg_advisory_xact_lock(730093001);
LOCK TABLE public.app_settings IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.trainer_coverage_escalation_owners IN SHARE MODE;

DO $activation$
DECLARE
  policy jsonb;
  target_job record;
  dispatch jsonb;
  dispatch_count integer;
  setting_key text;
BEGIN
  IF to_regprocedure('public.trainer_escalation_policy()') IS NULL
    OR to_regprocedure('public.run_trainer_escalation_job()') IS NULL
    OR to_regprocedure('public.trainer_escalation_notification_context(uuid)') IS NULL
    OR to_regprocedure('public.claim_trainer_escalation_notification(uuid)') IS NULL
    OR to_regprocedure('public.trainer_coverage_escalation_queue(text,integer,uuid)') IS NULL
    OR to_regclass('vault.decrypted_secrets') IS NULL
    OR to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') IS NULL THEN
    RAISE EXCEPTION 'Missing Phase 3, Vault or pg_net prerequisite; finish setup before activation';
  END IF;

  policy := public.trainer_escalation_policy();
  IF (policy->>'escalation_l1_total_hours')::numeric<>24
    OR (policy->>'escalation_l2_total_hours')::numeric<>36
    OR (policy->>'escalation_l3_total_hours')::numeric<>48 THEN
    RAISE EXCEPTION 'Review changed escalation thresholds before activation; approved total ages are 24/36/48 hours';
  END IF;
  IF (SELECT value->'enabled' FROM public.app_settings WHERE key='phase0_closeout')
      IS DISTINCT FROM 'false'::jsonb
    OR EXISTS(SELECT 1 FROM cron.job WHERE jobname='phase0-stale-class-closeout' AND active) THEN
    RAISE EXCEPTION 'Daily closeout must remain disabled; its activation is a separate operational decision';
  END IF;

  SELECT * INTO target_job FROM cron.job
    WHERE jobname='trainer-coverage-escalation' FOR UPDATE;
  IF NOT FOUND OR target_job.schedule<>'* * * * *'
    OR target_job.command<>'SELECT public.run_trainer_escalation_job();'
    OR target_job.database<>current_database()
    OR target_job.username NOT IN ('postgres','supabase_admin') THEN
    RAISE EXCEPTION 'Missing or unexpected trainer-coverage-escalation cron; inspect rather than replacing it';
  END IF;

  IF (SELECT count(*) FROM public.trainer_coverage_escalation_owners
      WHERE escalation_level BETWEEN 1 AND 3)<>3 THEN
    RAISE EXCEPTION 'Configure all three verified escalation owners first; activation does not create accounts or grant access';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.trainer_coverage_escalation_owners o
    LEFT JOIN public."User" u ON u.id=o.user_id
    LEFT JOIN public."Admin" a ON a.id=o.admin_id
    WHERE nullif(btrim(coalesce(u.name,a.name)),'') IS NULL
      OR length(regexp_replace(coalesce(u.phone,a.phone,''),'[^0-9]','','g'))<10
      OR (o.admin_id IS NOT NULL AND a.is_admin IS DISTINCT FROM true)
      OR (SELECT count(*) FROM auth.users auth_user
          WHERE length(regexp_replace(coalesce(auth_user.phone,''),'[^0-9]','','g'))>=10
            AND right(regexp_replace(auth_user.phone,'[^0-9]','','g'),10)
              =right(regexp_replace(coalesce(u.phone,a.phone,''),'[^0-9]','','g'),10))<>1
  ) THEN
    RAISE EXCEPTION 'An owner profile/contact/auth identity is missing or ambiguous; review before activation';
  END IF;

  -- Exact approved UTF-8 body fingerprints from the final template-seed
  -- migration. Tests compare these to its source and runtime definitions.
  SELECT expected.key INTO setting_key
  FROM (VALUES
    ('whatsapp_reassignment_customer_template','reassignment_customer','62228f4b49f6e558abe28885e6078702'),
    ('whatsapp_reassignment_trainer_template','reassignment_trainer','61f5c6953ce085eb19e8971408447f6b'),
    ('whatsapp_trainer_coverage_escalation_l1_template','trainer_coverage_escalation_l1','d9b4002e1d6f46142544d8e3a92e5beb'),
    ('whatsapp_trainer_coverage_escalation_l2_template','trainer_coverage_escalation_l2','0f8249170c46c60d688b894ba28f2b59'),
    ('whatsapp_trainer_coverage_escalation_l3_template','trainer_coverage_escalation_l3','6f4252352e537245a334bb5517bb0c96')
  ) AS expected(key,name,body_hash)
  LEFT JOIN public.app_settings s ON s.key=expected.key
  WHERE s.value->>'name' IS DISTINCT FROM expected.name
    OR s.value->>'language' IS DISTINCT FROM 'en'
    OR md5(s.value->>'content') IS DISTINCT FROM expected.body_hash
  ORDER BY expected.key LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Missing or changed approved template setting: %. Apply/review the final template configuration first',setting_key;
  END IF;

  -- Never expose secret values in output, errors, source or readable settings.
  BEGIN
    EXECUTE 'SELECT count(*) FROM vault.decrypted_secrets WHERE name=$1'
      INTO dispatch_count USING 'trainer_coverage_escalation_dispatch';
    IF dispatch_count<>1 THEN
      RAISE EXCEPTION 'Expected one dispatch configuration';
    END IF;
    EXECUTE 'SELECT decrypted_secret::jsonb FROM vault.decrypted_secrets WHERE name=$1'
      INTO dispatch USING 'trainer_coverage_escalation_dispatch';
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Escalation Vault dispatch configuration is missing, duplicated or invalid; review securely';
  END;
  IF dispatch->>'url' IS DISTINCT FROM
      'https://csnzgfzxnscumvjefpon.supabase.co/functions/v1/trainer-reallocation'
    OR jsonb_typeof(dispatch->'service_role_key') IS DISTINCT FROM 'string'
    OR NOT coalesce(dispatch->>'service_role_key' ~
      '^eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+$',false) THEN
    RAISE EXCEPTION 'Vault requires the production trainer-reallocation URL and existing matching service-role JWT; no secret values are printed';
  END IF;

  UPDATE public.app_settings
  SET value=jsonb_set(value,'{escalation_job_enabled}','true'::jsonb),updated_at=now()
  WHERE key='trainer_coverage'
    AND value->'escalation_job_enabled' IS DISTINCT FROM 'true'::jsonb;
  IF target_job.active IS DISTINCT FROM true THEN
    PERFORM cron.alter_job(target_job.jobid,active:=true);
  END IF;
END $activation$;
COMMIT;

-- Safe status output only; no Vault/contact/provider data.
SELECT
  value->'escalation_job_enabled' AS escalation_job_enabled,
  (SELECT active FROM cron.job WHERE jobname='trainer-coverage-escalation') AS cron_active
FROM public.app_settings WHERE key='trainer_coverage';

-- WhatsApp is a SEPARATE manual Edge secret/environment change, after approval.
-- Preview (NO production access):
-- .\scripts\enable-trainer-coverage-notifications.ps1 -ConfirmProduction -WhatIf
-- Actual production secret update (run manually only after verification):
-- .\scripts\enable-trainer-coverage-notifications.ps1 -ConfirmProduction
-- This sets TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS=false via Supabase CLI.
-- SQL cannot change a deployed Edge secret. This flag does not start cron. While true, escalation can still persist
-- in-app records; disabled/failed WhatsApp attempts are NOT automatically retried.
--
-- To pause later, run these statements separately (do not remove case history):
-- BEGIN;
-- UPDATE public.app_settings SET value=jsonb_set(value,'{escalation_job_enabled}',
--   'false'::jsonb),updated_at=now() WHERE key='trainer_coverage';
-- SELECT cron.alter_job((SELECT jobid FROM cron.job
--   WHERE jobname='trainer-coverage-escalation'),active:=false);
-- COMMIT;
-- Pausing does not cancel an already-submitted provider/HTTP request.
