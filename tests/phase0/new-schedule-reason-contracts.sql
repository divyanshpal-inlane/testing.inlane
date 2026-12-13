-- Synthetic fixtures only, executed in the isolated network=none clone.
-- Every change rolls back; never run this against production.
BEGIN;
TRUNCATE "Schedule",schedule_change_event,reschedule_requests CASCADE;
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000001","role":"authenticated","phone":"910000000001"}',true);
SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
SELECT set_config('request.jwt.claim.role','authenticated',true);

INSERT INTO reschedule_requests(id,learner_id,enrollment_id,type,status,lesson_ids)
VALUES('00000000-0000-4000-8000-000000000080','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','new','pending',
 ARRAY['00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000012']);

DO $new_request$
DECLARE slots jsonb; result jsonb; retry jsonb; moved jsonb; original_id bigint; d date:=(now() AT TIME ZONE 'Asia/Kolkata')::date+2;
BEGIN
 slots:=jsonb_build_array(
  jsonb_build_object('lesson_id','00000000-0000-4000-8000-000000000011','instructor_id','00000000-0000-4000-8000-000000000041','date',d,'start_time','11:00:00','end_time','12:00:00'),
  jsonb_build_object('lesson_id','00000000-0000-4000-8000-000000000012','instructor_id','00000000-0000-4000-8000-000000000041','date',d+1,'start_time','11:00:00','end_time','12:00:00'));

 -- There is deliberately no active reason available. A new request still
 -- commits through the same payment/availability/atomic fulfillment engine.
 UPDATE cancel_reasons SET active=false;
 result:=public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000080','00000000-0000-4000-8000-000000000010',slots);
 IF jsonb_array_length(result)<>2 OR (SELECT count(*) FROM "Schedule")<>2
  OR (SELECT status FROM reschedule_requests WHERE id='00000000-0000-4000-8000-000000000080')<>'completed'
  OR (SELECT actor_id FROM schedule_request_execution WHERE request_id='00000000-0000-4000-8000-000000000080') IS DISTINCT FROM auth.uid()
  OR EXISTS(SELECT 1 FROM schedule_change_event) THEN RAISE EXCEPTION 'Reason-free new request failed its commit/actor/no-change-history contract'; END IF;

 -- Irrelevant metadata from an older browser cannot create a false
 -- reschedule classification or break retries of the same new booking.
 retry:=public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000080','00000000-0000-4000-8000-000000000010',slots,'not_a_real_reason','not_a_party','ignored');
 IF retry IS DISTINCT FROM result OR (SELECT count(*) FROM "Schedule")<>2 THEN RAISE EXCEPTION 'New request retry must ignore irrelevant change metadata'; END IF;

 -- A new client can retry a new booking committed by the previous frontend
 -- (whose execution fingerprint included the old automatic reason).
 UPDATE schedule_request_execution SET fingerprint=md5(jsonb_build_object('slots',slots,'course_id','00000000-0000-4000-8000-000000000010'::uuid,'reason','ops_reschedule','party','unknown','note',NULL)::text)
  WHERE request_id='00000000-0000-4000-8000-000000000080';
 IF public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000080','00000000-0000-4000-8000-000000000010',slots) IS DISTINCT FROM result THEN RAISE EXCEPTION 'Legacy new-booking retry failed'; END IF;
 BEGIN
  PERFORM public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000080','00000000-0000-4000-8000-000000000010',jsonb_set(slots,'{0,date}',to_jsonb((d+3)::text)));
  RAISE EXCEPTION 'Different slots must fail' USING ERRCODE='P0004';
 EXCEPTION WHEN serialization_failure THEN NULL; END;

 -- Requests to move existing classes still require an explicit active
 -- reason. The decision is based on the DB type, not a client flag.
 original_id:=(result->0->>'id')::bigint;
 moved:=jsonb_build_array((slots->0)||jsonb_build_object('date',d+3,'original_schedule_id',original_id));
 INSERT INTO reschedule_requests(id,learner_id,enrollment_id,type,status,lesson_ids,original_schedule_ids)
 VALUES('00000000-0000-4000-8000-000000000081','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','reschedule','pending',
 ARRAY['00000000-0000-4000-8000-000000000011'],ARRAY[original_id]);
 BEGIN
  PERFORM public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000081','00000000-0000-4000-8000-000000000010',moved);
  RAISE EXCEPTION 'Reschedule without a reason must fail' USING ERRCODE='P0004';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'Invalid/inactive change reason' THEN RAISE; END IF; END;
 BEGIN
  PERFORM public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000081','00000000-0000-4000-8000-000000000010',moved,'ops_reschedule');
  RAISE EXCEPTION 'Reschedule with an inactive reason must fail' USING ERRCODE='P0004';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'Invalid/inactive change reason' THEN RAISE; END IF; END;
 UPDATE cancel_reasons SET active=true;
 BEGIN
  PERFORM public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000081','00000000-0000-4000-8000-000000000010',moved,'');
  RAISE EXCEPTION 'Reschedule with an empty reason must fail' USING ERRCODE='P0004';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'Invalid/inactive change reason' THEN RAISE; END IF; END;
 IF EXISTS(SELECT 1 FROM schedule_change_event) OR (SELECT date FROM "Schedule" WHERE id=original_id)<>d THEN RAISE EXCEPTION 'Rejected reschedule changed a class or audit'; END IF;
 retry:=public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000081','00000000-0000-4000-8000-000000000010',moved,'ops_reschedule','learner','Learner requested a new time');
 IF (SELECT date FROM "Schedule" WHERE id=original_id)<>d+3 OR NOT EXISTS(SELECT 1 FROM schedule_change_event ev JOIN cancel_reasons r ON r.id=ev.reason_id
  WHERE ev.schedule_id=original_id AND r.code='ops_reschedule' AND ev.actor_id=auth.uid() AND ev.responsible_party='learner') THEN RAISE EXCEPTION 'Valid reschedule lost its audit/reason/actor'; END IF;
