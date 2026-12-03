-- Rescheduling an unassigned lesson reclaims its instructor slot and returns
-- the lesson to its normal booked state in the same atomic update.
CREATE OR REPLACE FUNCTION public.ops_apply_schedule_changes(
  p_changes jsonb,
  p_reason_code text,
  p_responsible_party text DEFAULT 'unknown',
  p_note text DEFAULT NULL,
  p_automatic boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  item jsonb;
  old_row "Schedule";
  target "Schedule";
  why text;
  result jsonb := '[]';
  context text;
  req reschedule_requests;
  request_context text;
  operation uuid := gen_random_uuid();
BEGIN
  IF NOT public.phase0_can_manage() THEN
    RAISE EXCEPTION 'Scheduling permission required' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cancel_reasons WHERE code = p_reason_code AND active) THEN
    RAISE EXCEPTION 'Invalid/inactive change reason';
  END IF;
  IF p_responsible_party NOT IN ('instructor', 'learner', 'operations', 'system', 'unknown')
     OR p_responsible_party IS NULL THEN
    RAISE EXCEPTION 'Invalid responsible party';
  END IF;

  context := format(E'%s\nResponsible party: %s', p_reason_code, p_responsible_party)
    || CASE WHEN p_note IS NOT NULL THEN format(E'\nContext: %s', p_note) ELSE '' END;
  IF length(context) > 500 THEN
    RAISE EXCEPTION 'The reason and context are too long';
  END IF;
  IF jsonb_typeof(p_changes) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_changes) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Supply 1 to 100 class changes';
  END IF;
  IF (SELECT count(DISTINCT (value ->> 'id')::bigint) FROM jsonb_array_elements(p_changes))
     <> jsonb_array_length(p_changes) THEN
    RAISE EXCEPTION 'Duplicate class change';
  END IF;

  PERFORM pg_advisory_xact_lock(730093001);
  LOCK TABLE "Instructor", "Learner", instructor_service_zones,
    instructor_leave_request, "Instructor Unavailability", enrollment, "Courses",
    "Lesson", payment, schedule_preferences, app_settings, trainer_reallocation,
    trainer_reallocation_event IN SHARE ROW EXCLUSIVE MODE;
  context := current_setting('phase0.change_context', true);
  request_context := nullif(current_setting('phase0.request_id', true), '');
  PERFORM set_config(
    'phase0.change_context',
    jsonb_build_object(
      'actor_id', auth.uid(),
      'initiator', 'operations',
      'responsible_party', p_responsible_party,
      'reason_code', p_reason_code,
      'note', p_note,
      'request_id', request_context,
      'operation_id', operation,
      'source', CASE WHEN p_automatic THEN 'leave_replacement'
        WHEN request_context IS NOT NULL THEN 'ops_request_fulfillment'
        ELSE 'ops_direct' END
    )::text,
    true
  );

  FOR item IN
    SELECT value FROM jsonb_array_elements(p_changes) ORDER BY (value ->> 'id')::bigint
  LOOP
    SELECT * INTO STRICT old_row
    FROM "Schedule" WHERE id = (item ->> 'id')::bigint FOR UPDATE;
    IF item -> 'expected' IS NULL
       OR NOT (item -> 'expected' ?& ARRAY['instructor_id', 'date', 'start_time', 'end_time', 'status'])
       OR NOT public.phase0_schedule_snapshot(old_row) @> (item -> 'expected') THEN
      RAISE EXCEPTION 'Class changed. Refresh before retrying' USING ERRCODE = '40001';
    END IF;
    IF old_row."isTentative" IS TRUE THEN
      RAISE EXCEPTION 'Use the tentative schedule workflow';
    END IF;
    IF coalesce(old_row.status, '') IN ('completed', 'ongoing') THEN
      RAISE EXCEPTION 'Class has already started or has a final outcome';
    END IF;
    IF EXISTS (
      SELECT 1 FROM trainer_reallocation
      WHERE schedule_id = old_row.id AND status = 'awaiting_acceptance'
    ) THEN
      RAISE EXCEPTION 'Existing assignment is awaiting trainer acceptance';
    END IF;
    IF EXISTS (
      SELECT 1 FROM trainer_reallocation_decision d
      WHERE d.learner_id = old_row.learner_id
        AND d.instructor_id = old_row.instructor_id
        AND d.closed_at IS NULL
        AND old_row.id = ANY(d.affected_schedule_ids)
        AND d.state <> 'NEW_INSTRUCTOR'
    ) AND (item ->> 'instructor_id')::uuid IS DISTINCT FROM old_row.instructor_id THEN
      RAISE EXCEPTION 'Learner decision does not permit instructor replacement' USING ERRCODE = '23514';
    END IF;

    target := old_row;
    target.instructor_id := coalesce((item ->> 'instructor_id')::uuid, old_row.instructor_id);
    target.date := coalesce((item ->> 'date')::date, old_row.date);
    target.start_time := coalesce((item ->> 'start_time')::time, old_row.start_time);
    target.end_time := coalesce((item ->> 'end_time')::time, old_row.end_time);
    IF target.end_time - target.start_time <> old_row.end_time - old_row.start_time THEN
      RAISE EXCEPTION 'Preserve the class duration';
    END IF;
    IF p_automatic THEN
      PERFORM public.phase0_require_payment(target);
    END IF;

    -- Keep existing assignment validation behavior against the old instructor.
    target.instructor_id := old_row.instructor_id;
    why := public.phase0_assignment_rejection(
      target,
      coalesce((item ->> 'instructor_id')::uuid, old_row.instructor_id),
      p_automatic
    );
    IF why IS NOT NULL THEN
      RAISE EXCEPTION 'Replacement unavailable: %', why USING ERRCODE = '23514';
    END IF;

    UPDATE "Schedule"
    SET instructor_id = coalesce((item ->> 'instructor_id')::uuid, old_row.instructor_id),
        date = target.date,
        start_time = target.start_time,
        end_time = target.end_time,
        status = CASE WHEN old_row.status = 'unassigned' THEN 'booked' ELSE old_row.status END,
        pause_reason = CASE WHEN old_row.status = 'unassigned' THEN NULL ELSE pause_reason END,
        pause_notes = CASE WHEN old_row.status = 'unassigned' THEN NULL ELSE pause_notes END,
        calendar_sequence = coalesce(calendar_sequence, 0) + CASE
          WHEN ROW(old_row.instructor_id, old_row.date, old_row.start_time, old_row.end_time)
            IS DISTINCT FROM ROW(
              coalesce((item ->> 'instructor_id')::uuid, old_row.instructor_id),
              target.date, target.start_time, target.end_time
            ) THEN 1 ELSE 0 END
    WHERE id = old_row.id
    RETURNING * INTO target;

    result := result || (
      public.phase0_schedule_snapshot(target)
      || jsonb_build_object('previous_schedule', public.phase0_schedule_snapshot(old_row))
    );
  END LOOP;

  IF NOT p_automatic AND request_context IS NULL THEN
    FOR req IN
      SELECT r.* FROM reschedule_requests r
      WHERE r.status = 'pending' AND r.type IN ('reschedule', 'lesson10')
        AND cardinality(r.lesson_ids) > 0
        AND NOT EXISTS (
          SELECT 1 FROM unnest(r.lesson_ids) lesson
          WHERE NOT EXISTS (
            SELECT 1
            FROM schedule_change_event ev
            JOIN jsonb_array_elements(result) committed
              ON ev.schedule_id = (committed ->> 'id')::bigint
            WHERE ev.event_kind IN ('reschedule', 'reassignment_reschedule')
              AND ev.operation_id = operation AND ev.actor_id = auth.uid()
              AND ev.learner_id = r.learner_id
              AND (r.enrollment_id IS NULL OR r.enrollment_id = ev.enrollment_id)
              AND ev.new_schedule ->> 'lesson_id' = lesson
              AND ev.source = 'ops_direct'
          )
        )
      FOR UPDATE
    LOOP
      UPDATE reschedule_requests SET status = 'completed', updated_at = now() WHERE id = req.id;
      UPDATE schedule_change_event ev
      SET request_actor_id = CASE WHEN ev.request_id IS NULL THEN req.initiated_by ELSE ev.request_actor_id END,
          request_initiator = CASE WHEN ev.request_id IS NULL THEN req.initiator ELSE ev.request_initiator END,
          request_id = coalesce(ev.request_id, req.id),
          related_request_ids = array_append(ev.related_request_ids, req.id)
      WHERE ev.operation_id = operation AND ev.actor_id = auth.uid() AND ev.source = 'ops_direct'
        AND ev.event_kind IN ('reschedule', 'reassignment_reschedule')
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(result) committed
          WHERE ev.schedule_id = (committed ->> 'id')::bigint
        )
        AND ev.learner_id = req.learner_id
        AND ev.new_schedule ->> 'lesson_id' = ANY(req.lesson_ids);
    END LOOP;
  END IF;

  PERFORM set_config('phase0.change_context', coalesce(context, ''), true);
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.ops_apply_schedule_changes(jsonb, text, text, text, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_apply_schedule_changes(jsonb, text, text, text, boolean)
  TO authenticated;

COMMENT ON FUNCTION public.ops_apply_schedule_changes(jsonb, text, text, text, boolean) IS
  'Applies audited Operations schedule changes; rescheduling an unassigned lesson restores it to booked and clears its unassignment reason.';
