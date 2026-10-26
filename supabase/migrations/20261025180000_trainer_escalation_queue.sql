-- Phase 3.4 READ ONLY projection. No case/account/config/job/notification writes.
SET LOCAL lock_timeout='10s';
DO $$ BEGIN
 IF to_regprocedure('public.trainer_escalation_policy()') IS NULL
 OR to_regprocedure('public.trainer_coverage_stuck(uuid)') IS NULL
 OR to_regclass('public.trainer_coverage_escalation_owners') IS NULL THEN
  RAISE EXCEPTION 'Phase 3.2/3.3 prerequisites required';
 END IF;
END $$;
CREATE FUNCTION public.trainer_coverage_escalation_queue(p_level text DEFAULT 'all',p_page integer DEFAULT 0,p_case uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE policy jsonb; result jsonb;
BEGIN
 IF p_level IS NULL OR p_level NOT IN ('all','general','l1','l2','l3') OR p_page IS NULL OR p_page NOT BETWEEN 0 AND 1000 THEN
  RAISE EXCEPTION 'Invalid escalation queue filter/page' USING ERRCODE='22023';
 END IF;
 policy:=public.trainer_escalation_policy();
 WITH candidates AS MATERIALIZED (
  SELECT c.* FROM public.trainer_reallocation c
  WHERE c.status IN ('pending','awaiting_acceptance','no_replacement','rejected','expired')
   AND (p_case IS NULL OR c.id=p_case)
   AND (p_level='all' OR (p_level='general' AND c.escalation_level IS NULL)
    OR (p_level='l1' AND c.escalation_level=1) OR (p_level='l2' AND c.escalation_level=2) OR (p_level='l3' AND c.escalation_level=3))
 ), sources AS MATERIALIZED (
  SELECT DISTINCT previous_instructor_id FROM candidates
 ), eligible AS MATERIALIZED (
  -- Same current eligibility as Phase 3.3, once per source instead of once per
  -- case. Includes payment, completion, reactivation and unscheduled semantics.
  SELECT entry FROM sources s CROSS JOIN LATERAL jsonb_array_elements(public.trainer_coverage_stuck(s.previous_instructor_id)->'cases') entry
 ), active AS (
  SELECT c.*,coalesce((e.entry->>'no_replacement')::boolean,false) no_replacement,
   CASE WHEN c.escalation_level=3 THEN NULL ELSE coalesce(c.escalation_level,0)+1 END next_level
  FROM candidates c JOIN eligible e ON e.entry->>'id'=c.id::text
 ), ordered AS MATERIALIZED (
  SELECT * FROM active ORDER BY coalesce(escalation_level,0) DESC,created_at,id LIMIT 26 OFFSET p_page*25
 ), rows AS (
  SELECT c.escalation_level,c.created_at,c.id,jsonb_build_object(
   'id',c.id,'learner_id',c.learner_id,'learner_name',l.name,
   'source_instructor_id',c.previous_instructor_id,'previous_trainer_name',i.name,
   'schedule_id',c.schedule_id,'class_date',s.date,'start_time',s.start_time,'end_time',s.end_time,
   'class_status',s.status,'level',c.escalation_level,
   'owner',jsonb_build_object('name',coalesce(u.name,a.name),'role',CASE c.escalation_level WHEN 1 THEN 'Support Lead' WHEN 2 THEN 'Operations Manager' WHEN 3 THEN 'Operations Head' ELSE 'Support Agent' END),
   'status',c.status,'unresolved',true,'no_replacement',c.no_replacement,
   'reason',coalesce(nullif(c.escalation_reason,''),c.reason),'created_at',c.created_at,
   'age_seconds',greatest(0,extract(epoch FROM (now()-c.created_at))),
   'escalated_to_level_at',c.escalated_to_level_at,'next_level',c.next_level,
   'next_due_at',deadline.at,'next_due_seconds',extract(epoch FROM (deadline.at-now()))
  ) payload
  FROM ordered c JOIN public."Learner" l ON l.id=c.learner_id
  JOIN public."Instructor" i ON i.id_instructor=c.previous_instructor_id
  LEFT JOIN public."Schedule" s ON s.id=c.schedule_id
  LEFT JOIN public.trainer_coverage_escalation_owners routing ON routing.escalation_level=c.escalation_level
  LEFT JOIN public."User" u ON u.id=routing.user_id
  LEFT JOIN public."Admin" a ON a.id=routing.admin_id
  CROSS JOIN LATERAL (SELECT CASE WHEN c.next_level IS NOT NULL THEN c.created_at+(policy->>('escalation_l'||c.next_level||'_total_hours'))::numeric*interval '1 hour' END AS at) deadline
 )
 SELECT jsonb_build_object('rows',coalesce((SELECT jsonb_agg(payload ORDER BY coalesce(escalation_level,0) DESC,created_at,id) FROM (SELECT * FROM rows ORDER BY coalesce(escalation_level,0) DESC,created_at,id LIMIT 25) page),'[]'),
  'page',p_page,'page_size',25,'level',p_level,'has_next',(SELECT count(*)>25 FROM ordered),'evaluated_at',now()) INTO result;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.trainer_coverage_escalation_queue(text,integer,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.trainer_coverage_escalation_queue(text,integer,uuid) TO service_role;
NOTIFY pgrst,'reload schema';
