SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000001","role":"authenticated"}',false);
DO $$ BEGIN
 IF (SELECT value->'enabled' FROM app_settings WHERE key='phase0_closeout') IS DISTINCT FROM 'false'::jsonb
  OR NOT EXISTS(SELECT 1 FROM cron.job WHERE jobname='phase0-stale-class-closeout' AND NOT active)
  OR EXISTS(SELECT 1 FROM cron.job WHERE active) THEN RAISE EXCEPTION 'Closeout/cron activation gate failed'; END IF;
 IF (SELECT count(*) FROM "Schedule" WHERE id IN (91,92) AND status='completed')<>2
  OR NOT EXISTS(SELECT 1 FROM phase0_schedule_integrity_issues WHERE schedule_id=91 AND related_schedule_id=92)
  OR EXISTS(SELECT 1 FROM schedule_slot_claim WHERE schedule_id IN (91,92)) THEN RAISE EXCEPTION 'Historical anomalies were silently repaired'; END IF;
END $$;
DO $$ DECLARE s "Schedule"; result jsonb; old_count bigint; changes jsonb; state text; ctx jsonb; BEGIN
 IF NOT public.can_reallocate_trainers() THEN RAISE EXCEPTION 'Synthetic admin lacks permission'; END IF;
 IF (SELECT count(*) FROM cancel_reasons WHERE code IN ('no_trainer_nearby','no_available_slot','no_trainer_accepted','trainer_capacity_full','customer_timing_mismatch','vehicle_mismatch','language_mismatch','customer_preference_mismatch','trainer_unavailable','location_outside_service_area','payment_operational_hold'))<>11 THEN RAISE EXCEPTION 'Reason catalog incomplete'; END IF;
 SELECT * INTO s FROM "Schedule" WHERE id=100;
 IF NOT public.phase0_payment_eligible(s) THEN RAISE EXCEPTION 'half_paid must qualify'; END IF;
 FOREACH state IN ARRAY ARRAY['pending','unpaid','completed','compeled','unknown',NULL] LOOP
  UPDATE enrollment SET payment_status=state WHERE id=s.enrollment_id;
  IF public.phase0_payment_eligible(s) THEN RAISE EXCEPTION 'Unapproved payment qualified: %',state; END IF;
  BEGIN PERFORM public.phase0_require_payment(s); RAISE EXCEPTION 'Payment gate failed'; EXCEPTION WHEN check_violation THEN NULL; END;
 END LOOP;
 UPDATE enrollment SET payment_status='half_paid' WHERE id=s.enrollment_id;
 -- An unauthorized direct reassignment is rejected; audit remains empty.
 BEGIN UPDATE "Schedule" SET instructor_id='00000000-0000-4000-8000-000000000041' WHERE id=100;
  RAISE EXCEPTION 'Direct unaudited assignment accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 IF EXISTS(SELECT 1 FROM schedule_change_event) THEN RAISE EXCEPTION 'Failed write left audit'; END IF;
 result:=public.ops_apply_schedule_changes(jsonb_build_array(jsonb_build_object('id',s.id,'instructor_id','00000000-0000-4000-8000-000000000041',
   'expected',public.phase0_schedule_snapshot(s))),'trainer_unavailable','instructor','synthetic leave',true);
 IF jsonb_array_length(result)<>1 THEN RAISE EXCEPTION 'Missing committed result'; END IF;
 SELECT * INTO s FROM "Schedule" WHERE id=100;
 IF s.reassigned_by IS DISTINCT FROM auth.uid() OR s.reassigned_at IS NULL OR s.reassignment_reason_id IS NULL THEN RAISE EXCEPTION 'Reassignment metadata missing'; END IF;
 IF NOT EXISTS(SELECT 1 FROM schedule_change_event WHERE schedule_id=100 AND event_kind='reassignment' AND responsible_party='instructor'
   AND responsible_instructor_id='00000000-0000-4000-8000-000000000040' AND actor_id=auth.uid()) THEN RAISE EXCEPTION 'Atomic actor/responsibility snapshot missing'; END IF;
 UPDATE "Schedule" SET reassigned_by=NULL,reassigned_at=NULL,reassignment_reason_id=NULL WHERE id=100;
 IF (SELECT reassigned_by IS NULL FROM "Schedule" WHERE id=100) THEN RAISE EXCEPTION 'Client cleared metadata'; END IF;
 -- Exact interval checks reject a :18 boundary that 30-minute sampling misses.
 UPDATE "Instructor" SET unavailability='[{"booked_date":"2035-05-15","booked_start_time":"09:18","booked_end_time":"09:25"}]' WHERE id_instructor=s.instructor_id;
 IF public.phase0_assignment_rejection(s,s.instructor_id,true)<>'trainer_unavailable' THEN RAISE EXCEPTION 'Mid-class unavailability ignored'; END IF;
 UPDATE "Instructor" SET unavailability='[]' WHERE id_instructor=s.instructor_id;
 UPDATE instructor_service_zones SET is_rough=true WHERE instructor_id=s.instructor_id;
 IF public.phase0_assignment_rejection(s,s.instructor_id,true)<>'location_outside_service_area' THEN RAISE EXCEPTION 'Rough polygon eligible'; END IF;
 UPDATE instructor_service_zones SET is_rough=false WHERE instructor_id=s.instructor_id;
 UPDATE "Instructor" SET is_company_instructor=true WHERE id_instructor=s.instructor_id;
 IF public.phase0_assignment_rejection(s,s.instructor_id,true)<>'customer_preference_mismatch' THEN RAISE EXCEPTION 'Company backup auto-matched'; END IF;
 UPDATE "Instructor" SET is_company_instructor=false WHERE id_instructor=s.instructor_id;
 ctx:=public.get_ops_replacement_context(100);
 IF ctx->'context'->>'payment_locked'<>'false' OR ctx->'context'->'enrollment'->>'id'<>s.enrollment_id::text THEN RAISE EXCEPTION 'Context used wrong enrollment'; END IF;
 -- Concurrent/out-of-date UI intent is rejected without audit writes.
 old_count:=(SELECT count(*) FROM schedule_change_event);
 BEGIN PERFORM public.ops_apply_schedule_changes('[{"id":100,"date":"2035-05-16","expected":{"instructor_id":"00000000-0000-4000-8000-000000000040"}}]','ops_reschedule');
  RAISE EXCEPTION 'Stale intent accepted'; EXCEPTION WHEN serialization_failure THEN NULL; END;
 IF (SELECT count(*) FROM schedule_change_event)<>old_count THEN RAISE EXCEPTION 'Stale intent logged'; END IF;
 -- A failing second class rolls back the first class AND its event.
 changes:=jsonb_build_array(jsonb_build_object('id',100,'date','2035-05-16','expected',public.phase0_schedule_snapshot(s)),jsonb_build_object('id',999,'expected','{}'::jsonb));
 BEGIN PERFORM public.ops_apply_schedule_changes(changes,'ops_reschedule'); RAISE EXCEPTION 'Invalid bulk assignment accepted'; EXCEPTION WHEN no_data_found THEN NULL; END;
 IF (SELECT date FROM "Schedule" WHERE id=100)<>'2035-05-15' OR (SELECT count(*) FROM schedule_change_event)<>old_count THEN RAISE EXCEPTION 'Partial bulk commit'; END IF;
