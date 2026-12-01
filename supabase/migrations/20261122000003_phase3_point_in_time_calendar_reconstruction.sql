-- ============================================================================
-- Phase 3: Point-in-Time Calendar Reconstruction Engine
-- Reconstructs the exact state of an instructor's calendar at any past timestamp
-- purely from audit logs (schedule_audit_log and instructor_availability_audit_log).
--
-- Zero new tables. Zero schema modification to existing production tables.
-- ============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Preflight checks: ensure Phase 0 and Phase 1 audit tables exist
DO $$
BEGIN
  IF to_regclass('public."Schedule"') IS NULL THEN
    RAISE EXCEPTION 'Preflight failed: public."Schedule" does not exist.';
  END IF;

  IF to_regclass('public.schedule_audit_log') IS NULL THEN
    RAISE EXCEPTION 'Preflight failed: public.schedule_audit_log does not exist. Apply booking_audit_phase_0.sql first.';
  END IF;

  IF to_regclass('public.instructor_availability_audit_log') IS NULL THEN
    RAISE EXCEPTION 'Preflight failed: public.instructor_availability_audit_log does not exist. Apply booking_audit_phase_1.sql first.';
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.reconstruct_calendar_at_timestamp(UUID, DATE, TIMESTAMPTZ, BOOLEAN);
DROP FUNCTION IF EXISTS public.reconstruct_calendar_at_timestamp(UUID, DATE, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS public.reconstruct_booking_calendar(BIGINT);

CREATE OR REPLACE FUNCTION public.reconstruct_calendar_at_timestamp(
  p_instructor_id UUID,
  p_date DATE,
  p_cutoff_time TIMESTAMPTZ,
  p_inclusive BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_is_authorized BOOLEAN := false;
  v_earliest_schedule_audit TIMESTAMPTZ;
  v_earliest_block_audit TIMESTAMPTZ;
  v_coverage_status TEXT := 'complete';
  v_coverage_notes TEXT[] := ARRAY[]::TEXT[];
  v_classes JSONB := '[]'::jsonb;
  v_blocks JSONB := '[]'::jsonb;
  v_ambiguous_events JSONB := '[]'::jsonb;
  v_dow TEXT;
BEGIN
  -- ========================================================================
  -- 1. ACCESS CONTROL (Ops / Admin Authorization Check)
  -- ========================================================================
  IF auth.role() = 'service_role'
     OR (auth.role() IS NULL AND session_user IN ('postgres', 'supabase_admin')) THEN
    v_is_authorized := true;
  ELSIF auth.uid() IS NOT NULL
     AND to_regprocedure('public.is_admin_or_team_member()') IS NOT NULL THEN
    v_is_authorized := public.is_admin_or_team_member();
  END IF;

  IF NOT COALESCE(v_is_authorized, false) THEN
    RAISE EXCEPTION 'Access denied: caller does not have Ops or Admin schedule management permissions'
      USING ERRCODE = '42501';
  END IF;

  -- ========================================================================
  -- 2. HONEST COVERAGE AUDIT
  -- ========================================================================
  SELECT MIN(changed_at) INTO v_earliest_schedule_audit FROM public.schedule_audit_log;
  SELECT MIN(changed_at) INTO v_earliest_block_audit FROM public.instructor_availability_audit_log;

  IF v_earliest_schedule_audit IS NULL OR (
    CASE WHEN p_inclusive THEN p_cutoff_time < v_earliest_schedule_audit
         ELSE p_cutoff_time <= v_earliest_schedule_audit END
  ) THEN
    v_coverage_status := 'unavailable';
    v_coverage_notes := array_append(v_coverage_notes, 'Cutoff timestamp predates schedule audit log activation');
  END IF;

  IF v_earliest_block_audit IS NULL OR (
    CASE WHEN p_inclusive THEN p_cutoff_time < v_earliest_block_audit
         ELSE p_cutoff_time <= v_earliest_block_audit END
  ) THEN
    IF v_coverage_status = 'complete' THEN
      v_coverage_status := 'partial';
    END IF;
    v_coverage_notes := array_append(v_coverage_notes, 'Cutoff timestamp predates instructor availability audit log activation');
  END IF;

  -- Check 1: Current Schedule rows on (instructor, date) created before audit activation
  -- that have no audit event before the cutoff.
  IF v_earliest_schedule_audit IS NOT NULL AND EXISTS (
    SELECT 1 FROM public."Schedule" s
    WHERE s.instructor_id = p_instructor_id
      AND s.date = p_date
      AND s.created_at < v_earliest_schedule_audit
      AND NOT EXISTS (
        SELECT 1 FROM public.schedule_audit_log l
        WHERE l.schedule_id = s.id
          AND (
            (NOT p_inclusive AND l.changed_at < p_cutoff_time) OR
            (p_inclusive AND l.changed_at <= p_cutoff_time)
          )
      )
  ) THEN
    IF v_coverage_status = 'complete' THEN
      v_coverage_status := 'partial';
    END IF;
    v_coverage_notes := array_append(v_coverage_notes, 'Pre-existing schedule rows created before audit activation lack baseline log entry');
  END IF;

  -- Check 2: Candidate schedules touching (instructor, date) that have update/delete events
  -- without a recorded insert event (meaning they were created before audit activation).
  IF v_earliest_schedule_audit IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.schedule_audit_log l
    WHERE (
      (NOT p_inclusive AND l.changed_at < p_cutoff_time) OR
      (p_inclusive AND l.changed_at <= p_cutoff_time)
    )
    AND (
      (l.new_data->>'instructor_id') = p_instructor_id::text OR
      (l.old_data->>'instructor_id') = p_instructor_id::text
    )
    AND (
      (l.new_data->>'date') = p_date::text OR
      (l.old_data->>'date') = p_date::text
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.schedule_audit_log ins
      WHERE ins.schedule_id = l.schedule_id
        AND ins.action = 'insert'
    )
  ) THEN
    IF v_coverage_status = 'complete' THEN
      v_coverage_status := 'partial';
    END IF;
    v_coverage_notes := array_append(v_coverage_notes, 'One or more classes on this date were created before audit activation; pre-activation history may be incomplete');
  END IF;

  -- ========================================================================
  -- 3. SCHEDULE REPLAY + TIED-TIMESTAMP AMBIGUITY DETECTION
  -- ========================================================================
  WITH candidate_schedules AS (
    SELECT DISTINCT l.schedule_id
    FROM public.schedule_audit_log l
    WHERE (
      (NOT p_inclusive AND l.changed_at < p_cutoff_time) OR
      (p_inclusive AND l.changed_at <= p_cutoff_time)
    )
    AND (
      (l.new_data->>'instructor_id') = p_instructor_id::text OR
      (l.old_data->>'instructor_id') = p_instructor_id::text
    )
    AND (
      (l.new_data->>'date') = p_date::text OR
      (l.old_data->>'date') = p_date::text
    )
  ),
  ranked_schedule_events AS (
    SELECT
      l.schedule_id,
      l.action,
      l.new_data,
      l.actor_id,
      l.actor_name,
      l.actor_role,
      l.source,
      l.changed_at,
      l.id AS audit_id,
      COUNT(*) OVER (PARTITION BY l.schedule_id, l.changed_at) AS same_ts_count,
      ROW_NUMBER() OVER (PARTITION BY l.schedule_id ORDER BY l.changed_at DESC, l.id DESC) AS rn
    FROM public.schedule_audit_log l
    JOIN candidate_schedules cs ON cs.schedule_id = l.schedule_id
    WHERE (
      (NOT p_inclusive AND l.changed_at < p_cutoff_time) OR
      (p_inclusive AND l.changed_at <= p_cutoff_time)
    )
  ),
  latest_schedule_events AS (
    SELECT * FROM ranked_schedule_events WHERE rn = 1
  )
  SELECT
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'schedule_id', lse.schedule_id,
            'start_time', lse.new_data->>'start_time',
            'end_time', lse.new_data->>'end_time',
            'status', lse.new_data->>'status',
            'isTentative', (lse.new_data->>'isTentative')::boolean,
            'learner_id', lse.new_data->>'learner_id',
            'course_id', lse.new_data->>'course_id',
            'lesson_id', lse.new_data->>'lesson_id',
            'actor_id', lse.actor_id,
            'actor_name', lse.actor_name,
            'actor_role', lse.actor_role,
            'source', lse.source,
            'last_event_action', lse.action,
            'last_changed_at', lse.changed_at,
            'order_uncertain', (lse.same_ts_count > 1)
          )
          ORDER BY lse.new_data->>'start_time' ASC
        )
        FROM latest_schedule_events lse
        WHERE lse.action <> 'delete'
          AND (lse.new_data->>'instructor_id') = p_instructor_id::text
          AND (lse.new_data->>'date') = p_date::text
          AND COALESCE(lse.new_data->>'status', '') NOT IN ('cancelled', 'rejected', 'missed')
      ),
      '[]'::jsonb
    ),
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'kind', 'schedule',
            'schedule_id', lse.schedule_id,
            'changed_at', lse.changed_at,
            'tied_event_count', lse.same_ts_count,
            'message', 'Historical state uncertain due to multiple updates sharing the exact same timestamp'
          )
        )
        FROM latest_schedule_events lse
        WHERE lse.same_ts_count > 1
      ),
      '[]'::jsonb
    )
  INTO v_classes, v_ambiguous_events;

  -- ========================================================================
  -- 4. INSTRUCTOR AVAILABILITY BLOCKS REPLAY (Matching availability.ts)
  -- ========================================================================
  v_dow := lower(trim(to_char(p_date, 'Day')));

  WITH ranked_blocks AS (
    SELECT
      b.availability_block_id,
      b.action,
      b.new_data,
      b.actor_id,
      b.actor_name,
      b.actor_role,
      b.source,
      b.changed_at,
      b.id AS audit_id,
      COUNT(*) OVER (PARTITION BY b.availability_block_id, b.changed_at) AS same_ts_count,
      ROW_NUMBER() OVER (PARTITION BY b.availability_block_id ORDER BY b.changed_at DESC, b.id DESC) AS rn
    FROM public.instructor_availability_audit_log b
    WHERE b.instructor_id = p_instructor_id
      AND (
        (NOT p_inclusive AND b.changed_at < p_cutoff_time) OR
        (p_inclusive AND b.changed_at <= p_cutoff_time)
      )
  ),
  latest_blocks AS (
    SELECT * FROM ranked_blocks WHERE rn = 1
  ),
  active_matching_blocks AS (
    SELECT
      lb.availability_block_id,
      lb.new_data AS data,
      lb.actor_id,
      lb.actor_name,
      lb.actor_role,
      lb.source,
      lb.changed_at,
      lb.same_ts_count,
      CASE WHEN lower(COALESCE(lb.new_data->>'all_day', '')) = 'true' THEN true
           WHEN lower(COALESCE(lb.new_data->>'all_day', '')) = 'false' THEN false
           ELSE NULL END AS parsed_all_day,
      CASE WHEN lower(COALESCE(lb.new_data->>'range_all_day', '')) = 'true' THEN true
           WHEN lower(COALESCE(lb.new_data->>'range_all_day', '')) = 'false' THEN false
           ELSE NULL END AS parsed_range_all_day
    FROM latest_blocks lb
    WHERE lb.action <> 'delete' AND lb.new_data IS NOT NULL
      AND (
        (NULLIF(lb.new_data->>'booked_date', '') = p_date::text OR NULLIF(lb.new_data->>'date', '') = p_date::text)
        OR (
          NULLIF(lb.new_data->>'start_date', '') IS NOT NULL AND NULLIF(lb.new_data->>'end_date', '') IS NOT NULL
          AND p_date::text >= lb.new_data->>'start_date' AND p_date::text <= lb.new_data->>'end_date'
        )
        OR (
          NULLIF(lb.new_data->>'day_of_week', '') IS NOT NULL
          AND lower(lb.new_data->>'day_of_week') = v_dow
        )
        OR (
          lb.new_data ? 'days_of_week'
          AND jsonb_typeof(lb.new_data->'days_of_week') = 'array'
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(lb.new_data->'days_of_week') dow
            WHERE lower(dow) = v_dow
          )
        )
      )
  )
  SELECT
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'availability_block_id', amb.availability_block_id,
            'type', COALESCE(
              NULLIF(amb.data->>'type', ''),
              CASE
                WHEN amb.data ? 'leave_request_id' THEN 'leave'
                WHEN amb.data ? 'days_of_week' OR amb.data ? 'day_of_week' THEN 'recurring'
                ELSE 'manual_block'
              END
            ),
            'all_day', COALESCE(
              amb.parsed_all_day,
              amb.parsed_range_all_day,
              (NULLIF(amb.data->>'booked_start_time', '') IS NULL
               AND NULLIF(amb.data->>'start_time', '') IS NULL
               AND NULLIF(amb.data->>'range_start_time', '') IS NULL)
            ),
            'start_time', COALESCE(
              NULLIF(amb.data->>'booked_start_time', ''),
              NULLIF(amb.data->>'start_time', ''),
              NULLIF(amb.data->>'range_start_time', ''),
              '00:00:00'
            ),
            'end_time', COALESCE(
              NULLIF(amb.data->>'booked_end_time', ''),
              NULLIF(amb.data->>'end_time', ''),
              NULLIF(amb.data->>'range_end_time', ''),
              '24:00:00'
            ),
            'reason', NULLIF(amb.data->>'reason', ''),
            'actor_id', amb.actor_id,
            'actor_name', amb.actor_name,
            'actor_role', amb.actor_role,
            'source', amb.source,
            'last_changed_at', amb.changed_at,
            'order_uncertain', (amb.same_ts_count > 1),
            'raw_block', amb.data
          )
          ORDER BY COALESCE(
            NULLIF(amb.data->>'booked_start_time', ''),
            NULLIF(amb.data->>'start_time', ''),
            NULLIF(amb.data->>'range_start_time', ''),
            '00:00:00'
          ) ASC
        )
        FROM active_matching_blocks amb
      ),
      '[]'::jsonb
    ),
    v_ambiguous_events || COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'kind', 'availability_block',
            'availability_block_id', lb.availability_block_id,
            'changed_at', lb.changed_at,
            'tied_event_count', lb.same_ts_count,
            'message', 'Historical availability block state uncertain due to tied timestamps'
          )
        )
        FROM latest_blocks lb
        WHERE lb.same_ts_count > 1
      ),
      '[]'::jsonb
    )
  INTO v_blocks, v_ambiguous_events;

  IF jsonb_array_length(v_ambiguous_events) > 0 THEN
    IF v_coverage_status = 'complete' THEN
      v_coverage_status := 'uncertain';
    END IF;
    v_coverage_notes := array_append(v_coverage_notes, 'Concurrent updates shared identical timestamps; affected slots cannot be confirmed free');
  END IF;

  -- ========================================================================
  -- 5. RETURN COMBINED RECONSTRUCTION OBJECT
  -- ========================================================================
  RETURN jsonb_build_object(
    'instructor_id', p_instructor_id,
    'date', p_date,
    'cutoff_time', p_cutoff_time,
    'cutoff_inclusive', p_inclusive,
    'coverage', jsonb_build_object(
      'status', v_coverage_status,
      'earliest_schedule_audit', v_earliest_schedule_audit,
      'earliest_block_audit', v_earliest_block_audit,
      'notes', to_jsonb(v_coverage_notes)
    ),
    'classes', v_classes,
    'blocks', v_blocks,
    'ambiguous_events', v_ambiguous_events
  );
