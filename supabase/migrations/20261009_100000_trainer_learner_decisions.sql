-- Learner decisions only. Apply to LOCAL DB for development; no Schedule,
-- assignment, acceptance, booking, provider calls, cron, or instructor changes.
BEGIN;
CREATE TABLE public.trainer_reallocation_decision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  learner_id uuid NOT NULL REFERENCES public."Learner"(id),
  instructor_id uuid NOT NULL REFERENCES public."Instructor"(id_instructor),
  state text NOT NULL CHECK (state IN ('SAME_INSTRUCTOR','NEW_INSTRUCTOR','PENDING_RESPONSE')),
  availability_kind text NOT NULL CHECK (availability_kind IN ('temporary','permanent')),
  affected_schedule_ids bigint[] NOT NULL CHECK (cardinality(affected_schedule_ids) > 0),
  requested_at timestamptz NOT NULL DEFAULT now(),
  response_deadline timestamptz,
  responded_at timestamptz,
  notification_status text NOT NULL DEFAULT 'awaiting_template'
    CHECK (notification_status IN ('awaiting_template','not_needed')),
  requested_by uuid NOT NULL REFERENCES auth.users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CHECK ((availability_kind='temporary' AND response_deadline IS NOT NULL AND response_deadline=requested_at+interval '48 hours')
    OR (availability_kind='permanent' AND state='NEW_INSTRUCTOR' AND response_deadline IS NULL)),
  CHECK (state<>'PENDING_RESPONSE' OR responded_at IS NULL)
);
CREATE UNIQUE INDEX trainer_decision_open_unique ON public.trainer_reallocation_decision(learner_id,instructor_id) WHERE closed_at IS NULL;
ALTER TABLE public.trainer_reallocation_decision ENABLE ROW LEVEL SECURITY;
CREATE POLICY trainer_decision_read ON public.trainer_reallocation_decision FOR SELECT TO authenticated
  USING (public.can_reallocate_trainers() OR learner_id IN (SELECT public.current_scheduling_learner_ids()));
REVOKE ALL ON public.trainer_reallocation_decision FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.trainer_reallocation_decision TO authenticated;
GRANT ALL ON public.trainer_reallocation_decision TO service_role;

-- Same source-status and approved-leave criteria as affectedLearners(). Never
-- reads replacement instructors, zones, availability grids or candidate slots.
CREATE FUNCTION public.trainer_decision_affected_schedules(p_instructor uuid,p_learner uuid)
RETURNS SETOF bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT s.id FROM "Schedule" s JOIN "Instructor" i ON i.id_instructor=s.instructor_id
  JOIN "Learner" l ON l.id=s.learner_id
  WHERE i.id_instructor=p_instructor AND l.id=p_learner AND l.enabled IS DISTINCT FROM false
    AND EXISTS(SELECT 1 FROM enrollment e WHERE e.learner_id=l.id AND e.status='active')
    AND (s.status IN ('booked','reschedule_requested') OR (s.status='cancelled' AND EXISTS(
      SELECT 1 FROM trainer_reallocation r WHERE r.schedule_id=s.id AND r.status IN ('rejected','expired'))))
    AND s."isTentative" IS DISTINCT FROM true
    AND s.started_at IS NULL AND s.start_time<s.end_time
    AND (s.date+s.start_time) AT TIME ZONE 'Asia/Kolkata'>now()
    AND (CASE WHEN i.status IN ('active','on_break','inactive') THEN i.status
      WHEN i.enabled=false THEN 'inactive' ELSE 'active' END IN ('on_break','inactive')
      OR EXISTS(SELECT 1 FROM instructor_leave_request r WHERE r.instructor_id=i.id_instructor
        AND r.status='approved' AND s.date BETWEEN r.from_date AND r.to_date
        AND (r.all_day=true OR (r.start_time<r.end_time AND r.start_time<s.end_time AND s.start_time<r.end_time))))
  ORDER BY s.id;
$$;