END $new_request$;

-- Payment and overlap checks are not removed with the reason requirement.
DO $safeguards$
DECLARE slots jsonb; d date:=(now() AT TIME ZONE 'Asia/Kolkata')::date+7;
BEGIN
 INSERT INTO reschedule_requests(id,learner_id,enrollment_id,type,status,lesson_ids)
 VALUES('00000000-0000-4000-8000-000000000082','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','new','pending',ARRAY['virtual-new-lesson']);
 slots:=jsonb_build_array(jsonb_build_object('lesson_id','virtual-new-lesson','instructor_id','00000000-0000-4000-8000-000000000041','date',d,'start_time','11:00:00','end_time','12:00:00'));
 UPDATE enrollment SET payment_status='pending' WHERE id='00000000-0000-4000-8000-000000000030';
 BEGIN
  PERFORM public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000082','00000000-0000-4000-8000-000000000010',slots);
  RAISE EXCEPTION 'Unpaid new booking must fail' USING ERRCODE='P0004';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'Request enrollment/payment is missing, ambiguous, or ineligible' THEN RAISE; END IF; END;
 UPDATE enrollment SET payment_status='half_paid' WHERE id='00000000-0000-4000-8000-000000000030';
 INSERT INTO "Schedule"(instructor_id,date,start_time,end_time,status,"isTentative") VALUES('00000000-0000-4000-8000-000000000041',d,'11:00','12:00','hold',true);
 BEGIN
  PERFORM public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000082','00000000-0000-4000-8000-000000000010',slots);
  RAISE EXCEPTION 'Conflicting new booking must fail' USING ERRCODE='P0004';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'Requested instructor slot is unavailable' THEN RAISE; END IF; END;
 IF (SELECT status FROM reschedule_requests WHERE id='00000000-0000-4000-8000-000000000082')<>'pending'
  OR EXISTS(SELECT 1 FROM schedule_request_execution WHERE request_id='00000000-0000-4000-8000-000000000082') THEN RAISE EXCEPTION 'Failed new request was completed'; END IF;
END $safeguards$;
ROLLBACK;
