-- Phase 1 detection is a read projection of EXISTING Phase 0 records.
-- No new tracking/workflow table, counter writes, assignment or messaging.
DO $check$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public."Instructor"'::regclass
   AND conname='instructor_status_check' AND pg_get_constraintdef(oid)=$old$CHECK ((status = ANY (ARRAY['active'::text, 'on_break'::text, 'inactive'::text])))$old$) THEN
   RAISE EXCEPTION 'Unexpected instructor status constraint; inspect rather than replacing custom rules';
 END IF;
END $check$;
ALTER TABLE public."Instructor" DROP CONSTRAINT instructor_status_check;
ALTER TABLE public."Instructor" ADD CONSTRAINT instructor_status_check
 CHECK(status IN ('active','on_break','inactive','suspended','offboarded'));
COMMENT ON COLUMN public."Instructor".status IS 'active | on_break | inactive | suspended | offboarded. Coverage treats non-active states as unavailable. Existing On Break booking semantics are unchanged.';

CREATE FUNCTION public.trainer_coverage_unavailable(p_status text,p_enabled boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
 SELECT CASE WHEN p_status IN ('active','on_break','inactive','suspended','offboarded')
   THEN p_status<>'active' ELSE coalesce(p_enabled=false,false) END;
$$;
CREATE INDEX phase1_detection_pair_idx ON public.schedule_change_event(previous_instructor_id,learner_id)
 WHERE event_kind IN ('reschedule','reassignment_reschedule','outcome');

CREATE FUNCTION public.trainer_coverage_signals(p_instructor_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 WITH reschedules AS (
   SELECT e.learner_id,count(DISTINCT e.id) AS reschedule_count
   FROM public.schedule_change_event e
   WHERE e.previous_instructor_id=p_instructor_id AND e.learner_id IS NOT NULL
     AND e.event_kind IN ('reschedule','reassignment_reschedule')
     AND e.source NOT IN ('tentative_edit','booking_slot_change')
     AND e.previous_schedule->>'learner_id'=e.learner_id::text
     AND e.previous_schedule->>'instructor_id'=p_instructor_id::text
     AND e.previous_schedule->>'status' IN ('booked','reschedule_requested')
     AND e.new_schedule->>'status' IN ('booked','reschedule_requested')
     AND ROW(e.previous_schedule->>'date',e.previous_schedule->>'start_time',e.previous_schedule->>'end_time')
       IS DISTINCT FROM ROW(e.new_schedule->>'date',e.new_schedule->>'start_time',e.new_schedule->>'end_time')
   GROUP BY e.learner_id
 ), misses AS (
   -- Explicit fault only. System close-out with unknown responsibility is NOT
   -- evidence of trainer fault; a final status alone never implies it either.
   SELECT e.learner_id,e.schedule_id::text AS class_id
   FROM public.schedule_change_event e
   WHERE e.previous_instructor_id=p_instructor_id AND e.learner_id IS NOT NULL
     AND e.event_kind='outcome' AND e.responsible_party='instructor'
     AND e.responsible_instructor_id=p_instructor_id
     AND e.new_schedule->>'status'='missed'
     AND e.previous_schedule->>'instructor_id'=p_instructor_id::text
     AND e.previous_schedule->>'learner_id'=e.learner_id::text
   UNION
   -- Existing admin/self no-show reports are the explicit attribution path.
   -- Phase 0's immutable snapshot identifies the ORIGINAL pair, never today's
   -- mutable Schedule assignment. Legacy NULL snapshots cannot prove fault.
   SELECT l.id,n.schedule_id::text
   FROM public.schedule_no_show n JOIN public."Learner" l ON l.id::text=n.class_snapshot->>'learner_id'
   WHERE n.no_show_party='instructor' AND n.status IN ('open','resolved')
     AND n.class_snapshot->>'instructor_id'=p_instructor_id::text
     AND n.class_snapshot->>'id'=n.schedule_id::text
     AND n.class_snapshot->>'status' IN ('booked','reschedule_requested','missed')
     AND (n.class_snapshot->>'date'<(now() AT TIME ZONE 'Asia/Kolkata')::date::text
       OR (n.class_snapshot->>'date'=(now() AT TIME ZONE 'Asia/Kolkata')::date::text
         AND (n.class_snapshot->>'start_time')::time<(now() AT TIME ZONE 'Asia/Kolkata')::time))
 ), missed AS (
   SELECT learner_id,count(DISTINCT class_id) AS trainer_missed_count FROM misses GROUP BY learner_id
 ), pairs AS (
   SELECT coalesce(r.learner_id,m.learner_id) AS learner_id,
     coalesce(r.reschedule_count,0) AS reschedule_count,coalesce(m.trainer_missed_count,0) AS trainer_missed_count
   FROM reschedules r FULL JOIN missed m USING(learner_id)
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object('instructor_id',p_instructor_id,'learner_id',learner_id,
   'reschedule_count',reschedule_count,'trainer_missed_count',trainer_missed_count,'is_affected',true) ORDER BY learner_id),'[]'::jsonb)
 FROM pairs WHERE reschedule_count>=3 OR trainer_missed_count>=1;
$$;
REVOKE ALL ON FUNCTION public.trainer_coverage_unavailable(text,boolean),public.trainer_coverage_signals(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.trainer_coverage_unavailable(text,boolean),public.trainer_coverage_signals(uuid) TO postgres,supabase_admin;

-- Add the same private projection to the existing RPCs. Exact, metadata-only
-- patches retain owner, ACL, SECURITY DEFINER, configuration and all other code.
-- Fail atomically if the installed Phase 0 boundary differs; never replay it.
DO $patch$
DECLARE sig text; needle text; replacement text; definition text; owner_name text; definer boolean;
BEGIN
 FOR sig,needle,replacement IN SELECT * FROM (VALUES
  ('public.get_trainer_coverage(uuid)',
   $n$RETURN payload||jsonb_build_object('schedules',schedules,'learners',learners);$n$,
   $r$RETURN payload||jsonb_build_object('schedules',schedules,'learners',learners,'detection_signals',public.trainer_coverage_signals(p_instructor_id));$r$),
  ('public.get_trainer_reallocation_context(bigint,date)',
   $n$RETURN jsonb_build_object('context',payload,'fingerprint',md5(payload::text));$n$,
   $r$payload:=payload||jsonb_build_object('detection_signals',public.trainer_coverage_signals(s.instructor_id));
 RETURN jsonb_build_object('context',payload,'fingerprint',md5(payload::text));$r$),
  ('public.get_trainer_reallocation_progress(uuid)',
   $n$original.status IN ('on_break','inactive') OR (coalesce(original.status,'') NOT IN ('active','on_break','inactive') AND original.enabled=false)$n$,
   $r$public.trainer_coverage_unavailable(original.status,original.enabled) OR EXISTS(SELECT 1 FROM jsonb_array_elements(public.trainer_coverage_signals(p_instructor_id)) signal WHERE signal->>'learner_id'=ev.learner_id::text)$r$)
 ) AS edits(signature,old_text,new_text) LOOP
   SELECT pg_get_functiondef(p.oid),pg_get_userbyid(p.proowner),p.prosecdef INTO definition,owner_name,definer
   FROM pg_proc p WHERE p.oid=to_regprocedure(sig);
   IF definition IS NULL OR owner_name NOT IN ('postgres','supabase_admin') OR NOT definer THEN
     RAISE EXCEPTION 'Unexpected coverage function security boundary: %',sig;
   END IF;
   IF (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN
     RAISE EXCEPTION 'Expected exactly one known coverage boundary in %; inspect installed function',sig;
   END IF;
   EXECUTE replace(definition,needle,replacement);
 END LOOP;
END $patch$;
