-- Phase 3.3 delivery only. Do not change timing, case/event data, jobs,
-- ownership, accounts, log schema or ACLs. Keep the existing service-only RPC.
SET LOCAL lock_timeout='10s';
DO $guard$
DECLARE f record; expected text:=$known$
 SELECT jsonb_build_object('event_id',e.id,'case_id',c.id,'level',c.escalation_level,
   'queue_entered_at',c.created_at,'level_entered_at',c.escalated_to_level_at,
   'user_id',u.id,'admin_id',a.id,'name',coalesce(u.name,a.name),'phone',coalesce(u.phone,a.phone),'schedule_id',c.schedule_id)
 FROM public.trainer_reallocation_event e JOIN public.trainer_reallocation c ON c.id=e.reallocation_id
 LEFT JOIN public."User" u ON u.id=(e.new_slot->>'owner_user_id')::uuid
 LEFT JOIN public."Admin" a ON a.id=(e.new_slot->>'owner_admin_id')::uuid
 WHERE e.id=p_event_id AND e.status='escalated' AND e.notification_claimed_at IS NOT NULL
   AND c.escalation_level=(e.new_slot->>'escalation_level')::smallint
   AND num_nonnulls(u.id,a.id)=1 AND public.trainer_escalation_case_eligible(c.id);
$known$;
BEGIN
 SELECT prosrc,prosecdef,pg_get_userbyid(proowner) owner_name,proconfig INTO f
 FROM pg_proc WHERE oid=to_regprocedure('public.trainer_escalation_notification_context(uuid)');
 IF NOT FOUND OR NOT f.prosecdef OR f.owner_name NOT IN ('postgres','supabase_admin')
   OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']
   OR has_function_privilege('anon','public.trainer_escalation_notification_context(uuid)','EXECUTE')
   OR has_function_privilege('authenticated','public.trainer_escalation_notification_context(uuid)','EXECUTE')
   OR NOT has_function_privilege('service_role','public.trainer_escalation_notification_context(uuid)','EXECUTE')
   OR btrim(replace(f.prosrc,E'\r\n',E'\n'))<>btrim(expected) THEN
  RAISE EXCEPTION 'Unexpected escalation notification context; inspect before replacement';
 END IF;
END $guard$;

CREATE OR REPLACE FUNCTION public.trainer_escalation_notification_context(p_event_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT jsonb_build_object('event_id',e.id,'case_id',c.id,'level',c.escalation_level,
   'queue_entered_at',c.created_at,'level_entered_at',c.escalated_to_level_at,
   'user_id',u.id,'admin_id',a.id,'name',coalesce(u.name,a.name),
   'phone',coalesce(u.phone,a.phone),'schedule_id',c.schedule_id,
   'notification',jsonb_build_object(
     'version',1,'type','trainer_coverage_escalation',
     'title','Trainer coverage escalation','level',c.escalation_level,
     'learner',jsonb_build_object('id',l.id,'name',l.name),
     'affected_class',CASE WHEN s.id IS NOT NULL THEN jsonb_build_object(
       'id',s.id,'date',s.date,'start_time',s.start_time,'end_time',s.end_time,
       'timezone','Asia/Kolkata','status',s.status) ELSE NULL END,
     'previous_trainer',CASE WHEN previous.id_instructor IS NOT NULL THEN
       jsonb_build_object('id',previous.id_instructor,'name',previous.name) ELSE NULL END,
     'escalation_reason',coalesce(nullif(c.escalation_reason,''),c.reason),
     'case_id',c.id,'reference_id',c.id,'timestamp',e.created_at,
     'queue_entered_at',c.created_at,'level_entered_at',c.escalated_to_level_at,
     'required_action','Review this trainer coverage case and arrange a replacement or reschedule.'
   ))
 FROM public.trainer_reallocation_event e
 JOIN public.trainer_reallocation c ON c.id=e.reallocation_id
 -- One configured owner at the actual target level, not an admin/user list.
 -- A changed configuration makes old queued routing stale; do not send to the
 -- former owner or silently redirect an already-recorded transition.
 JOIN public.trainer_coverage_escalation_owners routing
   ON routing.escalation_level=c.escalation_level
   AND routing.user_id IS NOT DISTINCT FROM (e.new_slot->>'owner_user_id')::uuid
   AND routing.admin_id IS NOT DISTINCT FROM (e.new_slot->>'owner_admin_id')::uuid
 LEFT JOIN public."User" u ON u.id=routing.user_id
 LEFT JOIN public."Admin" a ON a.id=routing.admin_id
 JOIN public."Learner" l ON l.id=c.learner_id
 LEFT JOIN public."Schedule" s ON s.id=c.schedule_id
 LEFT JOIN public."Instructor" previous ON previous.id_instructor=e.previous_instructor_id
 WHERE e.id=p_event_id AND e.status='escalated' AND e.notification_claimed_at IS NOT NULL
   AND c.escalation_level=(e.new_slot->>'escalation_level')::smallint
   AND num_nonnulls(u.id,a.id)=1 AND public.trainer_escalation_case_eligible(c.id);
$$;
-- CREATE OR REPLACE retains function identity, owner and the service-only ACL.
NOTIFY pgrst,'reload schema';
