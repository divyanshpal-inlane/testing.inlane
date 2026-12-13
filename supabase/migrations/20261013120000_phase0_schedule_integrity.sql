-- Adopted local baseline only; run through scripts/phase0-local.mjs.
-- Does NOT replay history, rewrite class outcomes, or guess a legacy repair.
CREATE FUNCTION public.phase0_can_manage() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT auth.uid() IS NOT NULL AND EXISTS(SELECT 1 FROM auth.users WHERE id=auth.uid()) AND coalesce(public.can_reallocate_trainers(),false)
$$;
REVOKE ALL ON FUNCTION public.phase0_can_manage() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.phase0_can_manage() TO authenticated;

CREATE TABLE IF NOT EXISTS public.cancel_reasons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9_]*$'),
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  category text NOT NULL CHECK (category IN ('reassignment','reschedule','cancellation','payment_release','system')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS cancel_reasons_category_name_unique
  ON public.cancel_reasons(category,lower(btrim(display_name)));
INSERT INTO public.cancel_reasons(code,display_name,category) VALUES
 ('no_trainer_nearby','No trainer nearby','reassignment'),
 ('no_available_slot','No available slot','reassignment'),
 ('no_trainer_accepted','No trainer accepted','reassignment'),
 ('trainer_capacity_full','Trainer capacity full','reassignment'),
 ('customer_timing_mismatch','Customer timing mismatch','reassignment'),
 ('vehicle_mismatch','Vehicle mismatch','reassignment'),
 ('language_mismatch','Language mismatch','reassignment'),
 ('customer_preference_mismatch','Customer preference mismatch','reassignment'),
 ('trainer_unavailable','Trainer unavailable','reassignment'),
 ('location_outside_service_area','Location outside service area','reassignment'),
 ('payment_operational_hold','Payment or operational hold','reassignment'),
 -- Additional categories do not reinterpret the 11 assignment reasons.
 ('ops_reschedule','Operational reschedule (cause unspecified)','reschedule'),
 ('booking_slot_change','Booking slot change','reschedule'),
 ('legacy_reallocation','Existing reallocation workflow','reassignment'),
 ('stale_unstarted_class','Scheduled class ended without a recorded start','system'),
 -- category 'reassignment' is the only one shown everywhere this shared
 -- selector is used (Reschedule Requests, 10th Lesson Requests AND Trainer
 -- Reallocation); 'reschedule' is excluded from the reallocation-only list.
 ('learner_requested_reschedule','Learner request','reassignment'),
 ('reschedule_other','Other','reassignment')
 ON CONFLICT(code) DO NOTHING;
ALTER TABLE public.cancel_reasons ENABLE ROW LEVEL SECURITY;
CREATE POLICY phase0_reasons_read ON public.cancel_reasons FOR SELECT TO authenticated USING (true);
GRANT SELECT ON public.cancel_reasons TO authenticated;
GRANT ALL ON public.cancel_reasons TO service_role;
REVOKE INSERT,UPDATE,DELETE ON public.cancel_reasons FROM anon,authenticated;

ALTER TABLE public."Schedule"
 ADD COLUMN IF NOT EXISTS reassigned_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
 ADD COLUMN IF NOT EXISTS reassignment_reason_id uuid REFERENCES public.cancel_reasons(id),
 ADD COLUMN IF NOT EXISTS reassigned_at timestamptz;
-- Reconcile this specifically audited missing column; never replay its migration.
ALTER TABLE public.enrollment ADD COLUMN IF NOT EXISTS vehicle_type text;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.enrollment'::regclass AND conname='enrollment_vehicle_type_check') THEN
  ALTER TABLE public.enrollment ADD CONSTRAINT enrollment_vehicle_type_check
    CHECK (vehicle_type IN ('two_wheeler','four_wheeler')) NOT VALID;
 END IF;
END $$;
ALTER TABLE public.enrollment VALIDATE CONSTRAINT enrollment_vehicle_type_check;
ALTER TABLE public."Instructor" ADD COLUMN IF NOT EXISTS languages text[], ADD COLUMN IF NOT EXISTS max_daily_classes integer, ADD COLUMN IF NOT EXISTS gender text;
ALTER TABLE public."Learner" ADD COLUMN IF NOT EXISTS coverage_preferences jsonb;
ALTER TABLE public."Instructor" ADD CONSTRAINT phase0_daily_capacity_check CHECK(max_daily_classes IS NULL OR max_daily_classes>=0) NOT VALID;
ALTER TABLE public."Learner" ADD CONSTRAINT phase0_coverage_preferences_check CHECK(coverage_preferences IS NULL OR jsonb_typeof(coverage_preferences)='object') NOT VALID;
ALTER TABLE public."Instructor" VALIDATE CONSTRAINT phase0_daily_capacity_check;
ALTER TABLE public."Learner" VALIDATE CONSTRAINT phase0_coverage_preferences_check;

-- Completed sessions still represent real occupied time, preserving existing
-- booking behavior. Missed/cancelled/rejected outcomes do not reserve a slot.
CREATE FUNCTION public.schedule_blocks_instructor(p_status text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(p_status,'') NOT IN ('cancelled','rejected','missed') $$;

-- Preserve every actually installed legacy status in addition to known writers.
-- 'tentative' is handled by the live change_booking_slot RPC, so it stays writable even
-- when no row currently carries it.
-- NOT VALID leaves old data intact while enforcing the contract on new writes.
DO $$ DECLARE values_sql text; BEGIN
 SELECT string_agg(quote_literal(status),',' ORDER BY status) INTO values_sql FROM (
   SELECT DISTINCT status FROM "Schedule" WHERE status IS NOT NULL
   UNION SELECT unnest(ARRAY['booked','ongoing','completed','cancelled','rejected','missed','hold','paused','pending_payment','topup','reschedule_requested','confirmed','active','tentative'])
 ) s;
 EXECUTE 'ALTER TABLE public."Schedule" ADD CONSTRAINT schedule_status_phase0_check CHECK (status IS NULL OR status IN ('||values_sql||')) NOT VALID';
 ALTER TABLE public."Schedule" ADD CONSTRAINT schedule_interval_phase0_check CHECK (
   NOT public.schedule_blocks_instructor(status) OR (date IS NOT NULL AND start_time IS NOT NULL AND end_time IS NOT NULL AND start_time<end_time)) NOT VALID;
END $$;

-- Actual association first. A legacy fallback is permitted only when there is
-- exactly ONE learner/course enrollment, never "latest enrollment wins".
CREATE FUNCTION public.phase0_schedule_enrollment(p_schedule public."Schedule") RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
DECLARE ids uuid[];
BEGIN
 IF p_schedule.enrollment_id IS NOT NULL THEN
  RETURN (SELECT id FROM enrollment WHERE id=p_schedule.enrollment_id
    AND learner_id=p_schedule.learner_id AND course_id IS NOT DISTINCT FROM p_schedule.course_id);
 END IF;
 SELECT array_agg(id) INTO ids FROM enrollment WHERE learner_id=p_schedule.learner_id
   AND course_id IS NOT DISTINCT FROM p_schedule.course_id;
 RETURN CASE WHEN cardinality(ids)=1 THEN ids[1] ELSE NULL END;
END $$;
CREATE FUNCTION public.phase0_payment_eligible(p_schedule public."Schedule") RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT EXISTS(SELECT 1 FROM enrollment WHERE id=public.phase0_schedule_enrollment(p_schedule)
   AND status='active' AND payment_status IN ('full_paid','half_paid'))
$$;
CREATE FUNCTION public.phase0_require_payment(p_schedule public."Schedule") RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE e enrollment;
BEGIN
 SELECT * INTO e FROM enrollment WHERE id=public.phase0_schedule_enrollment(p_schedule) FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Class enrollment is missing or ambiguous; resolve its enrollment_id before scheduling' USING ERRCODE='23514'; END IF;
 IF e.status IS DISTINCT FROM 'active' OR e.payment_status IS NULL OR e.payment_status NOT IN ('full_paid','half_paid') THEN
  RAISE EXCEPTION 'Payment eligibility not confirmed. Only full_paid/half_paid qualify; legacy completed/paid requires Operations confirmation' USING ERRCODE='23514';
 END IF;
END $$;

-- Preserve text lesson IDs (including virtual lessons), adding explicit class
-- identity for new requests. No historical associations/initiators are guessed.
ALTER TABLE public.reschedule_requests ADD COLUMN IF NOT EXISTS original_schedule_ids bigint[],
 ADD COLUMN IF NOT EXISTS initiated_by uuid, ADD COLUMN IF NOT EXISTS initiator text NOT NULL DEFAULT 'unknown';
ALTER TABLE public.reschedule_requests ADD CONSTRAINT phase0_request_initiator_check CHECK(initiator IN ('operations','learner','instructor','system','unknown'));
CREATE FUNCTION public.phase0_request_scope() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE enrollment_ids uuid[];
BEGIN
 IF TG_OP='INSERT' THEN
  NEW.initiated_by:=auth.uid(); NEW.initiator:='unknown';
  IF NEW.initiated_by IS NOT NULL AND NOT EXISTS(SELECT 1 FROM auth.users WHERE id=NEW.initiated_by) THEN NEW.initiated_by:=NULL; END IF;
  IF NEW.initiated_by IS NOT NULL THEN
   IF coalesce(public.can_reallocate_trainers(),false) THEN NEW.initiator:='operations';
   ELSIF EXISTS(SELECT 1 FROM auth.users u JOIN "Learner" l ON right(regexp_replace(u.phone,'[^0-9]','','g'),10)=right(regexp_replace(l.phone,'[^0-9]','','g'),10)
    WHERE u.id=NEW.initiated_by AND l.id=NEW.learner_id AND length(regexp_replace(u.phone,'[^0-9]','','g'))>=10) THEN NEW.initiator:='learner'; END IF;
  END IF;
 ELSE NEW.initiated_by:=OLD.initiated_by; NEW.initiator:=OLD.initiator; END IF;
 IF NEW.original_schedule_ids IS NOT NULL THEN
  IF cardinality(NEW.original_schedule_ids)>100 OR cardinality(NEW.original_schedule_ids)<>(SELECT count(DISTINCT id) FROM unnest(NEW.original_schedule_ids) id) THEN RAISE EXCEPTION 'Invalid request class IDs'; END IF;
  IF EXISTS(SELECT 1 FROM unnest(NEW.original_schedule_ids) requested(schedule_id) WHERE NOT EXISTS(SELECT 1 FROM "Schedule" s WHERE s.id=requested.schedule_id AND s.learner_id=NEW.learner_id
   AND (NEW.enrollment_id IS NULL OR public.phase0_schedule_enrollment(s)=NEW.enrollment_id))) THEN RAISE EXCEPTION 'Request class ownership/enrollment mismatch'; END IF;
  IF TG_OP='INSERT' AND NEW.enrollment_id IS NULL AND cardinality(NEW.original_schedule_ids)>0 THEN
   SELECT array_agg(DISTINCT public.phase0_schedule_enrollment(s)) INTO enrollment_ids FROM "Schedule" s WHERE s.id=ANY(NEW.original_schedule_ids);
   IF cardinality(enrollment_ids)>1 THEN RAISE EXCEPTION 'Create separate requests for different class enrollments'; END IF;
   IF cardinality(enrollment_ids)=1 THEN NEW.enrollment_id:=enrollment_ids[1]; END IF;
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER phase0_request_scope BEFORE INSERT OR UPDATE ON public.reschedule_requests FOR EACH ROW EXECUTE FUNCTION public.phase0_request_scope();

-- Unlike the broken UUID schedule_audit_log, this log snapshots BIGINT class
-- identity and survives deletion/recreation. Reallocation case history remains
-- intact; this is the common underlying class-change log, not another queue.
CREATE TABLE public.schedule_change_event (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 schedule_id bigint NOT NULL,
 operation_id uuid NOT NULL DEFAULT gen_random_uuid(),
 event_kind text NOT NULL CHECK (event_kind IN ('reassignment','reschedule','reassignment_reschedule','outcome')),
 actor_id uuid, -- Immutable identity snapshot, survives actor account deletion.
 initiator text NOT NULL CHECK (initiator IN ('operations','learner','instructor','system','unknown')),
 responsible_party text NOT NULL CHECK (responsible_party IN ('instructor','learner','operations','system','unknown')),
 responsible_instructor_id uuid,
 reason_id uuid NOT NULL REFERENCES public.cancel_reasons(id),
 reason_note text,
 learner_id uuid REFERENCES public."Learner"(id) ON DELETE SET NULL,
 enrollment_id uuid REFERENCES public.enrollment(id) ON DELETE SET NULL,
 lesson_id uuid REFERENCES public."Lesson"(id) ON DELETE SET NULL,
 previous_instructor_id uuid,
 new_instructor_id uuid,
 previous_schedule jsonb NOT NULL,
 new_schedule jsonb NOT NULL,
 request_id uuid REFERENCES public.reschedule_requests(id) ON DELETE SET NULL,
 source text NOT NULL,
 related_request_ids uuid[] NOT NULL DEFAULT '{}',
 request_actor_id uuid, request_initiator text NOT NULL DEFAULT 'unknown',
 occurred_at timestamptz NOT NULL DEFAULT now()
);
-- New explicit no-show reports snapshot the class/instructor at report time.
-- Legacy reports remain NULL: current assignment is not proof of old fault.
ALTER TABLE public.schedule_no_show ADD COLUMN IF NOT EXISTS class_snapshot jsonb;
CREATE FUNCTION public.phase0_no_show_snapshot() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(730093001);
 IF TG_OP='INSERT' THEN
  SELECT public.phase0_schedule_snapshot(s)||jsonb_build_object('instructor_name',i.name,'lesson_number',l.number)
   INTO NEW.class_snapshot FROM "Schedule" s LEFT JOIN "Instructor" i ON i.id_instructor=s.instructor_id LEFT JOIN "Lesson" l ON l.id=s.lesson_id
   WHERE s.id=NEW.schedule_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No-show class does not exist'; END IF;
 ELSE
  IF ROW(NEW.schedule_id,NEW.no_show_party) IS DISTINCT FROM ROW(OLD.schedule_id,OLD.no_show_party) THEN RAISE EXCEPTION 'No-show identity is immutable'; END IF;
  NEW.class_snapshot:=OLD.class_snapshot;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER phase0_no_show_snapshot BEFORE INSERT OR UPDATE ON public.schedule_no_show FOR EACH ROW EXECUTE FUNCTION public.phase0_no_show_snapshot();
REVOKE ALL ON FUNCTION public.phase0_no_show_snapshot() FROM PUBLIC,anon,authenticated,service_role;

CREATE INDEX schedule_change_event_class_idx ON public.schedule_change_event(schedule_id,occurred_at);
CREATE INDEX schedule_change_event_responsibility_idx ON public.schedule_change_event(responsible_party,responsible_instructor_id,occurred_at);
CREATE INDEX schedule_change_event_learner_idx ON public.schedule_change_event(learner_id,occurred_at);
CREATE INDEX schedule_change_event_operation_idx ON public.schedule_change_event(operation_id);
ALTER TABLE public.schedule_change_event ENABLE ROW LEVEL SECURITY;
CREATE POLICY phase0_change_history_read ON public.schedule_change_event FOR SELECT TO authenticated USING (public.phase0_can_manage());
REVOKE ALL ON public.schedule_change_event FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.schedule_change_event TO authenticated,service_role;
CREATE FUNCTION public.phase0_schedule_snapshot(s public."Schedule") RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
 SELECT jsonb_build_object('id',s.id,'learner_id',s.learner_id,'enrollment_id',s.enrollment_id,'course_id',s.course_id,
  'lesson_id',s.lesson_id,'instructor_id',s.instructor_id,'date',s.date,'start_time',s.start_time,'end_time',s.end_time,
  'status',s.status,'calendar_uid',s.calendar_uid,'calendar_sequence',s.calendar_sequence,'started_at',s.started_at,'ended_at',s.ended_at,
  'reassigned_by',s.reassigned_by,'reassignment_reason_id',s.reassignment_reason_id,'reassigned_at',s.reassigned_at)
$$;

-- Report, don't silently correct, pre-existing overlaps/invalid intervals.
CREATE VIEW public.phase0_schedule_integrity_issues AS
 SELECT 'invalid_interval'::text AS issue,s.id AS schedule_id,NULL::bigint AS related_schedule_id
 FROM "Schedule" s WHERE public.schedule_blocks_instructor(s.status) AND
  (s.date IS NULL OR s.start_time IS NULL OR s.end_time IS NULL OR s.start_time>=s.end_time)
 UNION ALL
 SELECT 'instructor_overlap',a.id,b.id FROM "Schedule" a JOIN "Schedule" b
 ON a.id<b.id AND a.instructor_id=b.instructor_id AND a.date=b.date AND a.start_time<b.end_time AND b.start_time<a.end_time
 WHERE public.schedule_blocks_instructor(a.status) AND public.schedule_blocks_instructor(b.status);
REVOKE ALL ON public.phase0_schedule_integrity_issues FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.phase0_schedule_integrity_issues TO service_role;

-- Existing exclusion remains as an additional safety net; add missed to its
-- non-occupying outcomes. It cannot cover legacy exceptions without Ops repair.
ALTER TABLE public."Schedule" DROP CONSTRAINT IF EXISTS schedule_no_overlap_new_rows;
ALTER TABLE public."Schedule" ADD CONSTRAINT schedule_no_overlap_new_rows EXCLUDE USING gist (
 instructor_id WITH =,tsrange(date+start_time,date+end_time,'[)') WITH &&)
 WHERE (id>19065 AND public.schedule_blocks_instructor(status) AND start_time<end_time);

-- All NEW/CHANGED intervals, including legacy IDs, get an exclusion-backed
-- claim. This enforces concurrency at READ COMMITTED AND REPEATABLE READ.
-- Existing conflicting/invalid intervals are quarantined by the issues view;
-- they remain in Schedule and block target writes in the universal guard.
CREATE TABLE public.schedule_slot_claim (
 schedule_id bigint PRIMARY KEY REFERENCES public."Schedule"(id) ON DELETE CASCADE,
 instructor_id uuid NOT NULL REFERENCES public."Instructor"(id_instructor) ON DELETE CASCADE,
 slot tsrange NOT NULL CHECK (NOT isempty(slot) AND NOT lower_inf(slot) AND NOT upper_inf(slot)),
 CONSTRAINT schedule_slot_claim_no_overlap EXCLUDE USING gist (instructor_id WITH =,slot WITH &&)
);
ALTER TABLE public.schedule_slot_claim ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.schedule_slot_claim FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.schedule_slot_claim TO service_role;
INSERT INTO public.schedule_slot_claim(schedule_id,instructor_id,slot)
 SELECT s.id,s.instructor_id,tsrange(s.date+s.start_time,s.date+s.end_time,'[)') FROM "Schedule" s
 WHERE public.schedule_blocks_instructor(s.status) AND s.instructor_id IS NOT NULL
 AND s.date IS NOT NULL AND s.start_time<s.end_time
 AND NOT EXISTS(SELECT 1 FROM public.phase0_schedule_integrity_issues q WHERE q.schedule_id=s.id OR q.related_schedule_id=s.id);

CREATE FUNCTION public.phase0_schedule_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE changed boolean:=false; reassigned boolean:=false; manual boolean:=false; ctx jsonb; actor uuid; reason uuid;
BEGIN
 PERFORM pg_advisory_xact_lock(730093001); -- Same ordering/key as installed assignment RPC.
 IF TG_OP='UPDATE' THEN
  changed:=ROW(NEW.instructor_id,NEW.date,NEW.start_time,NEW.end_time) IS DISTINCT FROM ROW(OLD.instructor_id,OLD.date,OLD.start_time,OLD.end_time);
  reassigned:=NEW.instructor_id IS DISTINCT FROM OLD.instructor_id;
  -- Metadata cannot be independently forged or cleared by a browser update.
  IF NOT reassigned THEN
   -- Permit the FK's ON DELETE SET NULL, but not a browser-forged actor edit.
   NEW.reassigned_by:=CASE WHEN OLD.reassigned_by IS NOT NULL AND NOT EXISTS(SELECT 1 FROM auth.users WHERE id=OLD.reassigned_by) THEN NULL ELSE OLD.reassigned_by END;
   NEW.reassignment_reason_id:=OLD.reassignment_reason_id; NEW.reassigned_at:=OLD.reassigned_at;
  END IF;
  IF NEW.status='missed' AND OLD.status IS DISTINCT FROM 'missed' THEN
   ctx:=nullif(current_setting('phase0.change_context',true),'')::jsonb;
   IF ctx->>'source' IS DISTINCT FROM 'daily_closeout' OR NEW.started_at IS NOT NULL OR NEW.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'Use approved close-out; started/timestamped classes require outcome review' USING ERRCODE='23514'; END IF;
  END IF;
  IF OLD.status='missed' AND NEW.status IS DISTINCT FROM OLD.status THEN
   RAISE EXCEPTION 'Missed is not payout-eligible; an approved outcome-correction workflow is required' USING ERRCODE='23514'; END IF;
 ELSE
  NEW.reassigned_by:=NULL; NEW.reassignment_reason_id:=NULL; NEW.reassigned_at:=NULL;
  IF NEW.status='missed' THEN RAISE EXCEPTION 'Create a scheduled class before an approved missed close-out' USING ERRCODE='23514'; END IF;
  IF NEW."isTentative" IS DISTINCT FROM true AND NEW.status='booked' AND NEW.learner_id IS NOT NULL THEN PERFORM public.phase0_require_payment(NEW); END IF;
 END IF;
 IF TG_OP='UPDATE' AND OLD."isTentative" IS TRUE AND NEW."isTentative" IS DISTINCT FROM true AND NEW.status='booked' THEN PERFORM public.phase0_require_payment(NEW); END IF;
 IF changed THEN
  ctx:=nullif(current_setting('phase0.change_context',true),'')::jsonb;
  IF ctx IS NULL AND OLD."isTentative" IS TRUE AND auth.uid() IS NOT NULL AND coalesce(public.can_reallocate_trainers(),false) THEN
   -- Existing tentative editors remain usable. Their cause is unspecified, not
   -- falsely classified as trainer fault. Restore the context in the AFTER hook.
   PERFORM set_config('phase0.tentative_context','restore',true);
   ctx:=jsonb_build_object('actor_id',auth.uid(),'initiator','operations','responsible_party','unknown',
    'reason_code',CASE WHEN reassigned THEN 'legacy_reallocation' ELSE 'ops_reschedule' END,'source','tentative_edit');
   PERFORM set_config('phase0.change_context',ctx::text,true);
  END IF;
  actor:=coalesce(auth.uid(),(ctx->>'actor_id')::uuid);
  IF NEW."isTentative" IS DISTINCT FROM true THEN
   IF OLD.started_at IS NOT NULL OR OLD.ended_at IS NOT NULL OR (coalesce(OLD.status,'') NOT IN ('booked','reschedule_requested','pending_payment') AND OLD."isTentative" IS DISTINCT FROM true AND NOT (ctx->>'source'='existing_reallocation' AND OLD.status='cancelled'
      AND EXISTS(SELECT 1 FROM trainer_reallocation WHERE schedule_id=OLD.id AND status IN ('rejected','expired')))) THEN
    RAISE EXCEPTION 'Started or final-outcome classes cannot be reassigned/rescheduled' USING ERRCODE='23514'; END IF;
   -- A class that ALREADY TOOK PLACE can be recorded as manually completed on the date/time it really
   -- happened (public.ops_record_manual_completion only). That is the one case where the slot is in the
   -- past, so it must not be future-dated instead. It is not a new booking, so no payment gate either.
   manual:=coalesce(ctx->>'source'='manual_completion' AND NEW.status='completed' AND NOT reassigned
     AND OLD.status IN ('booked','reschedule_requested'),false);
   IF manual THEN
    IF (NEW.date+NEW.start_time) AT TIME ZONE 'Asia/Kolkata'>now() THEN RAISE EXCEPTION 'A class can only be recorded as completed after it has started' USING ERRCODE='23514'; END IF;
   ELSE
    IF (NEW.date+NEW.start_time) AT TIME ZONE 'Asia/Kolkata'<=now() THEN RAISE EXCEPTION 'Replacement slot must be in the future' USING ERRCODE='23514'; END IF;
    IF NOT coalesce(ctx->>'source'='booking_slot_change' AND OLD.status='pending_payment' AND OLD.booking_id IS NOT NULL
      AND OLD.booking_id=NEW.booking_id AND OLD.booking_id=(ctx->>'booking_id')::uuid AND NOT reassigned,false) THEN
     PERFORM public.phase0_require_payment(NEW);
    END IF;
   END IF;
  END IF;
  IF ctx IS NULL THEN RAISE EXCEPTION 'Use an audited scheduling RPC with a reason and responsible party' USING ERRCODE='23514'; END IF;
  IF reassigned AND actor IS NULL THEN RAISE EXCEPTION 'Authenticated reassignment actor required' USING ERRCODE='23514'; END IF;
  IF actor IS NOT NULL AND NOT EXISTS(SELECT 1 FROM auth.users WHERE id=actor) THEN RAISE EXCEPTION 'Unknown scheduling actor'; END IF;
  SELECT id INTO reason FROM cancel_reasons WHERE code=ctx->>'reason_code' AND active
    AND (NOT reassigned OR category='reassignment');
  IF reason IS NULL THEN RAISE EXCEPTION 'Invalid/inactive reason for this change' USING ERRCODE='23514'; END IF;
  IF reassigned THEN NEW.reassigned_by:=actor; NEW.reassignment_reason_id:=reason; NEW.reassigned_at:=now(); END IF;
 END IF;
 IF NOT public.schedule_blocks_instructor(NEW.status) THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND NOT changed AND public.schedule_blocks_instructor(OLD.status) THEN RETURN NEW; END IF;
 IF NEW.date IS NULL OR NEW.start_time IS NULL OR NEW.end_time IS NULL OR NEW.start_time>=NEW.end_time THEN
  RAISE EXCEPTION 'Invalid class interval' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM "Schedule" s WHERE s.id<>NEW.id AND s.instructor_id=NEW.instructor_id
  AND public.schedule_blocks_instructor(s.status) AND (s.date=NEW.date OR s.date IS NULL)
  AND (s.start_time IS NULL OR s.end_time IS NULL OR s.start_time>=s.end_time OR (s.start_time<NEW.end_time AND NEW.start_time<s.end_time))) THEN
  RAISE EXCEPTION 'Instructor slot overlaps an existing or unresolved legacy interval' USING ERRCODE='23P01'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "00_phase0_schedule_guard" BEFORE INSERT OR UPDATE ON public."Schedule"
 FOR EACH ROW EXECUTE FUNCTION public.phase0_schedule_guard();

CREATE FUNCTION public.phase0_schedule_after_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE ctx jsonb; kind text; reason uuid; changed boolean;
BEGIN
 changed:=TG_OP='INSERT';
 IF TG_OP='UPDATE' THEN
  changed:=ROW(NEW.instructor_id,NEW.date,NEW.start_time,NEW.end_time,public.schedule_blocks_instructor(NEW.status))
    IS DISTINCT FROM ROW(OLD.instructor_id,OLD.date,OLD.start_time,OLD.end_time,public.schedule_blocks_instructor(OLD.status));
 END IF;
 IF changed THEN
  DELETE FROM schedule_slot_claim WHERE schedule_id=NEW.id;
  IF public.schedule_blocks_instructor(NEW.status) AND NEW.instructor_id IS NOT NULL THEN
   INSERT INTO schedule_slot_claim VALUES(NEW.id,NEW.instructor_id,tsrange(NEW.date+NEW.start_time,NEW.date+NEW.end_time,'[)'));
  END IF;
 END IF;
 IF TG_OP='UPDATE' THEN
  IF ROW(NEW.instructor_id,NEW.date,NEW.start_time,NEW.end_time) IS DISTINCT FROM ROW(OLD.instructor_id,OLD.date,OLD.start_time,OLD.end_time) THEN
   kind:=CASE WHEN NEW.instructor_id IS DISTINCT FROM OLD.instructor_id THEN
    CASE WHEN ROW(NEW.date,NEW.start_time,NEW.end_time) IS DISTINCT FROM ROW(OLD.date,OLD.start_time,OLD.end_time) THEN 'reassignment_reschedule' ELSE 'reassignment' END ELSE 'reschedule' END;
  ELSIF NEW.status='missed' AND OLD.status IS DISTINCT FROM 'missed' THEN kind:='outcome'; END IF;
  IF kind IS NOT NULL THEN
   ctx:=nullif(current_setting('phase0.change_context',true),'')::jsonb;
   SELECT id INTO STRICT reason FROM cancel_reasons WHERE code=coalesce(ctx->>'reason_code','stale_unstarted_class') AND active;
   INSERT INTO schedule_change_event(schedule_id,event_kind,operation_id,actor_id,initiator,responsible_party,responsible_instructor_id,
    reason_id,reason_note,learner_id,enrollment_id,lesson_id,previous_instructor_id,new_instructor_id,previous_schedule,new_schedule,request_id,source)
   VALUES(NEW.id,kind,coalesce((ctx->>'operation_id')::uuid,gen_random_uuid()),coalesce(auth.uid(),(ctx->>'actor_id')::uuid),coalesce(ctx->>'initiator','unknown'),coalesce(ctx->>'responsible_party','unknown'),
    CASE WHEN ctx->>'responsible_party'='instructor' THEN OLD.instructor_id END,reason,ctx->>'note',NEW.learner_id,public.phase0_schedule_enrollment(NEW),NEW.lesson_id,
    OLD.instructor_id,NEW.instructor_id,public.phase0_schedule_snapshot(OLD),public.phase0_schedule_snapshot(NEW),(ctx->>'request_id')::uuid,coalesce(ctx->>'source','direct_status_write'));
  END IF;
 END IF;
 IF TG_OP='UPDATE' AND kind IS NOT NULL AND ctx->>'request_id' IS NOT NULL THEN
  UPDATE schedule_change_event ev SET request_actor_id=r.initiated_by,request_initiator=r.initiator
   FROM reschedule_requests r WHERE r.id=(ctx->>'request_id')::uuid AND ev.schedule_id=NEW.id AND ev.occurred_at=now() AND ev.request_id=r.id;
 END IF;
 IF current_setting('phase0.tentative_context',true)='restore' THEN
  PERFORM set_config('phase0.change_context','',true); PERFORM set_config('phase0.tentative_context','',true);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER phase0_schedule_after_change AFTER INSERT OR UPDATE ON public."Schedule"
 FOR EACH ROW EXECUTE FUNCTION public.phase0_schedule_after_change();

-- Installed narrow reallocation guard must also release missed outcomes.
CREATE OR REPLACE FUNCTION public.protect_reallocated_slot() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(730093001);
 IF NOT public.schedule_blocks_instructor(NEW.status) THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM "Schedule" s WHERE s.id<>NEW.id AND s.date=NEW.date AND public.schedule_blocks_instructor(s.status)
  AND s.start_time<NEW.end_time AND NEW.start_time<s.end_time AND (s.instructor_id=NEW.instructor_id OR s.learner_id=NEW.learner_id)
  AND EXISTS(SELECT 1 FROM trainer_reallocation r WHERE r.schedule_id IN (s.id,NEW.id) AND r.status IN ('awaiting_acceptance','reallocated')))
 THEN RAISE EXCEPTION 'Reallocated instructor or learner slot is already booked' USING ERRCODE='23P01'; END IF;
 RETURN NEW;
END $$;
-- Missed is review-needed, never automatically attributable or fee-generating.
CREATE OR REPLACE FUNCTION public.update_learner_scheduling_flag_on_reschedule() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF NEW.status='reschedule_requested' OR (NEW.status='missed' AND OLD.status IS DISTINCT FROM 'missed') THEN
  UPDATE "Learner" SET needs_scheduling=true WHERE id=NEW.learner_id;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.phase0_request_scope() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.phase0_schedule_enrollment(public."Schedule"),public.phase0_payment_eligible(public."Schedule"),
 public.phase0_require_payment(public."Schedule"),public.phase0_schedule_guard(),public.phase0_schedule_after_change() FROM PUBLIC,anon,authenticated;
