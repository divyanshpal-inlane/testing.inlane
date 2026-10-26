-- Phase 3.3: total queue age, not cumulative stage timers. No case backfill,
-- account provisioning, Schedule writes, provider templates or active cron.
SET LOCAL lock_timeout='10s';

INSERT INTO public.app_settings(key,value,description)
VALUES('trainer_coverage','{"escalation_job_enabled":false,"escalation_l1_total_hours":24,"escalation_l2_total_hours":36,"escalation_l3_total_hours":48}',
 'Trainer coverage policy; escalation thresholds are TOTAL hours from case.created_at')
ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value||app_settings.value;

-- Smallest recipient extension: use the SAME service-only notification_log.
-- Legacy learner/instructor rows and ACL/RLS remain intact.
ALTER TABLE public.notification_log
 ADD COLUMN user_id uuid REFERENCES public."User"(id),
 ADD COLUMN admin_id uuid REFERENCES public."Admin"(id),
 ADD COLUMN reallocation_event_id uuid REFERENCES public.trainer_reallocation_event(id),
 DROP CONSTRAINT notification_log_one_recipient,
 ADD CONSTRAINT notification_log_one_recipient CHECK(num_nonnulls(learner_id,instructor_id,user_id,admin_id)=1),
 ADD CONSTRAINT notification_log_escalation_recipient CHECK(
   reallocation_event_id IS NULL OR
   (message_type='TRAINER_COVERAGE_ESCALATION' AND num_nonnulls(user_id,admin_id)=1));
