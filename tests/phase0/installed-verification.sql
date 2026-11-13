-- Only the current-schema, network=none sandbox. Entire check rolls back.
BEGIN;
INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",started_at,ended_at) VALUES
 (300,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','00000000-0000-4000-8000-000000000010',NULL,'00000000-0000-4000-8000-000000000030','2026-01-01','09:00','10:00','booked',false,NULL,NULL),
 (301,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','00000000-0000-4000-8000-000000000010',NULL,'00000000-0000-4000-8000-000000000030','2026-01-01','11:00','12:00','ongoing',false,'2026-01-01T05:30Z',NULL),
 (302,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','00000000-0000-4000-8000-000000000010',NULL,'00000000-0000-4000-8000-000000000030','2026-01-01','13:00','14:00','ongoing',false,'2026-01-01T07:30Z','2026-01-01T08:30Z'),
 (303,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','00000000-0000-4000-8000-000000000010',NULL,'00000000-0000-4000-8000-000000000030','2026-01-01','15:00','16:00','booked',true,NULL,NULL);
DO $$ DECLARE r jsonb; BEGIN
 r:=close_out_stale_classes('2026-01-01T20:00Z');
 IF r->>'status'<>'disabled' OR EXISTS(SELECT 1 FROM schedule_change_event) THEN RAISE EXCEPTION 'Disabled closeout wrote an outcome'; END IF;
 IF EXISTS(SELECT 1 FROM cron.job WHERE active) THEN RAISE EXCEPTION 'Cron was enabled'; END IF;
END $$;
-- Function activation is synthetic/transaction-local, never cron activation.
UPDATE app_settings SET value=jsonb_set(value,'{enabled}','true') WHERE key='phase0_closeout';
DO $$ DECLARE r jsonb; n integer; BEGIN
 r:=close_out_stale_classes('2026-01-01T04:30Z'); -- exactly 10:00 IST: strict past-end boundary
 IF (SELECT status FROM "Schedule" WHERE id=300)<>'booked' THEN RAISE EXCEPTION 'Closed before past-end boundary'; END IF;
 r:=close_out_stale_classes('2026-01-01T04:30:01Z');
 IF r->'counts'->>'closed_missed'<>'1' OR (SELECT status FROM "Schedule" WHERE id=300)<>'missed' THEN RAISE EXCEPTION 'Missed closeout failed'; END IF;
 IF EXISTS(SELECT 1 FROM schedule_slot_claim WHERE schedule_id=300) OR schedule_blocks_instructor('missed') THEN RAISE EXCEPTION 'Missed still blocks capacity'; END IF;
 IF NOT EXISTS(SELECT 1 FROM schedule_change_event WHERE schedule_id=300 AND event_kind='outcome' AND initiator='system' AND responsible_party='unknown') THEN RAISE EXCEPTION 'Missed audit inferred fault or was omitted'; END IF;
 SELECT count(*) INTO n FROM schedule_change_event;
 r:=close_out_stale_classes('2026-01-01T20:00Z');
 IF r->'counts'->>'closed_missed'<>'0' OR (SELECT count(*) FROM schedule_change_event)<>n THEN RAISE EXCEPTION 'Closeout repeated an outcome'; END IF;
 IF (SELECT status FROM "Schedule" WHERE id=301)<>'ongoing' OR (SELECT status FROM "Schedule" WHERE id=302)<>'ongoing' OR (SELECT status FROM "Schedule" WHERE id=303)<>'booked' THEN RAISE EXCEPTION 'Started/tentative classes were changed'; END IF;
 IF NOT EXISTS(SELECT 1 FROM schedule_operations_alert WHERE kind='closeout_requires_review') THEN RAISE EXCEPTION 'Review alert missing'; END IF;
 BEGIN UPDATE "Schedule" SET status='ongoing' WHERE id=300; RAISE EXCEPTION 'Ordinary Start accepted' USING ERRCODE='P0004'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN UPDATE "Schedule" SET status='completed' WHERE id=300; RAISE EXCEPTION 'Ordinary correction accepted' USING ERRCODE='P0004'; EXCEPTION WHEN check_violation THEN NULL; END;
 IF EXISTS(SELECT 1 FROM cron.job WHERE active) THEN RAISE EXCEPTION 'Function test enabled cron'; END IF;
END $$;
-- A payment change cannot turn an unapproved class into an inferred missed outcome.
UPDATE enrollment SET payment_status='pending' WHERE id='00000000-0000-4000-8000-000000000030';
INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
 (304,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000030','2026-01-02','09:00','10:00','pending_payment',false);
DO $$ DECLARE r jsonb; BEGIN
 r:=close_out_stale_classes('2026-01-02T20:00Z');
 IF (SELECT status FROM "Schedule" WHERE id=304)<>'pending_payment' OR r->'counts'->>'skipped_payment'<>'1' THEN RAISE EXCEPTION 'Unapproved payment outcome inferred'; END IF;
END $$;
ROLLBACK;
SELECT 'PASS: installed closeout disabled/boundary/idempotence/timestamp review/missed release/start rejection/payment review; no cron activation';
