-- Manual install (SQL editor / psql). Fix: a manual Ops reschedule (Reschedule Lesson
-- dialog, request fulfilment) was rejected with "Replacement unavailable: no_available_slot"
-- when the chosen hour was genuinely free but an adjacent class of another learner fell
-- inside the instructor_gap_minutes travel buffer (live value: 15). The buffer now blocks
-- AUTOMATIC flows only; a slot explicitly picked by a human never fails on the buffer alone.
-- A real overlap, unavailability, leave, capacity etc. still block exactly as before.
-- Source of truth: supabase/migrations/20261013121000_phase0_scheduling_rpcs.sql
-- (this file is a CREATE OR REPLACE copy because that migration is already applied).

CREATE OR REPLACE FUNCTION public.phase0_assignment_rejection(p_schedule public."Schedule",p_instructor uuid,p_automatic boolean DEFAULT true,p_affected public."Schedule" DEFAULT NULL)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
DECLARE i "Instructor"; l "Learner"; cfg jsonb; pref jsonb; smin numeric; emin numeric; gap numeric; transmission text; e enrollment;
BEGIN
 SELECT * INTO i FROM "Instructor" WHERE id_instructor=p_instructor;
 IF NOT FOUND THEN RETURN 'trainer_unavailable'; END IF;
 IF p_affected.id IS NULL THEN
  IF i.enabled=false OR lower(btrim(coalesce(i.status,'active')))<>'active' THEN RETURN 'trainer_unavailable'; END IF;
 ELSIF NOT public.trainer_available_at_class_time(p_instructor,p_affected.date,p_affected.start_time,p_affected.end_time)
  OR NOT public.trainer_available_at_class_time(p_instructor,p_schedule.date,p_schedule.start_time,p_schedule.end_time) THEN
  -- Not confirmed ACTIVE for the whole affected class and the whole assigned slot, or
  -- approved leave overlaps either. Judged by effective status, never current alone.
  RETURN 'trainer_unavailable';
 END IF;
 SELECT * INTO l FROM "Learner" WHERE id=p_schedule.learner_id;
 IF NOT FOUND OR l.enabled=false THEN RETURN 'payment_operational_hold'; END IF;
 SELECT value INTO cfg FROM app_settings WHERE key='booking_flow';
 IF cfg IS NULL OR cfg->>'enabled'<>'true' THEN RETURN 'payment_operational_hold'; END IF;
 smin:=extract(epoch FROM p_schedule.start_time)/60; emin:=extract(epoch FROM p_schedule.end_time)/60;
 -- The travel gap blocks AUTOMATIC flows only. A slot an Ops human explicitly picked
 -- (standard Trainer Reallocation via p_affected, or any manual change with
 -- p_automatic=false, e.g. the Reschedule Lesson dialog) never fails on the buffer
 -- alone: a real overlap still blocks. This matches the client-side pre-check
 -- (checkScheduleConflict), which flags overlaps and unavailability but no gap -
 -- before this, moving a class into a genuinely free hour that merely TOUCHED another
 -- learner's class was rejected with 'no_available_slot' while every pre-check passed.
 gap:=CASE WHEN p_affected.id IS NOT NULL OR NOT p_automatic THEN 0 ELSE coalesce((cfg->>'instructor_gap_minutes')::numeric,0) END;
 IF smin IS NULL OR emin IS NULL OR smin>=emin OR cfg->>'slot_start' IS NULL OR cfg->>'slot_end' IS NULL
  OR smin<extract(epoch FROM (cfg->>'slot_start')::time)/60 OR emin>extract(epoch FROM (cfg->>'slot_end')::time)/60 THEN RETURN 'no_available_slot'; END IF;
 IF p_automatic THEN
  IF coalesce((to_jsonb(i)->>'is_company_instructor')::boolean,false) OR lower(btrim(i.name)) IN ('amanulla khan','krupakar daniel dennish') THEN RETURN 'customer_preference_mismatch'; END IF;
  IF p_affected.id IS NULL THEN -- service area / vehicle / transmission / language: not part of the standard reallocation
  IF NOT EXISTS(SELECT 1 FROM instructor_service_zones z WHERE z.instructor_id=i.id_instructor AND z.kind='polygon' AND NOT z.is_rough
    AND public.phase0_in_polygon(l.address_lat,l.address_lng,z.coordinates)) THEN RETURN 'location_outside_service_area'; END IF;
  SELECT * INTO e FROM enrollment WHERE id=public.phase0_schedule_enrollment(p_schedule);
  IF e.vehicle_type='two_wheeler' OR (e.vehicle_type='four_wheeler' AND (i.car_make IS NULL OR i.car_mode IS NULL)) THEN RETURN 'vehicle_mismatch'; END IF;
  pref:=coalesce(to_jsonb(l)->'coverage_preferences','{}');
  transmission:=coalesce(pref->>'transmission',(SELECT car_make FROM "Instructor" WHERE id_instructor=p_schedule.instructor_id));
  IF transmission IS NOT NULL AND lower(trim(i.car_make)) IS DISTINCT FROM lower(trim(transmission)) THEN RETURN 'vehicle_mismatch'; END IF;
  IF jsonb_array_length(coalesce(pref->'languages','[]'))>0 AND NOT EXISTS(
    SELECT 1 FROM jsonb_array_elements_text(pref->'languages') requested
    JOIN jsonb_array_elements_text(coalesce(nullif(to_jsonb(i)->'languages','null'),'[]')) spoken ON lower(requested)=lower(spoken)) THEN RETURN 'language_mismatch'; END IF;
  END IF; -- company-backup and the mandatory gender requirement still apply to everyone
  IF cfg->>'female_instructor_mode'='mandatory' AND EXISTS(SELECT 1 FROM booking b WHERE b.id=p_schedule.booking_id AND b.female_instructor_preference)
    AND lower(coalesce(to_jsonb(i)->>'gender','')) NOT IN ('female','f') THEN RETURN 'customer_preference_mismatch'; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM "Schedule" s WHERE s.id<>p_schedule.id AND s.instructor_id=i.id_instructor AND s.date=p_schedule.date
   AND public.schedule_blocks_instructor(s.status) AND (s.start_time IS NULL OR s.end_time IS NULL OR s.start_time>=s.end_time
    OR (extract(epoch FROM s.start_time)/60-CASE WHEN s.learner_id=p_schedule.learner_id OR (p_schedule.booking_id IS NOT NULL AND s.booking_id=p_schedule.booking_id) THEN 0 ELSE gap END<emin
      AND smin<extract(epoch FROM s.end_time)/60+CASE WHEN s.learner_id=p_schedule.learner_id OR (p_schedule.booking_id IS NOT NULL AND s.booking_id=p_schedule.booking_id) THEN 0 ELSE gap END))) THEN RETURN 'no_available_slot'; END IF;
 IF EXISTS(SELECT 1 FROM public.phase0_unavailable_windows(coalesce(i.unavailability,'[]')||coalesce((SELECT jsonb_agg(to_jsonb(u)) FROM "Instructor Unavailability" u WHERE u.instructor_id=i.id_instructor),'[]'),p_schedule.date) w
    WHERE w.start_min-gap<emin AND smin<w.end_min+gap)
   OR EXISTS(SELECT 1 FROM instructor_leave_request r WHERE r.instructor_id=i.id_instructor AND r.status='approved' AND p_schedule.date BETWEEN r.from_date AND r.to_date
    AND (r.all_day OR (extract(epoch FROM r.start_time)/60-gap<emin AND smin<extract(epoch FROM r.end_time)/60+gap))) THEN RETURN 'trainer_unavailable'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(i.imported_calendar_events,'[]')) ev WHERE coalesce(ev->>'status','')<>'cancelled'
   AND coalesce((ev->'start'->>'dateTime')::timestamptz,((ev->'start'->>'date')::date::timestamp AT TIME ZONE 'Asia/Kolkata'))-make_interval(mins=>gap::integer)<(p_schedule.date+p_schedule.end_time) AT TIME ZONE 'Asia/Kolkata'
   AND (p_schedule.date+p_schedule.start_time) AT TIME ZONE 'Asia/Kolkata'<coalesce((ev->'end'->>'dateTime')::timestamptz,((ev->'end'->>'date')::date::timestamp AT TIME ZONE 'Asia/Kolkata'))+make_interval(mins=>gap::integer)) THEN RETURN 'trainer_unavailable'; END IF;
 IF (to_jsonb(i)->>'max_daily_classes') IS NOT NULL AND (SELECT count(*) FROM "Schedule" WHERE id<>p_schedule.id AND instructor_id=i.id_instructor
    AND date=p_schedule.date AND public.schedule_blocks_instructor(status))>=(to_jsonb(i)->>'max_daily_classes')::integer THEN RETURN 'trainer_capacity_full'; END IF;
 IF EXISTS(SELECT 1 FROM public.phase0_unavailable_windows(l.unavailability::jsonb,p_schedule.date) w WHERE w.start_min<emin AND smin<w.end_min)
  OR EXISTS(SELECT 1 FROM "Schedule" s WHERE s.id<>p_schedule.id AND s.learner_id=l.id AND s.date=p_schedule.date AND public.schedule_blocks_instructor(s.status)
    AND (s.start_time IS NULL OR s.end_time IS NULL OR (s.start_time<p_schedule.end_time AND p_schedule.start_time<s.end_time))) THEN RETURN 'customer_timing_mismatch'; END IF;
 -- Match the existing learner consecutive/two-hour constraint, without treating
 -- preferred timing as mandatory where the installed rules treat it as advisory.
 IF emin-smin+coalesce((SELECT sum(extract(epoch FROM(end_time-start_time))/60) FROM "Schedule" WHERE id<>p_schedule.id AND learner_id=l.id AND date=p_schedule.date AND public.schedule_blocks_instructor(status)),0)>120 THEN RETURN 'customer_timing_mismatch'; END IF;
 IF EXISTS(SELECT 1 FROM "Schedule" s WHERE s.id<>p_schedule.id AND s.learner_id=l.id AND s.date=p_schedule.date AND public.schedule_blocks_instructor(s.status)
   AND s.end_time<>p_schedule.start_time AND s.start_time<>p_schedule.end_time) THEN RETURN 'customer_timing_mismatch'; END IF;
 RETURN NULL;
EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow THEN RETURN 'payment_operational_hold';
END $$;
