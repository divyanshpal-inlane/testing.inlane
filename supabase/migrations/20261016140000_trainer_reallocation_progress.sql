-- Read-only projection over existing Phase 0 audit and authoritative Schedule.
-- No workflow/status table, assignment, booking, learner approval or data repair.
CREATE INDEX phase0_reassignment_source_idx ON public.schedule_change_event(previous_instructor_id,schedule_id,occurred_at DESC,id DESC)
  WHERE event_kind IN ('reassignment','reassignment_reschedule');
CREATE FUNCTION public.get_trainer_reallocation_progress(p_instructor_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 WITH anchors AS (
   SELECT DISTINCT ON (ev.schedule_id) ev.*
   FROM schedule_change_event ev JOIN "Instructor" original ON original.id_instructor=ev.previous_instructor_id
   JOIN cancel_reasons reason ON reason.id=ev.reason_id
   WHERE ev.previous_instructor_id=p_instructor_id AND ev.event_kind IN ('reassignment','reassignment_reschedule')
     AND ev.previous_instructor_id IS DISTINCT FROM ev.new_instructor_id
     AND (original.status IN ('on_break','inactive') OR (coalesce(original.status,'') NOT IN ('active','on_break','inactive') AND original.enabled=false) OR ev.source='leave_replacement' OR reason.code='trainer_unavailable'
       OR EXISTS(SELECT 1 FROM instructor_leave_request leave_row WHERE leave_row.instructor_id=p_instructor_id AND leave_row.status='approved'
         AND (ev.previous_schedule->>'date')::date BETWEEN leave_row.from_date AND leave_row.to_date
         AND (leave_row.all_day OR (leave_row.start_time<(ev.previous_schedule->>'end_time')::time AND (ev.previous_schedule->>'start_time')::time<leave_row.end_time))))
   ORDER BY ev.schedule_id,ev.occurred_at DESC,ev.id DESC
 ), classes AS (
   SELECT s.learner_id,public.trainer_coverage_learner(s.learner_id) AS profile,
     jsonb_build_object('audit_id',anchor.id,'original_instructor_id',p_instructor_id,
       'learner_id',s.learner_id,'schedule_id',s.id,'new_instructor_id',latest.new_instructor_id,
       'new_instructor_name',coalesce(replacement.name,'Unnamed instructor'),'reassigned_at',latest.occurred_at,
       'awaiting_acceptance',EXISTS(SELECT 1 FROM trainer_reallocation r WHERE r.schedule_id=s.id
         AND r.replacement_instructor_id=s.instructor_id AND r.status IN ('awaiting_acceptance','rejected','expired')),
       'schedule',to_jsonb(s)-ARRAY['otp','otp_end']) AS evidence
   FROM anchors anchor
   JOIN "Schedule" s ON s.id=anchor.schedule_id AND s.learner_id=anchor.learner_id
   JOIN "Learner" l ON l.id=s.learner_id AND l.enabled IS DISTINCT FROM false
   JOIN LATERAL (
     SELECT ev.* FROM schedule_change_event ev WHERE ev.schedule_id=s.id
       AND ev.event_kind IN ('reassignment','reassignment_reschedule')
     ORDER BY ev.occurred_at DESC,ev.id DESC LIMIT 1
   ) latest ON latest.learner_id=s.learner_id AND latest.new_instructor_id=s.instructor_id
   JOIN "Instructor" replacement ON replacement.id_instructor=s.instructor_id
   WHERE s.instructor_id<>p_instructor_id AND public.phase0_payment_eligible(s)
 )
 SELECT jsonb_build_object(
   'coverage',public.get_trainer_coverage(p_instructor_id),
   'learners',coalesce((SELECT jsonb_agg(profile ORDER BY learner_id) FROM (SELECT DISTINCT ON (learner_id) learner_id,profile FROM classes ORDER BY learner_id) l),'[]'),
   'reassignments',coalesce((SELECT jsonb_agg(evidence ORDER BY (evidence->>'schedule_id')::bigint) FROM classes),'[]'));
$$;
REVOKE ALL ON FUNCTION public.get_trainer_reallocation_progress(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_trainer_reallocation_progress(uuid) TO service_role;
