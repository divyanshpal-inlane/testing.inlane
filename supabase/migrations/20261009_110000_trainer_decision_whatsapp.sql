-- LOCAL-only development application. Reuse the decision row as notification
-- identity; no assignment/class updates, provider calls, webhook or cron.
BEGIN;
ALTER TABLE public.trainer_reallocation_decision
  ADD COLUMN leave_start_date date,
  ADD COLUMN leave_end_date date,
  ADD COLUMN notification_claim_token uuid,
  ADD COLUMN notification_claimed_at timestamptz,
  ADD COLUMN notified_at timestamptz,
  ADD COLUMN notification_error text;
ALTER TABLE public.trainer_reallocation_decision DROP CONSTRAINT trainer_reallocation_decision_notification_status_check;
ALTER TABLE public.trainer_reallocation_decision ADD CONSTRAINT trainer_reallocation_decision_notification_status_check
  CHECK(notification_status IN ('awaiting_template','ready','missing_leave_dates','sending','sent','delivery_unknown','not_needed'));
ALTER TABLE public.trainer_reallocation_decision ADD CONSTRAINT trainer_decision_leave_dates_check
  CHECK((leave_start_date IS NULL AND leave_end_date IS NULL) OR
    (leave_start_date IS NOT NULL AND leave_end_date IS NOT NULL AND leave_start_date<=leave_end_date));
ALTER TABLE public.trainer_reallocation_decision ALTER COLUMN notification_status SET DEFAULT 'ready';
UPDATE public.trainer_reallocation_decision SET notification_status=CASE
  WHEN availability_kind='temporary' AND state='PENDING_RESPONSE' AND closed_at IS NULL THEN 'ready' ELSE 'not_needed' END
  WHERE notification_status='awaiting_template';

-- Do not expose an internal send claim through existing RPC projections or
-- direct authenticated SELECT. Their decision/state/ownership logic is reused.
DO $$ DECLARE signature text; definition text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['public.prepare_trainer_decision(uuid,uuid)','public.respond_trainer_decision(uuid,text)','public.get_my_trainer_decisions()','public.get_trainer_decision_search_permission(bigint)','public.close_trainer_decision_episode()'] LOOP
    definition:=pg_get_functiondef(signature::regprocedure);
    definition:=replace(definition,'to_jsonb(decision)','(to_jsonb(decision)-''notification_claim_token'')');
    definition:=replace(definition,'to_jsonb(d)','(to_jsonb(d)-''notification_claim_token'')');
    definition:=replace(definition,'''awaiting_template''','''not_needed''');
    IF signature='public.prepare_trainer_decision(uuid,uuid)' THEN
      definition:=replace(definition,'response_deadline,requested_by)','response_deadline,requested_by,notification_status)');
      definition:=replace(definition,'interval ''48 hours'' END,auth.uid())','interval ''48 hours'' END,auth.uid(),CASE WHEN kind=''permanent'' THEN ''not_needed'' ELSE ''ready'' END)');
    END IF;
    EXECUTE definition;
  END LOOP;
END $$;
REVOKE SELECT ON public.trainer_reallocation_decision FROM authenticated;
GRANT SELECT(id,learner_id,instructor_id,state,availability_kind,affected_schedule_ids,requested_at,response_deadline,responded_at,
  notification_status,requested_by,updated_at,closed_at,leave_start_date,leave_end_date,notification_claimed_at,notified_at,notification_error)
  ON public.trainer_reallocation_decision TO authenticated;