CREATE FUNCTION public.prepare_trainer_decision(p_instructor_id uuid,p_learner_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE original "Instructor"; ids bigint[]; kind text; decision trainer_reallocation_decision;
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(public.can_reallocate_trainers(),false) THEN
    RAISE EXCEPTION 'Admin/Support access required' USING ERRCODE='42501'; END IF;
  SELECT * INTO original FROM "Instructor" WHERE id_instructor=p_instructor_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Instructor not found'; END IF;
  SELECT array_agg(id ORDER BY id) INTO ids FROM public.trainer_decision_affected_schedules(p_instructor_id,p_learner_id) id;
  IF ids IS NULL THEN RAISE EXCEPTION 'No affected upcoming classes for this learner'; END IF;
  kind:=CASE WHEN original.status='inactive' OR (coalesce(original.status,'') NOT IN ('active','on_break','inactive') AND original.enabled=false)
    THEN 'permanent' ELSE 'temporary' END;
  UPDATE trainer_reallocation_decision d SET closed_at=now(),updated_at=now()
    WHERE d.learner_id=p_learner_id AND d.instructor_id=p_instructor_id AND d.closed_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM public.trainer_decision_affected_schedules(p_instructor_id,p_learner_id) s WHERE s=ANY(d.affected_schedule_ids));
  INSERT INTO trainer_reallocation_decision(learner_id,instructor_id,state,availability_kind,affected_schedule_ids,
    response_deadline,requested_by)
  VALUES(p_learner_id,p_instructor_id,CASE WHEN kind='permanent' THEN 'NEW_INSTRUCTOR' ELSE 'PENDING_RESPONSE' END,
    kind,ids,CASE WHEN kind='temporary' THEN now()+interval '48 hours' END,auth.uid())
  ON CONFLICT(learner_id,instructor_id) WHERE closed_at IS NULL DO UPDATE SET
    affected_schedule_ids=(SELECT array_agg(DISTINCT x ORDER BY x) FROM unnest(trainer_reallocation_decision.affected_schedule_ids||EXCLUDED.affected_schedule_ids) x),
    -- Repeated preparation preserves the request, deadline and learner response.
    -- Permanent unavailability overrides waiting/keep-same, never the reverse.
    availability_kind=CASE WHEN kind='permanent' THEN kind ELSE trainer_reallocation_decision.availability_kind END,
    state=CASE WHEN kind='permanent' THEN 'NEW_INSTRUCTOR' ELSE trainer_reallocation_decision.state END,
    response_deadline=CASE WHEN kind='permanent' THEN NULL ELSE trainer_reallocation_decision.response_deadline END,
    notification_status=CASE WHEN kind='permanent' THEN 'awaiting_template' ELSE trainer_reallocation_decision.notification_status END,
    updated_at=now()
  RETURNING * INTO decision;
  RETURN to_jsonb(decision);
END;
$$;

CREATE FUNCTION public.get_my_trainer_decisions()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Sign in required' USING ERRCODE='42501'; END IF;
  RETURN coalesce((SELECT jsonb_agg(to_jsonb(d)||jsonb_build_object('instructor_name',i.name,
    'currently_affected',EXISTS(SELECT 1 FROM public.trainer_decision_affected_schedules(d.instructor_id,d.learner_id)),
    'currently_permanent',i.status='inactive' OR (coalesce(i.status,'') NOT IN ('active','on_break','inactive') AND i.enabled=false)) ORDER BY d.requested_at DESC)
    FROM trainer_reallocation_decision d JOIN "Instructor" i ON i.id_instructor=d.instructor_id
    WHERE d.closed_at IS NULL AND d.learner_id IN (SELECT public.current_scheduling_learner_ids())), '[]'::jsonb);
END;
$$;