END;
$$;

-- ============================================================================
-- 6. PER-CLASS BOOKING CALENDAR WRAPPER (Resolves original booking from INSERT)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.reconstruct_booking_calendar(p_schedule_id BIGINT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_is_authorized BOOLEAN := false;
  v_insert_event RECORD;
  v_instructor_id UUID;
  v_date DATE;
  v_calendar JSONB;
BEGIN
  IF auth.role() = 'service_role'
     OR (auth.role() IS NULL AND session_user IN ('postgres', 'supabase_admin')) THEN
    v_is_authorized := true;
  ELSIF auth.uid() IS NOT NULL
     AND to_regprocedure('public.is_admin_or_team_member()') IS NOT NULL THEN
    v_is_authorized := public.is_admin_or_team_member();
  END IF;

  IF NOT COALESCE(v_is_authorized, false) THEN
    RAISE EXCEPTION 'Access denied: caller does not have Ops or Admin schedule management permissions'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    l.changed_at,
    l.new_data,
    l.actor_id,
    l.actor_name,
    l.actor_role,
    l.source
  INTO v_insert_event
  FROM public.schedule_audit_log l
  WHERE l.schedule_id = p_schedule_id
    AND l.action = 'insert'
  ORDER BY l.changed_at ASC, l.id ASC
  LIMIT 1;

  IF NOT FOUND OR v_insert_event.new_data IS NULL THEN
    RETURN jsonb_build_object(
      'schedule_id', p_schedule_id,
      'original_booking', NULL,
      'coverage', jsonb_build_object(
        'status', 'unavailable',
        'notes', jsonb_build_array('Original booking history unavailable')
      ),
      'classes', '[]'::jsonb,
      'blocks', '[]'::jsonb,
      'ambiguous_events', '[]'::jsonb
    );
  END IF;

  v_instructor_id := NULLIF(v_insert_event.new_data->>'instructor_id', '')::uuid;
  v_date := NULLIF(v_insert_event.new_data->>'date', '')::date;

  IF v_instructor_id IS NULL OR v_date IS NULL THEN
    RETURN jsonb_build_object(
      'schedule_id', p_schedule_id,
      'original_booking', jsonb_build_object(
        'instructor_id', v_instructor_id,
        'date', v_date,
        'start_time', v_insert_event.new_data->>'start_time',
        'end_time', v_insert_event.new_data->>'end_time',
        'booked_at', v_insert_event.changed_at,
        'actor_id', v_insert_event.actor_id,
        'actor_name', v_insert_event.actor_name,
        'actor_role', v_insert_event.actor_role,
        'source', v_insert_event.source
      ),
      'coverage', jsonb_build_object(
        'status', 'unavailable',
        'notes', jsonb_build_array('Original booking lacked instructor_id or date')
      ),
      'classes', '[]'::jsonb,
      'blocks', '[]'::jsonb,
      'ambiguous_events', '[]'::jsonb
    );
  END IF;

  v_calendar := public.reconstruct_calendar_at_timestamp(
    v_instructor_id,
    v_date,
    v_insert_event.changed_at,
    false
  );

  RETURN v_calendar || jsonb_build_object(
    'schedule_id', p_schedule_id,
    'original_booking', jsonb_build_object(
      'instructor_id', v_instructor_id,
      'date', v_date,
      'start_time', v_insert_event.new_data->>'start_time',
      'end_time', v_insert_event.new_data->>'end_time',
      'isTentative', (v_insert_event.new_data->>'isTentative')::boolean,
      'booked_at', v_insert_event.changed_at,
      'actor_id', v_insert_event.actor_id,
      'actor_name', v_insert_event.actor_name,
      'actor_role', v_insert_event.actor_role,
      'source', v_insert_event.source
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reconstruct_calendar_at_timestamp(UUID, DATE, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reconstruct_calendar_at_timestamp(UUID, DATE, TIMESTAMPTZ, BOOLEAN) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.reconstruct_booking_calendar(BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reconstruct_booking_calendar(BIGINT) TO authenticated, service_role;

COMMIT;