-- On Break has no intrinsic date range. Operations may supply the real range;
-- approved leave dates are otherwise derived during the atomic notification claim.
CREATE FUNCTION public.set_trainer_decision_leave_dates(p_id uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE d trainer_reallocation_decision; source "Instructor";
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(can_reallocate_trainers(),false) THEN RAISE EXCEPTION 'Admin/Support access required' USING ERRCODE='42501'; END IF;
  SELECT i.* INTO source FROM "Instructor" i JOIN trainer_reallocation_decision x ON x.instructor_id=i.id_instructor WHERE x.id=p_id FOR SHARE OF i;
  SELECT * INTO d FROM trainer_reallocation_decision WHERE id=p_id FOR UPDATE;
  IF NOT FOUND OR source.status IS DISTINCT FROM 'on_break' OR d.availability_kind<>'temporary' OR d.state<>'PENDING_RESPONSE' OR d.closed_at IS NOT NULL THEN RAISE EXCEPTION 'Only pending On Break decisions accept Operations dates'; END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from>p_to OR p_to<(now() AT TIME ZONE 'Asia/Kolkata')::date THEN RAISE EXCEPTION 'Enter a valid, current leave date range'; END IF;
  IF d.notification_status IN ('sending','sent','delivery_unknown') THEN RAISE EXCEPTION 'A dispatched decision request cannot be changed or resent'; END IF;
  UPDATE trainer_reallocation_decision SET leave_start_date=p_from,leave_end_date=p_to,notification_status='ready',notification_error=NULL,updated_at=now()
    WHERE id=p_id RETURNING * INTO d;
  RETURN to_jsonb(d)-'notification_claim_token';
END;
$$;

CREATE FUNCTION public.claim_trainer_decision_notification(p_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE d trainer_reallocation_decision; source "Instructor"; first_date date; last_date date;
BEGIN
  SELECT i.* INTO source FROM "Instructor" i JOIN trainer_reallocation_decision x ON x.instructor_id=i.id_instructor WHERE x.id=p_id FOR SHARE OF i;
  SELECT * INTO d FROM trainer_reallocation_decision WHERE id=p_id FOR UPDATE;
  IF NOT FOUND OR d.closed_at IS NOT NULL OR d.state<>'PENDING_RESPONSE' OR d.availability_kind<>'temporary'
    OR source.status='inactive' OR (coalesce(source.status,'') NOT IN ('active','on_break','inactive') AND source.enabled=false)
    OR d.notification_status NOT IN ('awaiting_template','ready','missing_leave_dates')
    OR NOT EXISTS(SELECT 1 FROM trainer_decision_affected_schedules(d.instructor_id,d.learner_id)) THEN RETURN NULL; END IF;
  IF source.status='on_break' AND d.leave_start_date IS NOT NULL THEN
    first_date:=d.leave_start_date; last_date:=d.leave_end_date;
  ELSE
    SELECT r.from_date,r.to_date INTO first_date,last_date FROM instructor_leave_request r JOIN "Schedule" s
      ON s.instructor_id=r.instructor_id AND s.learner_id=d.learner_id AND s.id=ANY(d.affected_schedule_ids)
      WHERE r.instructor_id=d.instructor_id AND r.status='approved' AND s.date BETWEEN r.from_date AND r.to_date
        AND s.id IN (SELECT trainer_decision_affected_schedules(d.instructor_id,d.learner_id))
        AND (r.all_day=true OR (r.start_time<r.end_time AND r.start_time<s.end_time AND s.start_time<r.end_time))
      ORDER BY r.from_date,r.to_date,r.id LIMIT 1;
  END IF;
  IF first_date IS NULL OR last_date IS NULL OR first_date>last_date OR last_date<(now() AT TIME ZONE 'Asia/Kolkata')::date THEN
    UPDATE trainer_reallocation_decision SET notification_status='missing_leave_dates',notification_error='Actual leave start/end dates are required' WHERE id=p_id;
    RETURN jsonb_build_object('status','missing_leave_dates');
  END IF;
  UPDATE trainer_reallocation_decision SET leave_start_date=first_date,leave_end_date=last_date,
    notification_status='sending',notification_claim_token=gen_random_uuid(),notification_claimed_at=now(),notification_error=NULL
    WHERE id=p_id RETURNING * INTO d;
  RETURN jsonb_build_object('status','sending','claim_token',d.notification_claim_token);
END;
$$;

-- Revalidate immediately before the existing Heltar service sends. Contacts
-- never come from the browser and this RPC is service-only.
CREATE FUNCTION public.get_trainer_decision_notification_claim(p_id uuid,p_token uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT jsonb_build_object('learner_name',l.name,'learner_phone',l.phone,'instructor_name',i.name,
   'leave_start_date',d.leave_start_date,'leave_end_date',d.leave_end_date,'ref_id','trainer-decision-'||d.id::text)
 FROM trainer_reallocation_decision d JOIN "Learner" l ON l.id=d.learner_id JOIN "Instructor" i ON i.id_instructor=d.instructor_id
 WHERE d.id=p_id AND d.notification_claim_token=p_token AND d.notification_status='sending'
   AND d.state='PENDING_RESPONSE' AND d.availability_kind='temporary' AND d.closed_at IS NULL
   AND i.status IS DISTINCT FROM 'inactive' AND NOT(coalesce(i.status,'') NOT IN ('active','on_break','inactive') AND i.enabled=false)
   AND d.leave_start_date IS NOT NULL AND d.leave_end_date>=(now() AT TIME ZONE 'Asia/Kolkata')::date
   AND EXISTS(SELECT 1 FROM trainer_decision_affected_schedules(d.instructor_id,d.learner_id))
   AND (i.status='on_break' OR EXISTS(SELECT 1 FROM instructor_leave_request r
     WHERE r.instructor_id=i.id_instructor AND r.status='approved' AND r.from_date=d.leave_start_date AND r.to_date=d.leave_end_date));
$$;

CREATE FUNCTION public.finish_trainer_decision_notification(p_id uuid,p_token uuid,p_sent boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  UPDATE trainer_reallocation_decision SET notification_status=CASE WHEN p_sent THEN 'sent' ELSE 'delivery_unknown' END,
    notified_at=CASE WHEN p_sent THEN now() ELSE notified_at END,
    notification_error=CASE WHEN p_sent THEN NULL ELSE 'Delivery could not be confirmed. Check Heltar before attempting any resend.' END,
    updated_at=now()
    WHERE id=p_id AND notification_claim_token=p_token AND notification_status NOT IN ('sent','delivery_unknown');
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.set_trainer_decision_leave_dates(uuid,date,date),public.claim_trainer_decision_notification(uuid),
  public.get_trainer_decision_notification_claim(uuid,uuid),public.finish_trainer_decision_notification(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.set_trainer_decision_leave_dates(uuid,date,date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.claim_trainer_decision_notification(uuid),public.get_trainer_decision_notification_claim(uuid,uuid),public.finish_trainer_decision_notification(uuid,uuid,boolean) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
