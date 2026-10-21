-- Local/manual installation. One canonical read projection; no new tables,
-- case creation, notifications, assignment or background jobs.
-- Defaults live ONLY in app_settings, never in runtime fallback expressions.
INSERT INTO public.app_settings(key,value,description)
VALUES ('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}',
 'Phase 1 trainer coverage risk, inactivity, SLA and incident/search policy')
ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value||coalesce(app_settings.value,'{}'::jsonb)||
 jsonb_build_object('reschedule_search_window_days',coalesce(app_settings.value->'reschedule_search_window_days',app_settings.value->'reschedule_window_days',EXCLUDED.value->'reschedule_search_window_days'));

CREATE FUNCTION public.trainer_coverage_policy() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE policy jsonb; setting text;
BEGIN
 SELECT value INTO policy FROM public.app_settings WHERE key='trainer_coverage';
 FOREACH setting IN ARRAY ARRAY['stuck_risk_window_hours','stuck_no_class_threshold_days','reallocation_sla_hours','reschedule_search_window_days','repeated_reschedule_trigger','trainer_caused_miss_trigger'] LOOP
  IF jsonb_typeof(policy->setting) IS DISTINCT FROM 'number' OR (policy->>setting)::numeric<=0 THEN
   RAISE EXCEPTION 'Trainer coverage app_settings missing or invalid: %',setting;
  END IF;
 END LOOP;
 FOREACH setting IN ARRAY ARRAY['reschedule_search_window_days','repeated_reschedule_trigger','trainer_caused_miss_trigger'] LOOP
  IF (policy->>setting)::numeric<>trunc((policy->>setting)::numeric) THEN
   RAISE EXCEPTION 'Trainer coverage setting must be a positive integer: %',setting;
  END IF;
 END LOOP;
 RETURN policy;
END $$;

-- Extend the existing case metadata helper: this is the ONLY SLA calculation.
-- Opening time is immutable case.created_at, never a polling/update timestamp.
-- Whole-function replace, but only after verifying the installed body is
-- EXACTLY the "removed SLA" shape left by 20261019090000 - the same
-- inspect-before-replace discipline every other patch in this feature uses.
DO $guard$
DECLARE definition text; owner_name text; needle text := $body$
 SELECT coalesce(jsonb_agg(c||jsonb_build_object('no_replacement',coalesce(
   c->>'status'='no_replacement' OR (c->>'status' IN ('rejected','expired') AND c->>'escalation_reason' LIKE 'no_replacement:%'),false))
   ORDER BY (c->>'created_at')::timestamptz),'[]')
 FROM jsonb_array_elements(coalesce(p_cases,'[]')) c;