CREATE FUNCTION public.respond_trainer_decision(p_id uuid,p_state text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE decision trainer_reallocation_decision; original "Instructor"; source_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Sign in required' USING ERRCODE='42501'; END IF;
  IF p_state IS NULL OR p_state NOT IN ('SAME_INSTRUCTOR','NEW_INSTRUCTOR') THEN RAISE EXCEPTION 'Invalid learner choice'; END IF;
  SELECT instructor_id INTO source_id FROM trainer_reallocation_decision
    WHERE id=p_id AND closed_at IS NULL AND learner_id IN (SELECT public.current_scheduling_learner_ids());
  IF NOT FOUND THEN RAISE EXCEPTION 'Decision not found or not owned by this learner' USING ERRCODE='42501'; END IF;
  SELECT * INTO original FROM "Instructor" WHERE id_instructor=source_id FOR SHARE;
  SELECT * INTO decision FROM trainer_reallocation_decision WHERE id=p_id FOR UPDATE;
  IF decision.availability_kind='permanent' OR original.status='inactive' OR
    (coalesce(original.status,'') NOT IN ('active','on_break','inactive') AND original.enabled=false) THEN
    RAISE EXCEPTION 'Permanently unavailable instructors do not require learner approval'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.trainer_decision_affected_schedules(source_id,decision.learner_id)) THEN
    RAISE EXCEPTION 'Original instructor is no longer unavailable for upcoming classes'; END IF;
  IF decision.state=p_state THEN RETURN to_jsonb(decision); END IF;
  IF decision.state<>'PENDING_RESPONSE' THEN RAISE EXCEPTION 'A learner response has already been recorded'; END IF;
  -- The deadline is an Operations follow-up deadline, not consent: overdue
  -- requests stay pending and may still receive an explicit learner response.
  UPDATE trainer_reallocation_decision SET state=p_state,responded_at=now(),updated_at=now(),notification_status='not_needed'
    WHERE id=p_id RETURNING * INTO decision;
  RETURN to_jsonb(decision);
END;
$$;

-- Mandatory server-side gate BEFORE the expensive replacement-context RPC.
CREATE FUNCTION public.get_trainer_decision_search_permission(p_schedule_id bigint)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT to_jsonb(d) FROM trainer_reallocation_decision d JOIN "Schedule" s ON s.learner_id=d.learner_id AND s.instructor_id=d.instructor_id
  JOIN "Instructor" i ON i.id_instructor=d.instructor_id
  WHERE d.closed_at IS NULL AND s.id=p_schedule_id AND s.id=ANY(d.affected_schedule_ids) AND d.state='NEW_INSTRUCTOR'
    -- A formerly permanent decision must not bypass a new temporary absence.
    AND (d.availability_kind='temporary' OR i.status='inactive' OR
      (coalesce(i.status,'') NOT IN ('active','on_break','inactive') AND i.enabled=false))
    AND s.id IN (SELECT public.trainer_decision_affected_schedules(d.instructor_id,d.learner_id));
$$;
-- End the decision episode on reactivation or permanent -> temporary status
-- transition. This only closes decision records, never touches appointments.
CREATE FUNCTION public.close_trainer_decision_episode() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE old_status text; new_status text;
BEGIN
  old_status:=CASE WHEN OLD.status IN ('active','on_break','inactive') THEN OLD.status WHEN OLD.enabled=false THEN 'inactive' ELSE 'active' END;
  new_status:=CASE WHEN NEW.status IN ('active','on_break','inactive') THEN NEW.status WHEN NEW.enabled=false THEN 'inactive' ELSE 'active' END;
  IF old_status<>new_status AND new_status='inactive' THEN
    UPDATE trainer_reallocation_decision SET state='NEW_INSTRUCTOR',availability_kind='permanent',
      response_deadline=NULL,notification_status='awaiting_template',updated_at=now()
      WHERE instructor_id=NEW.id_instructor AND closed_at IS NULL;
  ELSIF old_status<>new_status AND (new_status='active' OR old_status='inactive') THEN
    UPDATE trainer_reallocation_decision SET closed_at=now(),updated_at=now()
      WHERE instructor_id=NEW.id_instructor AND closed_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trainer_decision_episode_closed AFTER UPDATE OF status,enabled ON public."Instructor"
  FOR EACH ROW EXECUTE FUNCTION public.close_trainer_decision_episode();
REVOKE ALL ON FUNCTION public.close_trainer_decision_episode() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.trainer_decision_affected_schedules(uuid,uuid),public.prepare_trainer_decision(uuid,uuid),
  public.get_my_trainer_decisions(),public.respond_trainer_decision(uuid,text),public.get_trainer_decision_search_permission(bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.prepare_trainer_decision(uuid,uuid),public.get_my_trainer_decisions(),public.respond_trainer_decision(uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.trainer_decision_affected_schedules(uuid,uuid),public.get_trainer_decision_search_permission(bigint) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
