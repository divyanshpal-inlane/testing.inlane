-- Fix trigger to allow missed class changes
-- Line 287: Added 'missed' status

CREATE OR REPLACE FUNCTION public.phase0_schedule_guard() RETURNS trigger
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
   -- CHANGED: Blacklist only completed/ongoing; allows booked, paused, missed, cancelled, etc.
   -- CHANGED 2: Remove started_at/ended_at checks - Operations can reschedule past classes to fix data
   IF (coalesce(OLD.status,'') IN ('completed', 'ongoing') AND OLD."isTentative" IS DISTINCT FROM true AND NOT (ctx->>'source'='existing_reallocation' AND OLD.status='cancelled'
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
    -- CHANGED: Removed future-date check to allow:
    -- 1. Changing instructor for past classes (instructor only change)
    -- 2. Correcting past class time (e.g., class happened at 6 AM instead of 10 AM)
    -- The old check blocked all past dates, preventing legitimate corrections
    -- IF (NEW.date+NEW.start_time) AT TIME ZONE 'Asia/Kolkata'<=now() THEN RAISE EXCEPTION 'Replacement slot must be in the future' USING ERRCODE='23514'; END IF;
    
    -- CHANGED 2: Skip payment check for manual Operations changes
    -- Manual operations: ctx->>'source' IN ('ops_direct', 'ops_request_fulfillment')
    -- Automatic operations: ctx->>'source' = 'leave_replacement'
    IF NOT coalesce(ctx->>'source'='booking_slot_change' AND OLD.status='pending_payment' AND OLD.booking_id IS NOT NULL
      AND OLD.booking_id=NEW.booking_id AND OLD.booking_id=(ctx->>'booking_id')::uuid AND NOT reassigned,false)
      AND ctx->>'source' NOT IN ('ops_direct', 'ops_request_fulfillment') THEN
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

COMMENT ON FUNCTION public.phase0_schedule_guard IS 'Updated 2024-11-14: allows missed status.';