END $$;

-- Discovery uses the class enrollment/payment, including leave replacement UI.
INSERT INTO instructor_leave_request(id,instructor_id,from_date,to_date,all_day,status) VALUES('00000000-0000-4000-8000-000000000060','00000000-0000-4000-8000-000000000041','2035-05-15','2035-05-15',true,'approved');
DO $$ DECLARE rows jsonb; BEGIN
 rows:=public.get_leave_affected_classes('00000000-0000-4000-8000-000000000060');
 IF jsonb_array_length(rows)<>1 THEN RAISE EXCEPTION 'Paid affected class missing'; END IF;
 IF (SELECT count(*) FROM public.trainer_decision_affected_schedules('00000000-0000-4000-8000-000000000041','00000000-0000-4000-8000-000000000020'))<>1 THEN RAISE EXCEPTION 'Decision discovery missing paid class'; END IF;
 UPDATE enrollment SET payment_status='pending' WHERE id='00000000-0000-4000-8000-000000000030';
 IF jsonb_array_length(public.get_leave_affected_classes('00000000-0000-4000-8000-000000000060'))<>0 THEN RAISE EXCEPTION 'Unpaid affected class exposed'; END IF;
 IF (SELECT count(*) FROM public.trainer_decision_affected_schedules('00000000-0000-4000-8000-000000000041','00000000-0000-4000-8000-000000000020'))<>0 THEN RAISE EXCEPTION 'Unpaid decision class exposed'; END IF;
 IF public.get_ops_replacement_context(100)->'context'->>'payment_locked'<>'true' THEN RAISE EXCEPTION 'Search payment not locked'; END IF;
 UPDATE enrollment SET payment_status='half_paid' WHERE id='00000000-0000-4000-8000-000000000030';
END $$;

