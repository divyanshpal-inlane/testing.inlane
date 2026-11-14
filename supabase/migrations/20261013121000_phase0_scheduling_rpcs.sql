-- Full-interval validators and audited atomic operations. No provider calls.
CREATE FUNCTION public.phase0_in_polygon(p_lat numeric,p_lng numeric,p_ring jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE inside boolean:=false; a jsonb; b jsonb; n integer; j integer; ax numeric; ay numeric; bx numeric; by_ numeric;
BEGIN
 IF p_lat IS NULL OR p_lng IS NULL OR abs(p_lat)>90 OR abs(p_lng)>180 OR jsonb_typeof(p_ring)<>'array' THEN RETURN false; END IF;
 n:=jsonb_array_length(p_ring); IF n<3 THEN RETURN false; END IF; j:=n-1;
 FOR k IN 0..n-1 LOOP
  a:=p_ring->k; b:=p_ring->j; ax:=(a->>'lng')::numeric; ay:=(a->>'lat')::numeric; bx:=(b->>'lng')::numeric; by_:=(b->>'lat')::numeric;
  IF ax IS NULL OR ay IS NULL OR abs(ax)>180 OR abs(ay)>90 THEN RETURN false; END IF;
  IF (ay>p_lat)<>(by_>p_lat) AND p_lng<(bx-ax)*(p_lat-ay)/(by_-ay)+ax THEN inside:=NOT inside; END IF; j:=k;
 END LOOP;
 RETURN inside;
EXCEPTION WHEN invalid_text_representation OR division_by_zero THEN RETURN false;
END $$;
CREATE FUNCTION public.phase0_unavailable_windows(p_raw jsonb,p_date date)
RETURNS TABLE(start_min numeric,end_min numeric) LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE u jsonb; from_time text; to_time text; match_day boolean; all_day boolean; weekday text:=lower(trim(to_char(p_date,'Day')));
BEGIN
 IF jsonb_typeof(p_raw)<>'array' THEN RETURN; END IF;
 FOR u IN SELECT value FROM jsonb_array_elements(p_raw) LOOP
  from_time:=NULL; to_time:=NULL; match_day:=false; all_day:=false;
  IF u ? 'booked_date' THEN
   match_day:=u->>'booked_date'=p_date::text; all_day:=coalesce((u->>'all_day')::boolean,false);
   from_time:=u->>'booked_start_time'; to_time:=u->>'booked_end_time';
  ELSIF u ? 'days_of_week' THEN
   match_day:=u->'days_of_week' ? weekday; all_day:=coalesce((u->>'all_day')::boolean,false);
   from_time:=u->>'booked_start_time'; to_time:=u->>'booked_end_time';
  ELSIF u ? 'day_of_week' THEN
   match_day:=lower(u->>'day_of_week')=weekday; all_day:=coalesce((u->>'all_day')::boolean,false);
   from_time:=u->>'booked_start_time'; to_time:=u->>'booked_end_time';
  ELSIF u ? 'start_date' AND u ? 'end_date' THEN
   match_day:=p_date BETWEEN (u->>'start_date')::date AND (u->>'end_date')::date;
   all_day:=coalesce((u->>'range_all_day')::boolean,false);
   from_time:=u->>'range_start_time'; to_time:=u->>'range_end_time';
  END IF;
  IF match_day THEN
   IF all_day OR from_time IS NULL THEN start_min:=0; end_min:=1440;
   ELSE start_min:=extract(epoch FROM from_time::time)/60; end_min:=CASE WHEN to_time IS NULL THEN 1440 ELSE extract(epoch FROM to_time::time)/60 END; END IF;
   IF start_min>=end_min THEN start_min:=0; end_min:=1440; END IF; RETURN NEXT;
  END IF;
 END LOOP;
EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow THEN
 -- Malformed availability cannot be interpreted as free.
 start_min:=0; end_min:=1440; RETURN NEXT;
END $$;

-- BEGIN class-time instructor eligibility
-- Instructor.status / enabled describe the instructor NOW. The standard Trainer
-- Reallocation flow must judge an instructor at the time of the AFFECTED CLASS.
-- What the existing data can and cannot say about the future:
--  * status / enabled: current only. instructor_status_log is a history of PAST
--    changes (the audit_instructor_coverage_status trigger writes it on every
--    change); it never holds a future status.
--  * instructor_leave_request (approved) and "Instructor Unavailability" are the
--    only dated records of unavailability.
-- Nothing recorded says when a break ends or when an inactive instructor will be
-- activated, and none is ever assumed. A future status is taken ONLY from an
-- explicit recorded change in instructor_status_schedule below. With no record,
-- the answer for any time is the current status: a non-active instructor is
-- excluded, never assumed to return.
CREATE TABLE IF NOT EXISTS public.instructor_status_schedule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instructor_id uuid NOT NULL REFERENCES public."Instructor"(id_instructor) ON DELETE CASCADE,
  -- The instant the new status begins (an absolute time, not a date).
  effective_at timestamptz NOT NULL,
  new_status text NOT NULL CHECK (new_status IN ('active','on_break','inactive','suspended','offboarded')),
  recorded_by text,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  note text
);
CREATE INDEX IF NOT EXISTS idx_instructor_status_schedule_instructor
  ON public.instructor_status_schedule (instructor_id, effective_at);
