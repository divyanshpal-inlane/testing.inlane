-- Reactivation ends an old detection episode, not its audit/history. No
-- Schedule, reallocation case, event, payment or completed assignment is edited.
-- Instructor status auditing is atomic, including status changes outside the UI.
CREATE FUNCTION public.audit_instructor_coverage_status() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE previous text; current_status text;
BEGIN
 previous:=CASE WHEN OLD.status IN ('active','on_break','inactive','suspended','offboarded') THEN OLD.status
   WHEN OLD.enabled=false THEN 'inactive' ELSE 'active' END;
 current_status:=CASE WHEN NEW.status IN ('active','on_break','inactive','suspended','offboarded') THEN NEW.status
   WHEN NEW.enabled=false THEN 'inactive' ELSE 'active' END;
 IF previous IS DISTINCT FROM current_status THEN
   INSERT INTO public.instructor_status_log(instructor_id,old_status,new_status,changed_by)
   VALUES(NEW.id_instructor,previous,current_status,coalesce(auth.uid()::text,session_user));
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.audit_instructor_coverage_status() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER audit_instructor_coverage_status
 AFTER UPDATE OF status,enabled ON public."Instructor" FOR EACH ROW
 WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.enabled IS DISTINCT FROM NEW.enabled)
 EXECUTE FUNCTION public.audit_instructor_coverage_status();

CREATE FUNCTION public.trainer_coverage_reactivated_at(p_instructor_id uuid) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT coalesce(max(changed_at),'-infinity'::timestamptz)
 FROM public.instructor_status_log
 WHERE instructor_id=p_instructor_id AND new_status='active'
   AND old_status IN ('on_break','inactive','suspended','offboarded');
$$;
-- A completed coverage assignment must not depend on its source's status NOW.
-- The nearest status transition establishes the source's status at commitment.
CREATE FUNCTION public.trainer_coverage_unavailable_at(p_instructor_id uuid,p_at timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT public.trainer_coverage_unavailable(coalesce(
   (SELECT old_status FROM public.instructor_status_log WHERE instructor_id=p_instructor_id AND changed_at>p_at ORDER BY changed_at,id LIMIT 1),
   (SELECT new_status FROM public.instructor_status_log WHERE instructor_id=p_instructor_id AND changed_at<=p_at ORDER BY changed_at DESC,id DESC LIMIT 1),
   i.status),i.enabled)
 FROM public."Instructor" i WHERE i.id_instructor=p_instructor_id;
$$;
REVOKE ALL ON FUNCTION public.trainer_coverage_reactivated_at(uuid),public.trainer_coverage_unavailable_at(uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.trainer_coverage_reactivated_at(uuid),public.trainer_coverage_unavailable_at(uuid,timestamptz) TO postgres,supabase_admin;

-- Patch the existing canonical projection, not a parallel incident engine.
-- All three incident channels use the same return-to-active boundary. For
-- no-shows, the actual class time must also be new: reporting an old missed
-- class after reactivation cannot revive the old episode.
DO $patch$
DECLARE definition text; owner_name text; needle text; replacement text; signature text;
BEGIN
 signature:='public.trainer_coverage_signals(uuid)';
 SELECT pg_get_functiondef(p.oid),pg_get_userbyid(p.proowner) INTO definition,owner_name
 FROM pg_proc p WHERE p.oid=to_regprocedure(signature) AND p.prosecdef;
 IF definition IS NULL OR owner_name NOT IN ('postgres','supabase_admin') THEN RAISE EXCEPTION 'Unexpected coverage signals security boundary'; END IF;
 FOR needle,replacement IN SELECT * FROM (VALUES
   ($n$WITH reschedules AS ($n$,
    $r$WITH reactivation AS MATERIALIZED (SELECT public.trainer_coverage_reactivated_at(p_instructor_id) AS since), reschedules AS ($r$),
   ($n$AND e.event_kind IN ('reschedule','reassignment_reschedule')$n$,
    $r$AND e.occurred_at>(SELECT since FROM reactivation)
     AND e.event_kind IN ('reschedule','reassignment_reschedule')$r$),
   ($n$AND e.event_kind='outcome' AND e.responsible_party='instructor'$n$,
    $r$AND e.occurred_at>(SELECT since FROM reactivation)
     AND ((e.previous_schedule->>'date')::date+(e.previous_schedule->>'start_time')::time) AT TIME ZONE 'Asia/Kolkata'>(SELECT since FROM reactivation)
     AND e.event_kind='outcome' AND e.responsible_party='instructor'$r$),
   ($n$AND n.class_snapshot->>'instructor_id'=p_instructor_id::text$n$,
    $r$AND n.created_at>(SELECT since FROM reactivation)
     AND ((n.class_snapshot->>'date')::date+(n.class_snapshot->>'start_time')::time) AT TIME ZONE 'Asia/Kolkata'>(SELECT since FROM reactivation)
     AND n.class_snapshot->>'instructor_id'=p_instructor_id::text$r$)
 ) edits(old_text,new_text) LOOP
   IF (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN RAISE EXCEPTION 'Unknown incident boundary: inspect installed projection'; END IF;
   definition:=replace(definition,needle,replacement);
 END LOOP;
 EXECUTE definition;
 signature:='public.get_trainer_reallocation_progress(uuid)';
 SELECT pg_get_functiondef(p.oid),pg_get_userbyid(p.proowner) INTO definition,owner_name
 FROM pg_proc p WHERE p.oid=to_regprocedure(signature) AND p.prosecdef;
 IF definition IS NULL OR owner_name NOT IN ('postgres','supabase_admin') THEN RAISE EXCEPTION 'Unexpected coverage progress security boundary'; END IF;
 needle:='public.trainer_coverage_unavailable(original.status,original.enabled)';
 IF (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN RAISE EXCEPTION 'Unknown completed coverage anchor: inspect installed projection'; END IF;
 EXECUTE replace(definition,needle,$r$(public.trainer_coverage_unavailable_at(p_instructor_id,ev.occurred_at)
   OR EXISTS(SELECT 1 FROM public.trainer_reallocation completed_case
     WHERE completed_case.schedule_id=ev.schedule_id AND completed_case.learner_id=ev.learner_id
       AND completed_case.previous_instructor_id=p_instructor_id
       AND completed_case.replacement_instructor_id=ev.new_instructor_id
       AND completed_case.status IN ('reallocated','resolved')))$r$);
END $patch$;