$body$;
BEGIN
 SELECT pg_get_functiondef(p.oid),pg_get_userbyid(p.proowner) INTO definition,owner_name
 FROM pg_proc p WHERE p.oid=to_regprocedure('public.trainer_coverage_case_status(jsonb)') AND p.prosecdef;
 IF definition IS NULL OR owner_name NOT IN ('postgres','supabase_admin')
   OR (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN
  RAISE EXCEPTION 'Unexpected trainer_coverage_case_status body; inspect installed function before adding SLA fields';
 END IF;
END $guard$;
CREATE OR REPLACE FUNCTION public.trainer_coverage_case_status(p_cases jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 WITH policy AS MATERIALIZED (SELECT public.trainer_coverage_policy() AS value), entries AS (
  SELECT c,(c->>'created_at')::timestamptz AS opened,
   c->>'status' IN ('pending','awaiting_acceptance','no_replacement','rejected','expired') AS unresolved
  FROM jsonb_array_elements(coalesce(p_cases,'[]')) c
 ), deadlines AS (
  SELECT *,opened+(SELECT (value->>'reallocation_sla_hours')::numeric FROM policy)*interval '1 hour' AS due FROM entries
 )
 SELECT coalesce(jsonb_agg(c||jsonb_build_object(
  'no_replacement',coalesce(c->>'status'='no_replacement' OR (c->>'status' IN ('rejected','expired') AND c->>'escalation_reason' LIKE 'no_replacement:%'),false),
  'opened_at',opened,'sla_deadline',CASE WHEN unresolved THEN due END,
  'open_seconds',CASE WHEN unresolved THEN greatest(0,extract(epoch FROM now()-opened)) ELSE 0 END,
  'overdue_seconds',CASE WHEN unresolved THEN greatest(0,extract(epoch FROM now()-due)) ELSE 0 END,
  'sla_breached',coalesce(unresolved AND now()>due,false)) ORDER BY opened),'[]') FROM deadlines;
$$;

-- All six conditions are evaluated here at class/case level, then aggregated.
-- Existing payment, status, attribution, reactivation and case records remain
-- authoritative. A read cannot create, update, resolve or duplicate a case.
CREATE FUNCTION public.trainer_coverage_stuck(p_instructor_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 WITH policy AS MATERIALIZED (SELECT public.trainer_coverage_policy() AS value),
 source AS MATERIALIZED (
  SELECT i.*,public.trainer_coverage_unavailable(i.status,i.enabled) AS unavailable,
   public.trainer_coverage_reactivated_at(i.id_instructor) AS reactivated_at
  FROM public."Instructor" i WHERE i.id_instructor=p_instructor_id
 ), relevant AS MATERIALIZED (
  SELECT s.*,public.phase0_schedule_enrollment(s) AS actual_enrollment,
   (s.date+s.start_time) AT TIME ZONE 'Asia/Kolkata' AS starts,
   (s.date+s.end_time) AT TIME ZONE 'Asia/Kolkata' AS finishes,
   public.trainer_coverage_payment_eligible(s) AS payment_eligible
  FROM public."Schedule" s WHERE s.instructor_id=p_instructor_id
   OR s.id IN (SELECT schedule_id FROM public.trainer_reallocation WHERE previous_instructor_id=p_instructor_id)
 ), profiles AS MATERIALIZED (
  SELECT l.id,public.trainer_coverage_learner(l.id) AS profile FROM public."Learner" l
  WHERE l.enabled IS DISTINCT FROM false AND l.id IN (
   SELECT learner_id FROM relevant UNION SELECT learner_id FROM public.trainer_reallocation WHERE previous_instructor_id=p_instructor_id
  )
 ), live AS MATERIALIZED (
  SELECT s.* FROM relevant s JOIN profiles p ON p.id=s.learner_id
  WHERE s.payment_eligible AND s."isTentative" IS DISTINCT FROM true AND s.ended_at IS NULL
   AND s.status IN ('booked','reschedule_requested','ongoing','in_progress','cancelled')
 ), latest_assignments AS MATERIALIZED (
  -- Select the latest actual assignment FIRST, before filtering status/payment.
  -- Otherwise an old unavailable trainer can win over a newer active trainer.
  SELECT p.profile,last_class.*,
   (SELECT max(coalesce(c.ended_at,(c.date+c.end_time) AT TIME ZONE 'Asia/Kolkata'))
    FROM public."Schedule" c WHERE c.learner_id=p.id AND c.status='completed' AND c."isTentative" IS DISTINCT FROM true) AS last_completed_at
  FROM profiles p JOIN LATERAL (
   SELECT s.* FROM public."Schedule" s
   WHERE s.learner_id=p.id AND s.instructor_id IS NOT NULL AND s."isTentative" IS DISTINCT FROM true
    AND s.status NOT IN ('hold','topup')
   ORDER BY greatest(s.created_at,s.reassigned_at,
    (SELECT max(e.occurred_at) FROM public.schedule_change_event e WHERE e.schedule_id=s.id AND e.event_kind IN ('reassignment','reassignment_reschedule')))
    DESC,s.date DESC,s.id DESC LIMIT 1
  ) last_class ON true
 ), unscheduled AS MATERIALIZED (
  SELECT a.* FROM latest_assignments a CROSS JOIN source original
  WHERE a.instructor_id=p_instructor_id AND original.unavailable
   AND (a.profile->>'remaining_classes')::numeric>0
   AND public.trainer_coverage_payment_eligible(jsonb_populate_record(NULL::public."Schedule",to_jsonb(a)))
   AND NOT EXISTS(SELECT 1 FROM public."Schedule" future WHERE future.learner_id=a.learner_id
    AND future."isTentative" IS DISTINCT FROM true AND future.ended_at IS NULL
    AND future.status IN ('booked','reschedule_requested','ongoing','in_progress')
    AND ((future.date+future.start_time) AT TIME ZONE 'Asia/Kolkata'>now() OR future.started_at IS NOT NULL))
   -- If the remaining planned work is wholly held for payment, this is payment
   -- follow-up, not an unscheduled trainer incident. Reuse the class predicate.
   AND NOT (EXISTS(SELECT 1 FROM public."Schedule" pending WHERE pending.learner_id=a.learner_id
      AND pending.status IN ('paused','pending_payment'))
    AND NOT EXISTS(SELECT 1 FROM public."Schedule" eligible WHERE eligible.learner_id=a.learner_id
      AND eligible.status NOT IN ('completed','paused','pending_payment','hold') AND eligible."isTentative" IS DISTINCT FROM true
      AND public.trainer_coverage_payment_eligible(eligible)))
 ), case_records AS MATERIALIZED (
  SELECT c.*,s.id AS anchor_schedule_id,s.instructor_id AS current_instructor_id,
   CASE WHEN c.schedule_id IS NOT NULL THEN s.date END AS date,
   CASE WHEN c.schedule_id IS NOT NULL THEN s.start_time END AS start_time,
   CASE WHEN c.schedule_id IS NOT NULL THEN s.end_time END AS end_time,
   s.status AS class_status,i.name AS current_instructor_name
  FROM public.trainer_reallocation c JOIN LATERAL (
   SELECT id,learner_id,instructor_id,actual_enrollment,date,start_time,end_time,status FROM live WHERE id=c.schedule_id
   UNION ALL
   SELECT id,learner_id,instructor_id,public.phase0_schedule_enrollment(jsonb_populate_record(NULL::public."Schedule",to_jsonb(a))),date,start_time,end_time,status
    FROM unscheduled a WHERE c.schedule_id IS NULL AND a.learner_id=c.learner_id
  ) s ON s.learner_id=c.learner_id
  JOIN public."Instructor" i ON i.id_instructor=s.instructor_id CROSS JOIN source original
  WHERE c.previous_instructor_id=p_instructor_id
   AND c.status IN ('pending','awaiting_acceptance','no_replacement','rejected','expired')
   AND (c.enrollment_id IS NULL OR c.enrollment_id=s.actual_enrollment)
   AND (s.instructor_id=c.previous_instructor_id OR
     (s.instructor_id=c.replacement_instructor_id AND c.status IN ('awaiting_acceptance','rejected','expired')))
   AND (original.unavailable OR (c.created_at>original.reactivated_at AND (
    EXISTS(SELECT 1 FROM jsonb_array_elements(public.trainer_coverage_signals(p_instructor_id)) signal WHERE signal->>'learner_id'=c.learner_id::text)
    OR EXISTS(SELECT 1 FROM public.instructor_leave_request leave_row WHERE leave_row.instructor_id=p_instructor_id AND leave_row.status='approved'
     AND s.date BETWEEN leave_row.from_date AND leave_row.to_date
     AND (leave_row.all_day OR (leave_row.start_time<s.end_time AND s.start_time<leave_row.end_time)))
   )))
   AND NOT EXISTS(SELECT 1 FROM public.trainer_reallocation_event completed
    WHERE completed.reallocation_id=c.id AND completed.status IN ('reallocated','resolved')
     AND completed.created_at>=c.created_at AND completed.new_instructor_id=s.instructor_id
     AND completed.new_instructor_id<>c.previous_instructor_id)
 ), cases AS MATERIALIZED (
  SELECT item FROM jsonb_array_elements(public.trainer_coverage_case_status(
   (SELECT coalesce(jsonb_agg(to_jsonb(c)),'[]') FROM case_records c))) item
 ), evidence AS (
  SELECT s.learner_id,'A' AS condition,s.id AS schedule_id,NULL::uuid AS case_id,NULL::timestamptz AS last_completed_at
  FROM live s CROSS JOIN source original CROSS JOIN policy
  WHERE original.unavailable AND s.instructor_id=p_instructor_id
   AND s.status IN ('booked','reschedule_requested','ongoing','in_progress')
   AND s.starts<=now()+(policy.value->>'stuck_risk_window_hours')::numeric*interval '1 hour'
   AND (s.starts>now() OR (s.started_at IS NOT NULL AND s.finishes>now()))
  UNION ALL
  SELECT s.learner_id,'B',s.id,NULL::uuid,NULL::timestamptz FROM live s CROSS JOIN source original
  WHERE original.unavailable AND s.instructor_id=p_instructor_id AND s.status='cancelled'
   AND EXISTS(SELECT 1 FROM public.schedule_change_event e JOIN public.cancel_reasons reason ON reason.id=e.reason_id
    WHERE e.schedule_id=s.id AND e.learner_id=s.learner_id AND e.previous_instructor_id=p_instructor_id
     AND e.previous_schedule->>'learner_id'=s.learner_id::text AND e.previous_schedule->>'instructor_id'=p_instructor_id::text
     AND e.new_schedule->>'status'='cancelled' AND e.occurred_at>original.reactivated_at
     AND (reason.code='trainer_unavailable' OR (e.responsible_party='instructor' AND e.responsible_instructor_id=p_instructor_id)))
   AND NOT EXISTS(SELECT 1 FROM public.trainer_reallocation done WHERE done.schedule_id=s.id AND done.status IN ('resolved','reallocated'))
   AND NOT EXISTS(SELECT 1 FROM public."Schedule" replacement WHERE replacement.id<>s.id
    AND replacement.learner_id=s.learner_id AND replacement.lesson_id=s.lesson_id
    AND public.phase0_schedule_enrollment(replacement)=s.actual_enrollment
    AND replacement.status IN ('booked','reschedule_requested','ongoing','in_progress','completed')
    AND replacement."isTentative" IS DISTINCT FROM true AND public.trainer_coverage_payment_eligible(replacement))
  UNION ALL
  SELECT learner_id,'C',id,NULL::uuid,last_completed_at FROM unscheduled
  UNION ALL
  SELECT learner_id,'D',id,NULL::uuid,last_completed_at FROM unscheduled CROSS JOIN policy
   WHERE last_completed_at<now()-(policy.value->>'stuck_no_class_threshold_days')::numeric*interval '1 day'
  UNION ALL
  SELECT (item->>'learner_id')::uuid,'E',(item->>'anchor_schedule_id')::bigint,(item->>'id')::uuid,NULL::timestamptz FROM cases WHERE (item->>'sla_breached')::boolean
  UNION ALL
  SELECT (item->>'learner_id')::uuid,'F',(item->>'anchor_schedule_id')::bigint,(item->>'id')::uuid,NULL::timestamptz FROM cases
   WHERE item->>'status'='rejected' OR EXISTS(SELECT 1 FROM public.trainer_reallocation_event rejected
    WHERE rejected.reallocation_id=(item->>'id')::uuid AND rejected.status='rejected' AND rejected.created_at>=(item->>'created_at')::timestamptz)
 ), details AS (
  SELECT e.*,jsonb_build_object('condition',e.condition,'case_id',e.case_id,'last_completed_at',e.last_completed_at,
   'class_role',CASE WHEN e.condition IN ('C','D') THEN 'last_assignment' ELSE 'affected_class' END,
   'schedule',jsonb_build_object('id',s.id,'date',s.date,'start_time',s.start_time,'end_time',s.end_time,'status',s.status,
    'instructor_id',s.instructor_id,'instructor_name',i.name)) AS reason
  FROM evidence e JOIN public."Schedule" s ON s.id=e.schedule_id LEFT JOIN public."Instructor" i ON i.id_instructor=s.instructor_id
 ), grouped AS (
  SELECT d.learner_id,jsonb_agg(d.reason ORDER BY d.condition,d.schedule_id,d.case_id) AS reasons FROM details d GROUP BY d.learner_id
 )
 SELECT jsonb_build_object('evaluated_at',now(),'policy',(SELECT value FROM policy),
  'learners',coalesce((SELECT jsonb_agg(jsonb_build_object('learner',p.profile,'reasons',g.reasons) ORDER BY p.profile->>'name',g.learner_id)
   FROM grouped g JOIN profiles p ON p.id=g.learner_id),'[]'),
  'cases',coalesce((SELECT jsonb_agg(item||jsonb_build_object(
   'learner_name',(SELECT profile->>'name' FROM profiles WHERE id=(item->>'learner_id')::uuid),
   'original_instructor_name',(SELECT name FROM source)) ORDER BY item->>'sla_deadline',item->>'id') FROM cases),'[]'));
$$;

REVOKE ALL ON FUNCTION public.trainer_coverage_policy(),public.trainer_coverage_stuck(uuid),public.trainer_coverage_case_status(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.trainer_coverage_policy(),public.trainer_coverage_stuck(uuid),public.trainer_coverage_case_status(jsonb) TO postgres,supabase_admin;

-- Extend existing RPCs in place; keep owner, ACLs, volatility and signatures.
DO $patch$
DECLARE signature text; definition text; needle text; replacement text;
BEGIN
 FOR signature,needle,replacement IN SELECT * FROM (VALUES
  ('public.get_trainer_coverage(uuid)',
   $n$'cases',public.trainer_coverage_case_status(payload->'cases')$n$,
   $r$'cases',public.trainer_coverage_case_status(payload->'cases'),'stuck',public.trainer_coverage_stuck(p_instructor_id)$r$),
  ('public.get_trainer_reallocation_context(bigint,date)',
   $n$RETURN jsonb_build_object('context',payload,'fingerprint',md5(payload::text));$n$,
   $r$payload:=payload||jsonb_build_object('coverage_config',coalesce(payload->'coverage_config','{}')||public.trainer_coverage_policy());
 RETURN jsonb_build_object('context',payload,'fingerprint',md5(payload::text));$r$),
  ('public.trainer_coverage_signals(uuid)',
   $n$reschedule_count>=3 OR trainer_missed_count>=1$n$,
   $r$reschedule_count>=(public.trainer_coverage_policy()->>'repeated_reschedule_trigger')::numeric OR trainer_missed_count>=(public.trainer_coverage_policy()->>'trainer_caused_miss_trigger')::numeric$r$)
 ) edits(signature,old_text,new_text) LOOP
  SELECT pg_get_functiondef(p.oid) INTO definition FROM pg_proc p WHERE p.oid=to_regprocedure(signature)
   AND p.prosecdef AND pg_get_userbyid(p.proowner) IN ('postgres','supabase_admin');
  IF definition IS NULL OR (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN
   RAISE EXCEPTION 'Unknown Phase 1 boundary in %; inspect before installation',signature;
  END IF;
  EXECUTE replace(definition,needle,replacement);
 END LOOP;
END $patch$;
NOTIFY pgrst,'reload schema';