-- Request fulfillment MOVES existing classes; never deletes lesson/case links.
INSERT INTO reschedule_requests(id,learner_id,enrollment_id,lesson_ids,type,status) VALUES('00000000-0000-4000-8000-000000000050','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030',ARRAY['00000000-0000-4000-8000-000000000011'],'reschedule','pending');
DO $$ DECLARE slots jsonb; result jsonb; n bigint; BEGIN
 slots:='[{"lesson_id":"00000000-0000-4000-8000-000000000011","instructor_id":"00000000-0000-4000-8000-000000000041","date":"2035-05-18","start_time":"09:00","end_time":"10:00"}]';
 result:=public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000050','00000000-0000-4000-8000-000000000010',slots,'ops_reschedule','instructor','synthetic trainer-caused move');
 IF (result->0->>'id')::bigint<>100 OR (SELECT status FROM reschedule_requests WHERE id='00000000-0000-4000-8000-000000000050')<>'completed' THEN RAISE EXCEPTION 'Request failed to preserve original ID/complete atomically'; END IF;
 IF NOT EXISTS(SELECT 1 FROM schedule_change_event WHERE schedule_id=100 AND request_id='00000000-0000-4000-8000-000000000050' AND source='ops_request_fulfillment' AND responsible_instructor_id='00000000-0000-4000-8000-000000000041') THEN RAISE EXCEPTION 'Request structured history absent'; END IF;
 n:=(SELECT count(*) FROM schedule_change_event);
 IF public.ops_fulfill_schedule_request('00000000-0000-4000-8000-000000000050','00000000-0000-4000-8000-000000000010',slots,'ops_reschedule','instructor','synthetic trainer-caused move')<>result OR (SELECT count(*) FROM schedule_change_event)<>n THEN RAISE EXCEPTION 'Request retry not idempotent'; END IF;
END $$;

-- IST boundary, review-only started cases, pending payment rejection, idempotence.
INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,enrollment_id,date,start_time,end_time,status,started_at) VALUES
 (110,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000030','2035-05-20','09:00','10:00','booked',NULL),
 (111,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000030','2035-05-20','11:00','12:00','ongoing','2035-05-20 05:30+00');
UPDATE app_settings SET value=jsonb_set(value,'{enabled}','true') WHERE key='phase0_closeout';
DO $$ DECLARE r jsonb; BEGIN
 r:=public.close_out_stale_classes('2035-05-20 04:29:59+00');
 IF (SELECT status FROM "Schedule" WHERE id=110)<>'booked' THEN RAISE EXCEPTION 'Class closed before IST scheduled end'; END IF;
 r:=public.close_out_stale_classes('2035-05-20 04:30:01+00');
 IF (SELECT status FROM "Schedule" WHERE id=110)<>'missed' OR r->'counts'->>'closed_missed'<>'1' THEN RAISE EXCEPTION 'Timezone-aware close-out failed: %',r; END IF;
 IF EXISTS(SELECT 1 FROM schedule_slot_claim WHERE schedule_id=110) THEN RAISE EXCEPTION 'Missed outcome still occupies time'; END IF;
 r:=public.close_out_stale_classes('2035-05-20 08:00+00');
 IF (SELECT status FROM "Schedule" WHERE id=111)<>'ongoing' OR r->'counts'->>'started_without_end_review'<>'1' THEN RAISE EXCEPTION 'Started-without-end class auto-closed'; END IF;
 IF NOT EXISTS(SELECT 1 FROM schedule_operations_alert WHERE run_id=(r->>'run_id')::bigint AND kind='closeout_requires_review') THEN RAISE EXCEPTION 'Review alert missing'; END IF;
 r:=public.close_out_stale_classes('2035-05-20 08:00+00');
 IF r->'counts'->>'closed_missed'<>'0' THEN RAISE EXCEPTION 'Close-out not idempotent'; END IF;
 IF (SELECT count(*) FROM schedule_change_event WHERE schedule_id=110 AND event_kind='outcome')<>1 THEN RAISE EXCEPTION 'Outcome logged twice'; END IF;
 IF (SELECT number FROM "Lesson" WHERE id='00000000-0000-4000-8000-000000000011')<>1 THEN RAISE EXCEPTION 'Shared course lesson number rewritten'; END IF;
END $$;

-- Database permissions are not just UI guards.
SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000002","role":"authenticated"}',false);
DO $$ BEGIN
 BEGIN PERFORM public.get_leave_affected_classes('00000000-0000-4000-8000-000000000060'); RAISE EXCEPTION 'Non-manager discovered class'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 IF has_function_privilege('anon','public.ops_apply_schedule_changes(jsonb,text,text,text,boolean)','EXECUTE') OR has_function_privilege('authenticated','public.close_out_stale_classes(timestamptz)','EXECUTE') THEN RAISE EXCEPTION 'Unsafe grants'; END IF;
END $$;