CREATE INDEX notification_log_user_idx ON public.notification_log(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX notification_log_admin_idx ON public.notification_log(admin_id) WHERE admin_id IS NOT NULL;
CREATE UNIQUE INDEX notification_log_escalation_channel_idx
 ON public.notification_log(reallocation_event_id,channel) WHERE reallocation_event_id IS NOT NULL;
CREATE INDEX trainer_escalation_pending_notification_idx ON public.trainer_reallocation_event(created_at,id)
 WHERE status='escalated' AND notification_claimed_at IS NULL;

CREATE FUNCTION public.trainer_escalation_policy() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE p jsonb; k text;
BEGIN
 p:=public.trainer_coverage_policy();
 IF jsonb_typeof(p->'escalation_job_enabled') IS DISTINCT FROM 'boolean' THEN
  RAISE EXCEPTION 'Missing/invalid trainer_coverage.escalation_job_enabled';
 END IF;
 FOREACH k IN ARRAY ARRAY['escalation_l1_total_hours','escalation_l2_total_hours','escalation_l3_total_hours'] LOOP
  IF jsonb_typeof(p->k) IS DISTINCT FROM 'number' OR (p->>k)::numeric<=0 THEN
   RAISE EXCEPTION 'Missing/invalid trainer_coverage.%',k;
  END IF;
 END LOOP;
 IF NOT ((p->>'escalation_l1_total_hours')::numeric<(p->>'escalation_l2_total_hours')::numeric
   AND (p->>'escalation_l2_total_hours')::numeric<(p->>'escalation_l3_total_hours')::numeric) THEN
  RAISE EXCEPTION 'Escalation TOTAL-hour thresholds must be strictly increasing';
 END IF;
 RETURN p;
END $$;

-- Reuse the canonical Phase 1 case eligibility projection, including payment,
-- source/reactivation/leave, enrollment, completed assignment and class guards.
CREATE FUNCTION public.trainer_escalation_case_eligible(p_case uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT coalesce(EXISTS(SELECT 1 FROM public.trainer_reallocation c
  CROSS JOIN LATERAL jsonb_array_elements(public.trainer_coverage_stuck(c.previous_instructor_id)->'cases') eligible
  WHERE c.id=p_case AND eligible->>'id'=c.id::text
    AND c.status IN ('pending','awaiting_acceptance','no_replacement','rejected','expired')),false);
$$;

CREATE FUNCTION public.advance_trainer_escalations(p_as_of timestamptz DEFAULT now(),p_limit integer DEFAULT 100)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE p jsonb; c public.trainer_reallocation; owner_ref public.trainer_coverage_escalation_owners;
 source_id uuid; entry jsonb; due_level smallint; entered timestamptz; age_hours numeric;
 event_id uuid; event_ids jsonb:='[]'; failures jsonb:='[]'; examined integer:=0;
BEGIN
 IF p_as_of IS NULL OR NOT isfinite(p_as_of) OR p_as_of>clock_timestamp() OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
  RAISE EXCEPTION 'Invalid escalation evaluation time or batch limit';
 END IF;
 p:=public.trainer_escalation_policy();
 IF NOT (p->>'escalation_job_enabled')::boolean THEN RETURN jsonb_build_object('status','disabled','event_ids',event_ids); END IF;
 IF NOT pg_try_advisory_xact_lock(730093003) THEN RETURN jsonb_build_object('status','already_running','event_ids',event_ids); END IF;
 -- Same order as canonical scheduling: serialize Schedule/case commits before
 -- looking at mutable class/completion evidence. No new eligibility algorithm.
 PERFORM pg_advisory_xact_lock(730093001);
 FOR source_id IN SELECT DISTINCT previous_instructor_id FROM public.trainer_reallocation
   WHERE status IN ('pending','awaiting_acceptance','no_replacement','rejected','expired')
     AND created_at<=p_as_of-(p->>'escalation_l1_total_hours')::numeric*interval '1 hour'
     AND coalesce(escalation_level,0)<3 ORDER BY previous_instructor_id LOOP
  FOR entry IN SELECT value FROM jsonb_array_elements(public.trainer_coverage_stuck(source_id)->'cases') LOOP
   EXIT WHEN examined>=p_limit;
   SELECT * INTO c FROM public.trainer_reallocation WHERE id=(entry->>'id')::uuid FOR UPDATE SKIP LOCKED;
   IF NOT FOUND OR c.status NOT IN ('pending','awaiting_acceptance','no_replacement','rejected','expired') THEN CONTINUE; END IF;
   age_hours:=extract(epoch FROM(p_as_of-c.created_at))/3600;
   due_level:=CASE WHEN age_hours>=(p->>'escalation_l3_total_hours')::numeric THEN 3
     WHEN age_hours>=(p->>'escalation_l2_total_hours')::numeric THEN 2
     WHEN age_hours>=(p->>'escalation_l1_total_hours')::numeric THEN 1 ELSE 0 END;
   IF due_level<=coalesce(c.escalation_level,0) THEN CONTINUE; END IF;
   examined:=examined+1;
   BEGIN
    -- Do not let one missing owner/configuration corrupt or block other cases.
    SELECT * INTO STRICT owner_ref FROM public.trainer_coverage_escalation_owners
      WHERE escalation_level=due_level FOR SHARE;
    -- Protect profile/class/enrollment fields while rechecking the existing
    -- projection. Canonical Schedule commits already share the advisory lock.
    PERFORM 1 FROM public."Learner" WHERE id=c.learner_id FOR SHARE;
    PERFORM 1 FROM public."Instructor" WHERE id_instructor=c.previous_instructor_id FOR SHARE;
    PERFORM 1 FROM public.enrollment WHERE id=c.enrollment_id FOR SHARE;
    IF c.schedule_id IS NOT NULL THEN PERFORM 1 FROM public."Schedule" WHERE id=c.schedule_id FOR SHARE; END IF;
    IF NOT public.trainer_escalation_case_eligible(c.id) THEN CONTINUE; END IF;
    entered:=clock_timestamp();
    UPDATE public.trainer_reallocation SET escalation_level=due_level,escalated_to_level_at=entered WHERE id=c.id;
    -- Exactly ONE real transition, including a catch-up NULL->3. Do not invent
    -- intermediate or backdated events. Original case/status/age are untouched.
    INSERT INTO public.trainer_reallocation_event(reallocation_id,learner_id,previous_instructor_id,
      previous_slot,new_slot,reason,status,actor_id,created_at,notifications)
    VALUES(c.id,c.learner_id,c.previous_instructor_id,
      jsonb_build_object('escalation_level',c.escalation_level,'escalated_to_level_at',c.escalated_to_level_at),
      jsonb_build_object('source','trainer_coverage_escalation_job','schedule_id',c.schedule_id,
        'queue_entered_at',c.created_at,'escalation_level',due_level,'escalated_to_level_at',entered,
        'owner_user_id',owner_ref.user_id,'owner_admin_id',owner_ref.admin_id,'evaluated_at',p_as_of,
        'total_elapsed_hours',age_hours,'threshold_total_hours',(p->>('escalation_l'||due_level||'_total_hours'))::numeric),
      'automatic_escalation','escalated',NULL,entered,'{"whatsapp":"pending","in_app":"pending"}') RETURNING id INTO event_id;
    event_ids:=event_ids||to_jsonb(event_id);
   EXCEPTION WHEN OTHERS THEN
    failures:=failures||jsonb_build_object('case_id',c.id,'sqlstate',SQLSTATE);
   END;
  END LOOP;
  EXIT WHEN examined>=p_limit;
 END LOOP;
 RETURN jsonb_build_object('status','ok','event_ids',event_ids,'failures',failures);
END $$;

-- Read trusted event/recipient details only after a committed, claimed bump.
-- Snapshot owner IDs are selected from the configured routing at transition,
-- never from a name, creator reference, JWT metadata or a browser-supplied phone.
CREATE FUNCTION public.trainer_escalation_notification_context(p_event_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT jsonb_build_object('event_id',e.id,'case_id',c.id,'level',c.escalation_level,
   'queue_entered_at',c.created_at,'level_entered_at',c.escalated_to_level_at,
   'user_id',u.id,'admin_id',a.id,'name',coalesce(u.name,a.name),'phone',coalesce(u.phone,a.phone),'schedule_id',c.schedule_id)
 FROM public.trainer_reallocation_event e JOIN public.trainer_reallocation c ON c.id=e.reallocation_id
 LEFT JOIN public."User" u ON u.id=(e.new_slot->>'owner_user_id')::uuid
 LEFT JOIN public."Admin" a ON a.id=(e.new_slot->>'owner_admin_id')::uuid
 WHERE e.id=p_event_id AND e.status='escalated' AND e.notification_claimed_at IS NOT NULL
   AND c.escalation_level=(e.new_slot->>'escalation_level')::smallint
   AND num_nonnulls(u.id,a.id)=1 AND public.trainer_escalation_case_eligible(c.id);
$$;

CREATE FUNCTION public.claim_trainer_escalation_notification(p_event_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE e public.trainer_reallocation_event; c public.trainer_reallocation;
BEGIN
 PERFORM pg_advisory_xact_lock(730093001);
 SELECT * INTO e FROM public.trainer_reallocation_event WHERE id=p_event_id FOR UPDATE;
 IF NOT FOUND OR e.status<>'escalated' OR e.notification_claimed_at IS NOT NULL THEN RETURN NULL; END IF;
 SELECT * INTO c FROM public.trainer_reallocation WHERE id=e.reallocation_id FOR SHARE;
 IF c.escalation_level IS DISTINCT FROM (e.new_slot->>'escalation_level')::smallint
   OR NOT public.trainer_escalation_case_eligible(c.id) THEN
  UPDATE public.trainer_reallocation_event SET notification_claimed_at=clock_timestamp(),
    notifications='{"whatsapp":"skipped","in_app":"skipped"}',notification_errors='{"reason":"Case no longer eligible or level superseded"}' WHERE id=e.id;
  RETURN NULL;
 END IF;
 UPDATE public.trainer_reallocation_event SET notification_claimed_at=clock_timestamp(),
   notifications='{"whatsapp":"sending","in_app":"sending"}' WHERE id=e.id RETURNING * INTO e;
 RETURN to_jsonb(e);
END $$;

-- pg_cron performs SQL timing work; pg_net's HTTP is dispatched AFTER COMMIT.
-- The delivery worker uses the EXISTING service-role credential stored only in
-- Vault, never in readable app_settings, cron.command, SQL arguments or logs.
CREATE FUNCTION public.run_trainer_escalation_job() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb; cfg jsonb; request_id bigint;
BEGIN
 result:=public.advance_trainer_escalations();
 IF result->>'status'<>'ok' THEN RETURN result; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.trainer_reallocation_event WHERE status='escalated' AND notification_claimed_at IS NULL) THEN
  RETURN result||jsonb_build_object('notification_dispatch','empty');
 END IF;
 BEGIN
  IF to_regclass('vault.decrypted_secrets') IS NULL OR to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') IS NULL THEN
   RETURN result||jsonb_build_object('notification_dispatch','unconfigured');
  END IF;
  EXECUTE 'SELECT decrypted_secret::jsonb FROM vault.decrypted_secrets WHERE name=$1'
    INTO cfg USING 'trainer_coverage_escalation_dispatch';
  IF cfg IS NULL OR coalesce(cfg->>'url','')='' OR coalesce(cfg->>'service_role_key','')='' THEN
   RETURN result||jsonb_build_object('notification_dispatch','unconfigured');
  END IF;
  EXECUTE 'SELECT net.http_post(url:=$1,headers:=$2,body:=$3,timeout_milliseconds:=30000)'
    INTO request_id USING cfg->>'url',jsonb_build_object('Content-Type','application/json',
      'Authorization','Bearer '||(cfg->>'service_role_key'),'X-Trainer-Escalation-Job','1'),
      '{"action":"dispatchEscalationNotifications"}'::jsonb;
  RETURN result||jsonb_build_object('notification_dispatch','queued','request_id',request_id);
 EXCEPTION WHEN OTHERS THEN
  -- Failure to request notifications NEVER undoes a committed level change.
  RETURN result||jsonb_build_object('notification_dispatch','failed','dispatch_sqlstate',SQLSTATE);
 END;
END $$;

REVOKE ALL ON FUNCTION public.trainer_escalation_policy(),public.trainer_escalation_case_eligible(uuid),
 public.advance_trainer_escalations(timestamptz,integer),public.trainer_escalation_notification_context(uuid),
 public.claim_trainer_escalation_notification(uuid),public.run_trainer_escalation_job() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.advance_trainer_escalations(timestamptz,integer),
 public.trainer_escalation_notification_context(uuid),public.claim_trainer_escalation_notification(uuid),
 public.run_trainer_escalation_job() TO service_role;

CREATE EXTENSION IF NOT EXISTS pg_cron;
DO $$ DECLARE jid bigint; BEGIN
 IF EXISTS(SELECT 1 FROM cron.job WHERE jobname='trainer-coverage-escalation') THEN
  RAISE EXCEPTION 'Existing escalation cron needs explicit review';
 END IF;
 jid:=cron.schedule('trainer-coverage-escalation','* * * * *','SELECT public.run_trainer_escalation_job();');
 PERFORM cron.alter_job(jid,active:=false);
END $$;
NOTIFY pgrst,'reload schema';
