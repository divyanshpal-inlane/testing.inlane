-- Extend EXISTING coverage cases and Phase 0 operations; no new tables,
-- tracking counters, matcher, worker, approval or notification dispatcher.
CREATE FUNCTION public.trainer_coverage_case_status(p_cases jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 WITH policy AS (
  SELECT CASE WHEN jsonb_typeof(value->'reallocation_sla_hours')='number'
    THEN nullif(greatest((value->>'reallocation_sla_hours')::double precision,0),0) END AS hours FROM public.app_settings WHERE key='trainer_coverage'
 ), rows AS (
  SELECT c,(c->>'created_at')::timestamptz AS opened,
    (c->>'status'='no_replacement' OR (c->>'status' IN ('rejected','expired') AND c->>'escalation_reason' LIKE 'no_replacement:%')) AS unresolved
  FROM jsonb_array_elements(coalesce(p_cases,'[]')) c
 )
 SELECT coalesce(jsonb_agg(c||jsonb_build_object('no_replacement',coalesce(unresolved,false),
   'sla_due_at',CASE WHEN unresolved THEN opened+(SELECT hours FROM policy)*interval '1 hour' END,
   'sla_breached',coalesce(unresolved AND now()>=opened+(SELECT hours FROM policy)*interval '1 hour',false)) ORDER BY opened),'[]') FROM rows;
$$;
REVOKE ALL ON FUNCTION public.trainer_coverage_case_status(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.trainer_coverage_case_status(jsonb) TO postgres,supabase_admin;
DO $patch$
DECLARE definition text; needle text:=$n$'detection_signals',public.trainer_coverage_signals(p_instructor_id))$n$;
BEGIN
 SELECT pg_get_functiondef(p.oid) INTO definition FROM pg_proc p WHERE p.oid=to_regprocedure('public.get_trainer_coverage(uuid)')
   AND p.prosecdef AND pg_get_userbyid(p.proowner) IN ('postgres','supabase_admin');
 IF definition IS NULL OR (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN RAISE EXCEPTION 'Inspect installed coverage boundary before applying operations metadata'; END IF;
 EXECUTE replace(definition,needle,$r$'detection_signals',public.trainer_coverage_signals(p_instructor_id),'cases',public.trainer_coverage_case_status(payload->'cases'),'coverage_config',(SELECT value FROM public.app_settings WHERE key='trainer_coverage'))$r$);
END $patch$;
-- Keep the assignment API/signature. New callers can append a justified note
-- after the catalog code; the same code and complete note reach Phase 0 audit.
DO $note$
DECLARE definition text; needle text:='code=p_reason OR display_name=p_reason';
BEGIN
 SELECT pg_get_functiondef(p.oid) INTO definition FROM pg_proc p WHERE p.oid=to_regprocedure('public.assign_trainer_slot(bigint,uuid,date,time without time zone,time without time zone,text,uuid,date,text)') AND p.prosecdef AND pg_get_userbyid(p.proowner) IN ('postgres','supabase_admin');
 IF definition IS NULL OR (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN RAISE EXCEPTION 'Inspect installed assignment reason boundary'; END IF;
 EXECUTE replace(definition,needle,$r$code=split_part(p_reason,E'\n',1) OR display_name=p_reason$r$);
END $note$;

-- Service-only: Edge verifies Support permission, affected scope and zero
-- eligible matches. The existing context fingerprint fences stale decisions.
CREATE FUNCTION public.mark_trainer_no_replacement(p_schedule_id bigint,p_fingerprint text,p_actor uuid,p_today date,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE s public."Schedule"; c public.trainer_reallocation; fresh jsonb; e uuid; fault text;
BEGIN
 IF p_actor IS NULL OR NOT EXISTS(SELECT 1 FROM auth.users WHERE id=p_actor) THEN RAISE EXCEPTION 'Known actor required'; END IF;
 IF p_reason IS NULL OR length(p_reason)>1000 THEN RAISE EXCEPTION 'Escalation reason required'; END IF;
 PERFORM pg_advisory_xact_lock(730093001);
 LOCK TABLE public."Instructor",public."Learner",public.instructor_service_zones,public.instructor_leave_request,public."Instructor Unavailability",public.enrollment,public."Courses",public."Lesson",public.payment,public.schedule_preferences,public.app_settings,public.trainer_reallocation,public.trainer_reallocation_event IN SHARE ROW EXCLUSIVE MODE;
 SELECT * INTO STRICT s FROM public."Schedule" WHERE id=p_schedule_id;
 IF p_today<>(now() AT TIME ZONE 'Asia/Kolkata')::date OR NOT public.phase0_payment_eligible(s) OR s."isTentative" IS TRUE OR s.started_at IS NOT NULL OR s.ended_at IS NOT NULL OR (s.date+s.start_time) AT TIME ZONE 'Asia/Kolkata'<=now() THEN RAISE EXCEPTION 'Class no longer eligible'; END IF;
 SELECT * INTO c FROM public.trainer_reallocation WHERE schedule_id=s.id AND status<>'resolved' FOR UPDATE;
 IF c.id IS NOT NULL AND c.previous_instructor_id=s.instructor_id AND (c.status='no_replacement' OR (c.status IN ('rejected','expired') AND c.escalation_reason LIKE 'no_replacement:%')) THEN
   RETURN jsonb_build_object('id',c.id,'status',c.status); -- Retry/poll: no writes, event spam or SLA reset.
 END IF;
 fresh:=public.get_trainer_reallocation_context(s.id,p_today);
 IF fresh->>'fingerprint' IS DISTINCT FROM p_fingerprint THEN RAISE EXCEPTION 'Availability changed. Refresh and retry.' USING ERRCODE='40001'; END IF;
 IF c.status='awaiting_acceptance' THEN RAISE EXCEPTION 'Existing assignment awaiting instructor confirmation'; END IF;
 fault:='no_replacement:'||p_reason;
 IF c.id IS NULL THEN
   INSERT INTO public.trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,schedule_id,previous_slot,status,reason,escalation_reason)
   VALUES(public.phase0_schedule_enrollment(s),s.learner_id,s.instructor_id,s.id,public.phase0_schedule_snapshot(s),'no_replacement','No eligible trainer at the required class slot',fault) RETURNING * INTO c;
 ELSE
   UPDATE public.trainer_reallocation SET status=CASE WHEN status IN ('rejected','expired') THEN status ELSE 'no_replacement' END,
     escalation_reason=fault,updated_at=now() WHERE id=c.id RETURNING * INTO c;
 END IF;
 INSERT INTO public.trainer_reallocation_event(reallocation_id,learner_id,previous_instructor_id,previous_slot,reason,status,actor_id,notifications)
 VALUES(c.id,s.learner_id,s.instructor_id,public.phase0_schedule_snapshot(s),fault,c.status,p_actor,'{"learner":"skipped","instructor":"skipped"}');
 RETURN jsonb_build_object('id',c.id,'status',c.status);
END $$;
REVOKE ALL ON FUNCTION public.mark_trainer_no_replacement(bigint,text,uuid,date,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.mark_trainer_no_replacement(bigint,text,uuid,date,text) TO service_role;

-- Existing manual Operations validation is the override path. This thin
-- transaction adds mandatory justification and synchronizes its EXISTING case
-- and event; it never reimplements availability, payment or overlap rules.
CREATE FUNCTION public.ops_override_trainer_coverage(p_schedule_id bigint,p_replacement_id uuid,p_expected jsonb,p_fingerprint text,p_note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE s public."Schedule"; target public."Schedule"; c public.trainer_reallocation; fresh jsonb; result jsonb; previous jsonb; assigned jsonb;
BEGIN
 IF NOT public.phase0_can_manage() THEN RAISE EXCEPTION 'Scheduling permission required' USING ERRCODE='42501'; END IF;
 IF p_note IS NULL OR length(btrim(p_note)) NOT BETWEEN 3 AND 500 THEN RAISE EXCEPTION 'A manual override reason is required'; END IF;
 IF p_replacement_id IS NULL THEN RAISE EXCEPTION 'Select a trainer'; END IF;
 PERFORM pg_advisory_xact_lock(730093001);
 LOCK TABLE public."Instructor",public."Learner",public.instructor_service_zones,public.instructor_leave_request,public."Instructor Unavailability",public.enrollment,public."Courses",public."Lesson",public.payment,public.schedule_preferences,public.app_settings,public.trainer_reallocation,public.trainer_reallocation_event IN SHARE ROW EXCLUSIVE MODE;
 SELECT * INTO STRICT s FROM public."Schedule" WHERE id=p_schedule_id FOR UPDATE;
 IF p_replacement_id=s.instructor_id THEN RAISE EXCEPTION 'Choose a replacement trainer'; END IF;
 SELECT * INTO c FROM public.trainer_reallocation WHERE schedule_id=s.id AND status<>'resolved' FOR UPDATE;
 IF c.id IS NULL OR c.previous_instructor_id<>s.instructor_id OR NOT(c.status='no_replacement' OR (c.status IN ('rejected','expired') AND c.escalation_reason LIKE 'no_replacement:%')) THEN RAISE EXCEPTION 'An open no-replacement escalation is required'; END IF;
 fresh:=public.get_trainer_reallocation_context(s.id,(now() AT TIME ZONE 'Asia/Kolkata')::date);
 IF fresh->>'fingerprint' IS DISTINCT FROM p_fingerprint THEN RAISE EXCEPTION 'Availability changed. Refresh and retry.' USING ERRCODE='40001'; END IF;
 previous:=public.phase0_schedule_snapshot(s)||jsonb_build_object('instructor_name',(SELECT name FROM public."Instructor" WHERE id_instructor=s.instructor_id));
 result:=public.ops_apply_schedule_changes(jsonb_build_array(jsonb_build_object('id',s.id,'instructor_id',p_replacement_id,'expected',p_expected)),'trainer_unavailable','operations',btrim(p_note),false);
 SELECT * INTO STRICT target FROM public."Schedule" WHERE id=s.id;
 assigned:=public.phase0_schedule_snapshot(target)||jsonb_build_object('instructor_name',(SELECT name FROM public."Instructor" WHERE id_instructor=target.instructor_id),'learner_name',(SELECT name FROM public."Learner" WHERE id=target.learner_id));
 UPDATE public.trainer_reallocation SET replacement_instructor_id=target.instructor_id,assigned_slot=assigned,previous_slot=previous,status='reallocated',reason=btrim(p_note),assigned_by=auth.uid(),acceptance_deadline=NULL,escalation_reason=NULL,updated_at=now() WHERE id=c.id;
 INSERT INTO public.trainer_reallocation_event(reallocation_id,learner_id,previous_instructor_id,new_instructor_id,previous_slot,new_slot,reason,status,actor_id,notifications)
 VALUES(c.id,target.learner_id,s.instructor_id,target.instructor_id,previous,assigned,btrim(p_note),'reallocated',auth.uid(),'{"learner":"skipped","instructor":"skipped"}');
 RETURN jsonb_build_object('id',c.id,'schedule_id',s.id,'status','reallocated','changes',result);
END $$;
REVOKE ALL ON FUNCTION public.ops_override_trainer_coverage(bigint,uuid,jsonb,text,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.ops_override_trainer_coverage(bigint,uuid,jsonb,text,text) TO authenticated;
NOTIFY pgrst, 'reload schema';