ALTER TABLE public.instructor_status_schedule ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.instructor_status_schedule FROM PUBLIC,anon;
DROP POLICY IF EXISTS "Admins manage instructor_status_schedule" ON public.instructor_status_schedule;
CREATE POLICY "Admins manage instructor_status_schedule" ON public.instructor_status_schedule FOR ALL USING (EXISTS (
  SELECT 1 FROM public."Admin" WHERE "Admin".phone = auth.jwt()->>'phone' AND ("Admin".is_admin = true OR "Admin".is_super_admin = true)));
GRANT SELECT,INSERT,UPDATE,DELETE ON public.instructor_status_schedule TO authenticated;
GRANT ALL ON public.instructor_status_schedule TO service_role;

-- A recorded change still describes the instructor only if the status has not
-- actually been changed since it was recorded: any later real change (the log is
-- written by a trigger on every status change, from the UI or SQL) supersedes it.
CREATE OR REPLACE FUNCTION public.trainer_recorded_status_changes(p_instructor uuid)
RETURNS TABLE(effective_at timestamptz,new_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT s.effective_at,s.new_status FROM public.instructor_status_schedule s
 WHERE s.instructor_id=p_instructor
  AND NOT EXISTS(SELECT 1 FROM public.instructor_status_log l WHERE l.instructor_id=p_instructor AND l.changed_at>s.recorded_at)
$$;

-- The instructor's status at an instant: the latest applicable recorded change
-- that has taken effect by then, otherwise the current status. enabled=false is
-- inactive, as in the existing assignment check.
CREATE OR REPLACE FUNCTION public.trainer_status_at(p_instructor uuid,p_at timestamptz)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT coalesce(
  (SELECT c.new_status FROM public.trainer_recorded_status_changes(p_instructor) c WHERE c.effective_at<=p_at ORDER BY c.effective_at DESC LIMIT 1),
  (SELECT CASE WHEN i.enabled=false THEN 'inactive'
     WHEN lower(btrim(coalesce(i.status,'active'))) IN ('active','on_break','inactive','suspended','offboarded') THEN lower(btrim(coalesce(i.status,'active')))
     ELSE 'inactive' END
   FROM public."Instructor" i WHERE i.id_instructor=p_instructor))
$$;

-- TRUE only when the instructor is confirmed ACTIVE for the WHOLE class and has no
-- approved leave overlapping ANY part of it:
--  * active at the class start, and no recorded change away from active before it ends;
--  * no approved leave on that date whose hours overlap the class (leave without
--    usable hours is treated as overlapping). Pending / rejected / cancelled leave
--    never counts. No travel buffer here: the buffer is a scheduling check made
--    separately on the assigned slot.
-- Unknown or incomplete input is FALSE.
CREATE OR REPLACE FUNCTION public.trainer_available_at_class_time(p_instructor uuid,p_date date,p_start time,p_end time)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT coalesce(
  p_date IS NOT NULL AND p_start IS NOT NULL AND p_end IS NOT NULL AND p_start<p_end
  AND EXISTS(SELECT 1 FROM public."Instructor" WHERE id_instructor=p_instructor)
  AND public.trainer_status_at(p_instructor,(p_date+p_start) AT TIME ZONE 'Asia/Kolkata')='active'
  AND NOT EXISTS(SELECT 1 FROM public.trainer_recorded_status_changes(p_instructor) c
    WHERE c.effective_at>(p_date+p_start) AT TIME ZONE 'Asia/Kolkata' AND c.effective_at<(p_date+p_end) AT TIME ZONE 'Asia/Kolkata' AND c.new_status<>'active')
  AND NOT EXISTS(SELECT 1 FROM public.instructor_leave_request r WHERE r.instructor_id=p_instructor AND r.status='approved'
    AND p_date BETWEEN r.from_date AND r.to_date
    AND (r.all_day OR r.start_time IS NULL OR r.end_time IS NULL OR (r.start_time<p_end AND p_start<r.end_time))),
  false)
$$;
REVOKE ALL ON FUNCTION public.trainer_recorded_status_changes(uuid),public.trainer_status_at(uuid,timestamptz),
 public.trainer_available_at_class_time(uuid,date,time,time) FROM PUBLIC,anon,authenticated,service_role;
-- END class-time instructor eligibility

-- p_affected: the class being reallocated. Non-NULL ONLY for the standard Trainer
-- Reallocation assignment (via assign_trainer_slot_standard below), which (1) judges
-- the instructor at the affected class time instead of by current status, and (2) no
-- longer treats service area, vehicle, transmission or language as blockers. Every
-- other caller passes NULL and is validated exactly as before (leave replacement,
-- Manual Recovery, requests).
CREATE FUNCTION public.phase0_assignment_rejection(p_schedule public."Schedule",p_instructor uuid,p_automatic boolean DEFAULT true,p_affected public."Schedule" DEFAULT NULL)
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

-- Keep the existing context implementation/history. Patch the boundary to use
-- the actual enrollment, expose known preferences, and fail closed on payment.
ALTER FUNCTION public.get_trainer_reallocation_context(bigint,date) RENAME TO phase0_original_reallocation_context;
CREATE FUNCTION public.get_trainer_reallocation_context(p_schedule_id bigint,p_today date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public AS $$
DECLARE payload jsonb; s "Schedule"; e enrollment; instructors jsonb;
BEGIN
 SELECT * INTO STRICT s FROM "Schedule" WHERE id=p_schedule_id;
 payload:=public.phase0_original_reallocation_context(p_schedule_id,p_today)->'context';
 SELECT * INTO e FROM enrollment WHERE id=public.phase0_schedule_enrollment(s);
 -- available_at_class_time / status_at_class: judged at the AFFECTED class (see
 -- trainer_available_at_class_time). Part of the payload, so a change to status or
 -- leave also changes the fingerprint the assignment re-checks.
 SELECT jsonb_agg(item||jsonb_build_object('gender',to_jsonb(i)->'gender',
  'available_at_class_time',public.trainer_available_at_class_time(i.id_instructor,s.date,s.start_time,s.end_time),
  'status_at_class',public.trainer_status_at(i.id_instructor,(s.date+s.start_time) AT TIME ZONE 'Asia/Kolkata'))) INTO instructors
 FROM jsonb_array_elements(payload->'instructors') item JOIN "Instructor" i ON i.id_instructor=(item->>'id_instructor')::uuid;
 payload:=payload||jsonb_build_object('instructors',coalesce(instructors,'[]'),
  'enrollment',CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object('id',e.id,'status',e.status,'vehicle_type',e.vehicle_type,'payment_status',e.payment_status) END,
  'schedule',(payload->'schedule')||jsonb_build_object('ended_at',s.ended_at,'booking_id',s.booking_id),
  'payment_locked',coalesce((payload->>'payment_locked')::boolean,false) OR NOT public.phase0_payment_eligible(s),
  'female_preference',coalesce((SELECT female_instructor_preference FROM booking WHERE id=s.booking_id),false));
 RETURN jsonb_build_object('context',payload,'fingerprint',md5(payload::text));
END $$;
ALTER FUNCTION public.get_trainer_coverage(uuid) RENAME TO phase0_original_trainer_coverage;
CREATE FUNCTION public.get_trainer_coverage(p_instructor_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
DECLARE payload jsonb; schedules jsonb; learners jsonb;
BEGIN
 payload:=public.phase0_original_trainer_coverage(p_instructor_id); IF payload IS NULL THEN RETURN NULL; END IF;
 SELECT coalesce(jsonb_agg(item),'[]') INTO schedules FROM jsonb_array_elements(payload->'schedules') item
 JOIN "Schedule" s ON s.id=(item->>'id')::bigint WHERE public.phase0_payment_eligible(s);
 SELECT coalesce(jsonb_agg(item),'[]') INTO learners FROM jsonb_array_elements(payload->'learners') item
 WHERE EXISTS(SELECT 1 FROM jsonb_array_elements(schedules) s WHERE s->>'learner_id'=item->>'id');
 RETURN payload||jsonb_build_object('schedules',schedules,'learners',learners);
END $$;
CREATE OR REPLACE FUNCTION public.trainer_decision_affected_schedules(p_instructor uuid,p_learner uuid)
RETURNS SETOF bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT s.id FROM "Schedule" s JOIN "Instructor" i ON i.id_instructor=s.instructor_id JOIN "Learner" l ON l.id=s.learner_id
 WHERE i.id_instructor=p_instructor AND l.id=p_learner AND l.enabled IS DISTINCT FROM false AND public.phase0_payment_eligible(s)
 AND (s.status IN ('booked','reschedule_requested') OR (s.status='cancelled' AND EXISTS(SELECT 1 FROM trainer_reallocation r WHERE r.schedule_id=s.id AND r.status IN ('rejected','expired'))))
 AND s."isTentative" IS DISTINCT FROM true AND s.started_at IS NULL AND s.start_time<s.end_time
 AND (s.date+s.start_time) AT TIME ZONE 'Asia/Kolkata'>now()
 AND (i.status IN ('on_break','inactive') OR EXISTS(SELECT 1 FROM instructor_leave_request r WHERE r.instructor_id=i.id_instructor AND r.status='approved'
   AND s.date BETWEEN r.from_date AND r.to_date AND (r.all_day OR (r.start_time<r.end_time AND r.start_time<s.end_time AND s.start_time<r.end_time)))) ORDER BY s.id
$$;
CREATE FUNCTION public.get_ops_replacement_context(p_schedule_id bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF NOT public.phase0_can_manage() THEN RAISE EXCEPTION 'Scheduling permission required' USING ERRCODE='42501'; END IF;
 IF EXISTS(SELECT 1 FROM trainer_reallocation_decision d JOIN "Schedule" s ON s.learner_id=d.learner_id AND s.instructor_id=d.instructor_id
   WHERE s.id=p_schedule_id AND d.closed_at IS NULL AND s.id=ANY(d.affected_schedule_ids) AND d.state<>'NEW_INSTRUCTOR') THEN
  RAISE EXCEPTION 'Learner decision does not permit replacement search' USING ERRCODE='23514'; END IF;
 RETURN public.get_trainer_reallocation_context(p_schedule_id,(now() AT TIME ZONE 'Asia/Kolkata')::date);
END $$;
CREATE FUNCTION public.get_leave_affected_classes(p_leave_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF NOT public.phase0_can_manage() THEN RAISE EXCEPTION 'Scheduling permission required' USING ERRCODE='42501'; END IF;
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',s.id,'instructor_id',s.instructor_id,'date',s.date,'start_time',s.start_time,'end_time',s.end_time,'status',s.status,
  'learner_id',s.learner_id,'Learner',jsonb_build_object('name',l.name,'phone',l.phone,'area',l.area),'Lesson',jsonb_build_object('number',lesson.number)))
  FROM instructor_leave_request r JOIN "Schedule" s ON s.instructor_id=r.instructor_id JOIN "Learner" l ON l.id=s.learner_id LEFT JOIN "Lesson" lesson ON lesson.id=s.lesson_id
  WHERE r.id=p_leave_id AND s.status='booked' AND s.started_at IS NULL AND s."isTentative" IS DISTINCT FROM true AND l.enabled IS DISTINCT FROM false
   AND s.date BETWEEN r.from_date AND r.to_date AND (s.date+s.start_time) AT TIME ZONE 'Asia/Kolkata'>now()
   AND (r.all_day OR (r.start_time<s.end_time AND s.start_time<r.end_time)) AND public.phase0_payment_eligible(s)), '[]');
END $$;

CREATE FUNCTION public.ops_apply_schedule_changes(p_changes jsonb,p_reason_code text,p_responsible_party text DEFAULT 'unknown',p_note text DEFAULT NULL,p_automatic boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE item jsonb; old_row "Schedule"; target "Schedule"; why text; result jsonb:='[]'; context text; req reschedule_requests; request_context text; operation uuid:=gen_random_uuid();
BEGIN
 IF NOT public.phase0_can_manage() THEN RAISE EXCEPTION 'Scheduling permission required' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM cancel_reasons WHERE code=p_reason_code AND active) THEN RAISE EXCEPTION 'Invalid/inactive change reason'; END IF;
 IF p_responsible_party NOT IN ('instructor','learner','operations','system','unknown') OR p_responsible_party IS NULL THEN RAISE EXCEPTION 'Invalid responsible party'; END IF;
 IF jsonb_typeof(p_changes) IS DISTINCT FROM 'array' OR jsonb_array_length(p_changes) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Supply 1 to 100 class changes'; END IF;
 IF (SELECT count(DISTINCT (value->>'id')::bigint) FROM jsonb_array_elements(p_changes))<>jsonb_array_length(p_changes) THEN RAISE EXCEPTION 'Duplicate class change'; END IF;
 PERFORM pg_advisory_xact_lock(730093001);
 -- Same lock order as the existing assignment operation. Availability and payment
 -- cannot change between a validation and the atomic commit, including direct writers.
 LOCK TABLE "Instructor","Learner",instructor_service_zones,instructor_leave_request,"Instructor Unavailability",enrollment,"Courses","Lesson",payment,schedule_preferences,app_settings,trainer_reallocation,trainer_reallocation_event IN SHARE ROW EXCLUSIVE MODE;
 context:=current_setting('phase0.change_context',true);
 request_context:=nullif(current_setting('phase0.request_id',true),'');
 PERFORM set_config('phase0.change_context',jsonb_build_object('actor_id',auth.uid(),'initiator','operations','responsible_party',p_responsible_party,
  'reason_code',p_reason_code,'note',p_note,'request_id',request_context,'operation_id',operation,
  'source',CASE WHEN p_automatic THEN 'leave_replacement' WHEN request_context IS NOT NULL THEN 'ops_request_fulfillment' ELSE 'ops_direct' END)::text,true);
 FOR item IN SELECT value FROM jsonb_array_elements(p_changes) ORDER BY (value->>'id')::bigint LOOP
  SELECT * INTO STRICT old_row FROM "Schedule" WHERE id=(item->>'id')::bigint FOR UPDATE;
  IF item->'expected' IS NULL OR NOT (item->'expected' ?& ARRAY['instructor_id','date','start_time','end_time','status']) OR NOT public.phase0_schedule_snapshot(old_row) @> (item->'expected') THEN RAISE EXCEPTION 'Class changed. Refresh before retrying' USING ERRCODE='40001'; END IF;
  IF old_row."isTentative" IS TRUE THEN RAISE EXCEPTION 'Use the tentative schedule workflow'; END IF;
  IF coalesce(old_row.status,'') NOT IN ('booked','reschedule_requested','pending_payment') OR old_row.started_at IS NOT NULL OR old_row.ended_at IS NOT NULL THEN RAISE EXCEPTION 'Class has already started or has a final outcome'; END IF;
  IF EXISTS(SELECT 1 FROM trainer_reallocation WHERE schedule_id=old_row.id AND status='awaiting_acceptance') THEN RAISE EXCEPTION 'Existing assignment is awaiting trainer acceptance'; END IF;
  IF EXISTS(SELECT 1 FROM trainer_reallocation_decision d WHERE d.learner_id=old_row.learner_id AND d.instructor_id=old_row.instructor_id AND d.closed_at IS NULL
    AND old_row.id=ANY(d.affected_schedule_ids) AND d.state<>'NEW_INSTRUCTOR') AND (item->>'instructor_id')::uuid IS DISTINCT FROM old_row.instructor_id THEN
    RAISE EXCEPTION 'Learner decision does not permit instructor replacement' USING ERRCODE='23514'; END IF;
  target:=old_row;
  target.instructor_id:=coalesce((item->>'instructor_id')::uuid,old_row.instructor_id);
  target.date:=coalesce((item->>'date')::date,old_row.date); target.start_time:=coalesce((item->>'start_time')::time,old_row.start_time);
  target.end_time:=coalesce((item->>'end_time')::time,old_row.end_time);
  IF target.end_time-target.start_time<>old_row.end_time-old_row.start_time THEN RAISE EXCEPTION 'Preserve the class duration'; END IF;
  PERFORM public.phase0_require_payment(target);
  -- Transmission matching must compare against the OLD instructor, not target.
  target.instructor_id:=old_row.instructor_id;
  why:=public.phase0_assignment_rejection(target,coalesce((item->>'instructor_id')::uuid,old_row.instructor_id),p_automatic);
  IF why IS NOT NULL THEN RAISE EXCEPTION 'Replacement unavailable: %',why USING ERRCODE='23514'; END IF;
  UPDATE "Schedule" SET instructor_id=coalesce((item->>'instructor_id')::uuid,old_row.instructor_id),date=target.date,start_time=target.start_time,end_time=target.end_time,
    calendar_sequence=coalesce(calendar_sequence,0)+CASE WHEN ROW(old_row.instructor_id,old_row.date,old_row.start_time,old_row.end_time)
      IS DISTINCT FROM ROW(coalesce((item->>'instructor_id')::uuid,old_row.instructor_id),target.date,target.start_time,target.end_time) THEN 1 ELSE 0 END
    WHERE id=old_row.id RETURNING * INTO target;
  result:=result||(public.phase0_schedule_snapshot(target)||jsonb_build_object('previous_schedule',public.phase0_schedule_snapshot(old_row)));
 END LOOP;
 IF NOT p_automatic AND request_context IS NULL THEN
  -- Close direct-move requests only when EVERY requested lesson actually moved.
  -- Associate duplicate matching requests without multiplying class events.
  FOR req IN SELECT r.* FROM reschedule_requests r WHERE r.status='pending' AND r.type IN ('reschedule','lesson10') AND cardinality(r.lesson_ids)>0
   AND NOT EXISTS(SELECT 1 FROM unnest(r.lesson_ids) lesson WHERE NOT EXISTS(
    SELECT 1 FROM schedule_change_event ev JOIN jsonb_array_elements(result) committed ON ev.schedule_id=(committed->>'id')::bigint
    WHERE ev.event_kind IN ('reschedule','reassignment_reschedule') AND ev.operation_id=operation AND ev.actor_id=auth.uid()
      AND ev.learner_id=r.learner_id AND (r.enrollment_id IS NULL OR r.enrollment_id=ev.enrollment_id)
      AND ev.new_schedule->>'lesson_id'=lesson AND ev.source='ops_direct')) FOR UPDATE LOOP
   UPDATE reschedule_requests SET status='completed',updated_at=now() WHERE id=req.id;
   UPDATE schedule_change_event ev SET request_actor_id=CASE WHEN ev.request_id IS NULL THEN req.initiated_by ELSE ev.request_actor_id END,
    request_initiator=CASE WHEN ev.request_id IS NULL THEN req.initiator ELSE ev.request_initiator END,
    request_id=coalesce(ev.request_id,req.id),related_request_ids=array_append(ev.related_request_ids,req.id)
    WHERE ev.operation_id=operation AND ev.actor_id=auth.uid() AND ev.source='ops_direct' AND ev.event_kind IN ('reschedule','reassignment_reschedule')
    AND EXISTS(SELECT 1 FROM jsonb_array_elements(result) committed WHERE ev.schedule_id=(committed->>'id')::bigint)
    AND ev.learner_id=req.learner_id AND ev.new_schedule->>'lesson_id'=ANY(req.lesson_ids);
  END LOOP;
 END IF;
 PERFORM set_config('phase0.change_context',coalesce(context,''),true);
 RETURN result;
END $$;

-- Records a class that ALREADY TOOK PLACE (e.g. completed by hand, outside the OTP flow) on the date/time it
-- really happened, as ONE audited step: move the class to that slot and mark it completed. Ordinary
-- rescheduling must stay in the future and pass the availability rules; those rules answer "can this class be
-- booked?", which is the wrong question for something that already happened. What still applies: an unstarted
-- booked class, not future-dated, same duration, and neither the instructor nor the learner can be in two
-- classes at once. No OTP timestamps are written, so it stays "Manually Done" and never counts for payout.
CREATE FUNCTION public.ops_record_manual_completion(p_change jsonb,p_reason_code text,p_responsible_party text DEFAULT 'operations',p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE old_row "Schedule"; target "Schedule"; context text; operation uuid:=gen_random_uuid(); new_date date; new_start time; new_end time;
BEGIN
 IF NOT public.phase0_can_manage() THEN RAISE EXCEPTION 'Scheduling permission required' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM cancel_reasons WHERE code=p_reason_code AND active) THEN RAISE EXCEPTION 'Invalid/inactive change reason'; END IF;
 IF p_responsible_party NOT IN ('instructor','learner','operations','system','unknown') OR p_responsible_party IS NULL THEN RAISE EXCEPTION 'Invalid responsible party'; END IF;
 IF jsonb_typeof(p_change) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Supply the class and the date/time it took place'; END IF;
 PERFORM pg_advisory_xact_lock(730093001); -- Same key/order as every other scheduling writer.
 SELECT * INTO old_row FROM "Schedule" WHERE id=(p_change->>'id')::bigint FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Class not found'; END IF;
 IF p_change->'expected' IS NULL OR NOT (p_change->'expected' ?& ARRAY['instructor_id','date','start_time','end_time','status']) OR NOT public.phase0_schedule_snapshot(old_row) @> (p_change->'expected') THEN RAISE EXCEPTION 'Class changed. Refresh before retrying' USING ERRCODE='40001'; END IF;
 IF old_row."isTentative" IS TRUE THEN RAISE EXCEPTION 'Use the tentative schedule workflow'; END IF;
 IF coalesce(old_row.status,'') NOT IN ('booked','reschedule_requested') OR old_row.started_at IS NOT NULL OR old_row.ended_at IS NOT NULL THEN RAISE EXCEPTION 'Only a booked class that has not started can be recorded as completed'; END IF;
 new_date:=(p_change->>'date')::date; new_start:=(p_change->>'start_time')::time; new_end:=(p_change->>'end_time')::time;
 IF new_date IS NULL OR new_start IS NULL OR new_end IS NULL OR new_start>=new_end THEN RAISE EXCEPTION 'Invalid class interval' USING ERRCODE='23514'; END IF;
 IF new_end-new_start<>old_row.end_time-old_row.start_time THEN RAISE EXCEPTION 'Preserve the class duration'; END IF;
 IF (new_date+new_start) AT TIME ZONE 'Asia/Kolkata'>now() THEN RAISE EXCEPTION 'This class has not started yet; only a class that already took place can be recorded as completed' USING ERRCODE='23514'; END IF;
 IF old_row.instructor_id IS NOT NULL AND EXISTS(SELECT 1 FROM "Schedule" s WHERE s.id<>old_row.id AND s.instructor_id=old_row.instructor_id AND s.date=new_date
   AND public.schedule_blocks_instructor(s.status) AND s.start_time<new_end AND new_start<s.end_time) THEN
  RAISE EXCEPTION 'The instructor already has another class at that time' USING ERRCODE='23P01'; END IF;
 IF old_row.learner_id IS NOT NULL AND EXISTS(SELECT 1 FROM "Schedule" s WHERE s.id<>old_row.id AND s.learner_id=old_row.learner_id AND s.date=new_date
   AND public.schedule_blocks_instructor(s.status) AND s.start_time<new_end AND new_start<s.end_time) THEN
  RAISE EXCEPTION 'The learner already has another class at that time' USING ERRCODE='23P01'; END IF;
 context:=current_setting('phase0.change_context',true);
 PERFORM set_config('phase0.change_context',jsonb_build_object('actor_id',auth.uid(),'initiator','operations','responsible_party',p_responsible_party,
  'reason_code',p_reason_code,'note',p_note,'operation_id',operation,'source','manual_completion')::text,true);
 UPDATE "Schedule" SET date=new_date,start_time=new_start,end_time=new_end,status='completed',
   calendar_sequence=coalesce(calendar_sequence,0)+CASE WHEN ROW(old_row.date,old_row.start_time,old_row.end_time)
     IS DISTINCT FROM ROW(new_date,new_start,new_end) THEN 1 ELSE 0 END
   WHERE id=old_row.id RETURNING * INTO target;
 PERFORM set_config('phase0.change_context',coalesce(context,''),true);
 RETURN public.phase0_schedule_snapshot(target)||jsonb_build_object('previous_schedule',public.phase0_schedule_snapshot(old_row));
END $$;
REVOKE ALL ON FUNCTION public.ops_record_manual_completion(jsonb,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.ops_record_manual_completion(jsonb,text,text,text) TO authenticated;

CREATE TABLE public.schedule_request_execution (
 request_id uuid PRIMARY KEY REFERENCES public.reschedule_requests(id),
 actor_id uuid NOT NULL, fingerprint text NOT NULL,
 result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schedule_request_execution ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.schedule_request_execution FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.schedule_request_execution TO service_role;
CREATE FUNCTION public.ops_fulfill_schedule_request(p_request_id uuid,p_course_id uuid,p_slots jsonb,p_reason_code text DEFAULT 'ops_reschedule',p_responsible_party text DEFAULT 'unknown',p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE req reschedule_requests; item jsonb; old_row "Schedule"; new_row "Schedule"; ids bigint[]; e enrollment; lesson uuid;
 changes jsonb:='[]'; result jsonb:='[]'; stored schedule_request_execution; fingerprint text; context text; prior_request text;
BEGIN
 IF NOT public.phase0_can_manage() THEN RAISE EXCEPTION 'Scheduling permission required' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM cancel_reasons WHERE code=p_reason_code AND active) THEN RAISE EXCEPTION 'Invalid/inactive change reason'; END IF;
 IF jsonb_typeof(p_slots) IS DISTINCT FROM 'array' OR jsonb_array_length(p_slots) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid requested slots'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_slots) slot WHERE jsonb_typeof(slot) IS DISTINCT FROM 'object'
  OR nullif(slot->>'lesson_id','') IS NULL OR nullif(slot->>'instructor_id','') IS NULL OR nullif(slot->>'date','') IS NULL
  OR nullif(slot->>'start_time','') IS NULL OR nullif(slot->>'end_time','') IS NULL) THEN RAISE EXCEPTION 'Complete class identities and intervals required'; END IF;
 IF p_responsible_party IS NULL OR p_responsible_party NOT IN ('instructor','learner','operations','system','unknown') THEN RAISE EXCEPTION 'Invalid responsible party'; END IF;
 PERFORM pg_advisory_xact_lock(730093001);
 SELECT * INTO STRICT req FROM reschedule_requests WHERE id=p_request_id FOR UPDATE;
 fingerprint:=md5(jsonb_build_object('slots',p_slots,'course_id',p_course_id,'reason',p_reason_code,'party',p_responsible_party,'note',p_note)::text);
 SELECT * INTO stored FROM schedule_request_execution WHERE request_id=req.id;
 IF FOUND THEN IF stored.fingerprint<>fingerprint THEN RAISE EXCEPTION 'Request already committed with different slots' USING ERRCODE='40001'; END IF; RETURN stored.result; END IF;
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

-- Retain installed assignment/case behavior, adding mandatory metadata/context.
ALTER FUNCTION public.assign_trainer_slot(bigint,uuid,date,time,time,text,uuid,date,text) RENAME TO phase0_original_assign_trainer_slot;
-- Keep the exact 9-argument signature: other migrations/scripts patch and hash this
-- function by it. The standard Trainer Reallocation flow is flagged for the duration
-- of its own transaction by assign_trainer_slot_standard below, which this function
-- reads via phase0.standard_reallocation instead of taking a new parameter.
CREATE FUNCTION public.assign_trainer_slot(p_schedule_id bigint,p_replacement_id uuid,p_date date,p_start time,p_end time,p_reason text,p_actor uuid,p_today date,p_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE original "Schedule"; target "Schedule"; ctx text; reason text; result jsonb; why text;
BEGIN
 IF p_actor IS NULL OR NOT EXISTS(SELECT 1 FROM auth.users WHERE id=p_actor) THEN RAISE EXCEPTION 'Known actor required'; END IF;
 IF auth.role() IS DISTINCT FROM 'service_role' AND auth.uid() IS DISTINCT FROM p_actor THEN RAISE EXCEPTION 'Untrusted assignment actor' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(730093001);
 LOCK TABLE "Instructor","Learner",instructor_service_zones,instructor_leave_request,instructor_status_schedule,instructor_status_log,"Instructor Unavailability",enrollment,"Courses","Lesson",payment,schedule_preferences,app_settings,trainer_reallocation,trainer_reallocation_event IN SHARE ROW EXCLUSIVE MODE;
 SELECT * INTO STRICT original FROM "Schedule" WHERE id=p_schedule_id FOR UPDATE;
 target:=original; target.date:=p_date; target.start_time:=p_start; target.end_time:=p_end;
 PERFORM public.phase0_require_payment(target);
 -- Standard Trainer Reallocation only (flagged by assign_trainer_slot_standard): judged
 -- at the affected class time, without a service-area / vehicle / transmission /
 -- language blocker. Every other caller keeps the strict automatic validation.
 why:=public.phase0_assignment_rejection(target,p_replacement_id,true,
  CASE WHEN coalesce(current_setting('phase0.standard_reallocation',true),'')='on' THEN original ELSE NULL END);
 IF why IS NOT NULL THEN RAISE EXCEPTION 'Replacement unavailable: %',why; END IF;
 SELECT code INTO reason FROM cancel_reasons WHERE active AND category='reassignment' AND (code=p_reason OR display_name=p_reason) LIMIT 1;
 ctx:=current_setting('phase0.change_context',true);
 PERFORM set_config('phase0.change_context',jsonb_build_object('actor_id',p_actor,'initiator','operations','responsible_party','unknown','reason_code',coalesce(reason,'legacy_reallocation'),'note',p_reason,'source','existing_reallocation')::text,true);
 result:=public.phase0_original_assign_trainer_slot(p_schedule_id,p_replacement_id,p_date,p_start,p_end,p_reason,p_actor,p_today,p_fingerprint);
 PERFORM set_config('phase0.change_context',coalesce(ctx,''),true); RETURN result;
END $$;
-- Standard Trainer Reallocation (Affected Learners) assignment. Same arguments, same
-- locks, same fresh-fingerprint check and same audit as assign_trainer_slot above: it
-- only flags the transaction so that function validates at the AFFECTED class time
-- without a service-area / vehicle / transmission / language blocker. The flag is
-- local to this transaction and always cleared before returning (even on error, via
-- the exception handler), so it can never leak into another call on the same
-- connection. Manual Recovery and every other flow keep calling assign_trainer_slot
-- directly and are validated exactly as before.
CREATE FUNCTION public.assign_trainer_slot_standard(p_schedule_id bigint,p_replacement_id uuid,p_date date,p_start time,p_end time,p_reason text,p_actor uuid,p_today date,p_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE result jsonb;
BEGIN
 PERFORM set_config('phase0.standard_reallocation','on',true);
 result:=public.assign_trainer_slot(p_schedule_id,p_replacement_id,p_date,p_start,p_end,p_reason,p_actor,p_today,p_fingerprint);
 PERFORM set_config('phase0.standard_reallocation','',true);
 RETURN result;
EXCEPTION WHEN OTHERS THEN
 PERFORM set_config('phase0.standard_reallocation','',true);
 RAISE;
END $$;
-- Existing learner booking moves retain unpaid HOLD movement, not reassignment.
ALTER FUNCTION public.change_booking_slot(uuid,bigint,date,time) RENAME TO phase0_original_change_booking_slot;
CREATE FUNCTION public.change_booking_slot(p_booking_id uuid,p_schedule_id bigint,p_new_date date,p_new_start time) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE ctx text; result jsonb;
BEGIN
 ctx:=current_setting('phase0.change_context',true);
 PERFORM set_config('phase0.change_context',jsonb_build_object('initiator','learner','responsible_party','unknown','reason_code','booking_slot_change','source','booking_slot_change','booking_id',p_booking_id)::text,true);
 result:=public.phase0_original_change_booking_slot(p_booking_id,p_schedule_id,p_new_date,p_new_start);
 PERFORM set_config('phase0.change_context',coalesce(ctx,''),true); RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.phase0_original_reallocation_context(bigint,date),public.phase0_original_trainer_coverage(uuid),
 public.phase0_original_assign_trainer_slot(bigint,uuid,date,time,time,text,uuid,date,text),public.phase0_original_change_booking_slot(uuid,bigint,date,time),
 public.phase0_assignment_rejection(public."Schedule",uuid,boolean,public."Schedule") FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.ops_apply_schedule_changes(jsonb,text,text,text,boolean),public.ops_fulfill_schedule_request(uuid,uuid,jsonb,text,text,text),
 public.get_ops_replacement_context(bigint),public.get_leave_affected_classes(uuid),public.get_trainer_reallocation_context(bigint,date),public.get_trainer_coverage(uuid),
 public.assign_trainer_slot(bigint,uuid,date,time,time,text,uuid,date,text),public.assign_trainer_slot_standard(bigint,uuid,date,time,time,text,uuid,date,text),
 public.change_booking_slot(uuid,bigint,date,time) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.ops_apply_schedule_changes(jsonb,text,text,text,boolean),public.ops_fulfill_schedule_request(uuid,uuid,jsonb,text,text,text),
 public.get_ops_replacement_context(bigint),public.get_leave_affected_classes(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_trainer_reallocation_context(bigint,date),public.get_trainer_coverage(uuid),
 public.assign_trainer_slot(bigint,uuid,date,time,time,text,uuid,date,text),public.assign_trainer_slot_standard(bigint,uuid,date,time,time,text,uuid,date,text),
 public.change_booking_slot(uuid,bigint,date,time) TO service_role;
