-- New schedule requests do not move an existing class, so they must not need
-- a change reason, responsible party, note, or an active cancel_reasons row.
-- Reschedule/lesson10 requests retain their explicit reason and audit checks.
-- Apply AFTER the Phase 0 scheduling RPC prerequisites have been reconciled;
-- this is not a replacement for installing them on a rolled-back database.
-- No tables/columns/grants are removed; CREATE OR REPLACE preserves owner/ACL.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $prerequisites$
DECLARE target regprocedure := to_regprocedure('public.ops_fulfill_schedule_request(uuid,uuid,jsonb,text,text,text)');
BEGIN
 IF target IS NULL THEN
  RAISE EXCEPTION 'Install/reconcile the Phase 0 scheduling RPC prerequisites before this follow-up';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=target AND prosecdef
   AND pg_get_userbyid(proowner) IN ('postgres','supabase_admin')) THEN
  RAISE EXCEPTION 'Unexpected scheduling RPC security boundary; review ownership before applying';
 END IF;
END $prerequisites$;

CREATE OR REPLACE FUNCTION public.ops_fulfill_schedule_request(p_request_id uuid,p_course_id uuid,p_slots jsonb,p_reason_code text DEFAULT NULL,p_responsible_party text DEFAULT 'unknown',p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE req reschedule_requests; item jsonb; old_row "Schedule"; new_row "Schedule"; ids bigint[]; e enrollment; lesson uuid;
 changes jsonb:='[]'; result jsonb:='[]'; stored schedule_request_execution; fingerprint text; context text; prior_request text;
 supplied_fingerprint text; legacy_new_fingerprint text;
BEGIN
 IF NOT public.phase0_can_manage() THEN RAISE EXCEPTION 'Scheduling permission required' USING ERRCODE='42501'; END IF;
 IF jsonb_typeof(p_slots) IS DISTINCT FROM 'array' OR jsonb_array_length(p_slots) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid requested slots'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_slots) slot WHERE jsonb_typeof(slot) IS DISTINCT FROM 'object'
  OR nullif(slot->>'lesson_id','') IS NULL OR nullif(slot->>'instructor_id','') IS NULL OR nullif(slot->>'date','') IS NULL
  OR nullif(slot->>'start_time','') IS NULL OR nullif(slot->>'end_time','') IS NULL) THEN RAISE EXCEPTION 'Complete class identities and intervals required'; END IF;
 PERFORM pg_advisory_xact_lock(730093001);
 SELECT * INTO STRICT req FROM reschedule_requests WHERE id=p_request_id FOR UPDATE;
 -- Classify from the locked database request, never a browser-supplied type.
 IF req.type='new' THEN
  supplied_fingerprint:=md5(jsonb_build_object('slots',p_slots,'course_id',p_course_id,'reason',p_reason_code,'party',p_responsible_party,'note',p_note)::text);
  -- Retain safe retries of new bookings committed by the previous frontend,
  -- which sent this default reason even though it was not a reschedule.
  legacy_new_fingerprint:=md5(jsonb_build_object('slots',p_slots,'course_id',p_course_id,'reason','ops_reschedule','party','unknown','note',NULL)::text);
  p_reason_code:=NULL; p_responsible_party:='unknown'; p_note:=NULL;
 ELSIF req.type IN ('reschedule','lesson10') THEN
  IF NOT EXISTS(SELECT 1 FROM cancel_reasons WHERE code=p_reason_code AND active) THEN RAISE EXCEPTION 'Invalid/inactive change reason'; END IF;
  IF p_responsible_party IS NULL OR p_responsible_party NOT IN ('instructor','learner','operations','system','unknown') THEN RAISE EXCEPTION 'Invalid responsible party'; END IF;
 ELSE
  RAISE EXCEPTION 'Unsupported scheduling request type';
 END IF;
 fingerprint:=md5(jsonb_build_object('slots',p_slots,'course_id',p_course_id,'reason',p_reason_code,'party',p_responsible_party,'note',p_note)::text);
 SELECT * INTO stored FROM schedule_request_execution WHERE request_id=req.id;
 IF FOUND THEN
  IF stored.fingerprint<>fingerprint AND NOT (req.type='new' AND stored.fingerprint IN (supplied_fingerprint,legacy_new_fingerprint)) THEN
   RAISE EXCEPTION 'Request already committed with different slots' USING ERRCODE='40001';
  END IF;
  RETURN stored.result;
 END IF;
 IF req.status IS DISTINCT FROM 'pending' THEN RAISE EXCEPTION 'Request is not pending scheduling'; END IF;
 IF req.enrollment_id IS NOT NULL THEN
  SELECT * INTO e FROM enrollment WHERE id=req.enrollment_id AND learner_id=req.learner_id AND course_id IS NOT DISTINCT FROM p_course_id FOR SHARE;
 ELSE
  SELECT * INTO e FROM enrollment WHERE learner_id=req.learner_id AND course_id IS NOT DISTINCT FROM p_course_id
    AND (SELECT count(*) FROM enrollment WHERE learner_id=req.learner_id AND course_id IS NOT DISTINCT FROM p_course_id)=1 FOR SHARE;
 END IF;
 IF e.id IS NULL OR e.status IS DISTINCT FROM 'active' OR e.payment_status IS NULL OR e.payment_status NOT IN ('full_paid','half_paid') THEN RAISE EXCEPTION 'Request enrollment/payment is missing, ambiguous, or ineligible'; END IF;
 IF req.type IN ('reschedule','lesson10') THEN
  FOR item IN SELECT value FROM jsonb_array_elements(p_slots) LOOP
   IF NOT (item->>'lesson_id'=ANY(req.lesson_ids)) THEN RAISE EXCEPTION 'Lesson does not belong to this request'; END IF;
   IF item->>'lesson_id' ~ '^[0-9a-fA-F-]{36}$' THEN
    SELECT array_agg(s.id) INTO ids FROM "Schedule" s WHERE s.learner_id=req.learner_id AND s.lesson_id=(item->>'lesson_id')::uuid
      AND public.phase0_schedule_enrollment(s)=e.id AND (req.original_schedule_ids IS NULL OR s.id=ANY(req.original_schedule_ids))
      AND (req.original_schedule_ids IS NULL OR item->>'original_schedule_id' IS NULL OR s.id=(item->>'original_schedule_id')::bigint);
   ELSE
    -- Virtual text IDs are not cast to UUID. Prefer explicit original class IDs;
    -- an old request may resolve only when exactly ONE class can possibly match.
    SELECT array_agg(s.id) INTO ids FROM "Schedule" s WHERE s.learner_id=req.learner_id AND s.lesson_id IS NULL
      AND public.phase0_schedule_enrollment(s)=e.id AND (req.original_schedule_ids IS NULL OR s.id=ANY(req.original_schedule_ids));
    IF cardinality(ids)>1 THEN
     IF req.original_schedule_ids IS NULL OR item->>'original_schedule_id' IS NULL THEN RAISE EXCEPTION 'Virtual reschedule requires explicit original_schedule_ids'; END IF;
     SELECT array_agg(id) INTO ids FROM unnest(ids) id WHERE id=(item->>'original_schedule_id')::bigint;
    END IF;
   END IF;
   IF cardinality(ids)<>1 OR ids IS NULL THEN RAISE EXCEPTION 'Reschedule must resolve exactly one original class'; END IF;
   SELECT * INTO old_row FROM "Schedule" WHERE id=ids[1];
   IF ROW(coalesce((item->>'instructor_id')::uuid,old_row.instructor_id),(item->>'date')::date,(item->>'start_time')::time,(item->>'end_time')::time)
    IS NOT DISTINCT FROM ROW(old_row.instructor_id,old_row.date,old_row.start_time,old_row.end_time) THEN RAISE EXCEPTION 'Request class must actually move'; END IF;
   changes:=changes||jsonb_build_object('id',old_row.id,'instructor_id',item->>'instructor_id','date',item->>'date','start_time',item->>'start_time','end_time',item->>'end_time',
     'expected',public.phase0_schedule_snapshot(old_row));
  END LOOP;
  -- Do not complete a multi-lesson request when only one class was moved.
  IF EXISTS(SELECT 1 FROM unnest(req.lesson_ids) requested WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_slots) slot WHERE slot->>'lesson_id'=requested)) THEN RAISE EXCEPTION 'Fulfill every requested lesson atomically'; END IF;
  IF req.original_schedule_ids IS NOT NULL AND EXISTS(SELECT 1 FROM unnest(req.original_schedule_ids) requested_id WHERE NOT EXISTS(
    SELECT 1 FROM jsonb_array_elements(changes) change WHERE (change->>'id')::bigint=requested_id)) THEN RAISE EXCEPTION 'Fulfill every original class atomically'; END IF;
  prior_request:=current_setting('phase0.request_id',true);
  PERFORM set_config('phase0.request_id',req.id::text,true);
  result:=public.ops_apply_schedule_changes(changes,p_reason_code,p_responsible_party,p_note,false);
  PERFORM set_config('phase0.request_id',coalesce(prior_request,''),true);
  -- Events are emitted by the shared trigger in the SAME transaction.
  UPDATE schedule_change_event SET request_id=req.id,source='ops_request_fulfillment' WHERE id IN (
   SELECT ev.id FROM schedule_change_event ev JOIN jsonb_array_elements(result) s ON ev.schedule_id=(s->>'id')::bigint
     WHERE ev.occurred_at=now() AND ev.actor_id=auth.uid() AND ev.request_id IS NULL);
 ELSE
  context:=current_setting('phase0.change_context',true);
  FOR item IN SELECT value FROM jsonb_array_elements(p_slots) LOOP
   lesson:=CASE WHEN item->>'lesson_id' ~ '^[0-9a-fA-F-]{36}$' THEN (item->>'lesson_id')::uuid ELSE NULL END;
   IF lesson IS NOT NULL AND NOT EXISTS(SELECT 1 FROM "Lesson" WHERE id=lesson AND course_id=p_course_id) THEN RAISE EXCEPTION 'Lesson/course mismatch'; END IF;
   IF lesson IS NOT NULL AND EXISTS(SELECT 1 FROM "Schedule" s WHERE s.learner_id=req.learner_id AND s.lesson_id=lesson AND s.course_id IS NOT DISTINCT FROM p_course_id
    AND (public.phase0_schedule_enrollment(s)=e.id OR public.phase0_schedule_enrollment(s) IS NULL) AND public.schedule_blocks_instructor(s.status)) THEN RAISE EXCEPTION 'Lesson already scheduled; use a reschedule request'; END IF;
   new_row:=NULL; new_row.id:=-1; new_row.learner_id:=req.learner_id; new_row.course_id:=p_course_id; new_row.enrollment_id:=e.id;
   new_row.instructor_id:=(item->>'instructor_id')::uuid; new_row.date:=(item->>'date')::date; new_row.start_time:=(item->>'start_time')::time; new_row.end_time:=(item->>'end_time')::time;
   IF public.phase0_assignment_rejection(new_row,new_row.instructor_id,false) IS NOT NULL THEN RAISE EXCEPTION 'Requested instructor slot is unavailable'; END IF;
   INSERT INTO "Schedule"(learner_id,enrollment_id,course_id,lesson_id,instructor_id,date,start_time,end_time,status,enabled,otp,otp_end,calendar_uid,calendar_sequence)
   VALUES(req.learner_id,e.id,p_course_id,lesson,new_row.instructor_id,new_row.date,new_row.start_time,new_row.end_time,'booked',true,item->>'otp',item->>'otp_end',item->>'calendar_uid',coalesce((item->>'calendar_sequence')::integer,0)) RETURNING * INTO new_row;
   result:=result||public.phase0_schedule_snapshot(new_row);
  END LOOP;
  PERFORM set_config('phase0.change_context',coalesce(context,''),true);
 END IF;
 UPDATE reschedule_requests SET status='completed',updated_at=now(),enrollment_id=e.id WHERE id=req.id;
 INSERT INTO schedule_request_execution VALUES(req.id,auth.uid(),fingerprint,result,now());
 RETURN result;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
