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
  IF to_regclass('public.schedule_audit_log') IS NULL THEN
    RAISE EXCEPTION 'Preflight failed: public.schedule_audit_log does not exist. Apply Phase 0 migration first.';
  END IF;

  IF to_regclass('public.instructor_availability_audit_log') IS NULL THEN
    RAISE EXCEPTION 'Preflight failed: public.instructor_availability_audit_log does not exist. Apply Phase 1 migration first.';
  END IF;
END;
$$;

-- Drop function if existing to allow clean signature update
DROP FUNCTION IF EXISTS public.reconstruct_calendar_at_timestamp(UUID, DATE, TIMESTAMPTZ, BOOLEAN);
DROP FUNCTION IF EXISTS public.reconstruct_calendar_at_timestamp(UUID, DATE, TIMESTAMPTZ);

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
  v_dow TEXT;
BEGIN
  -- ========================================================================
  -- 1. ACCESS CONTROL (Ops / Admin Authorization Check)
  -- ========================================================================
  -- PostgREST sets auth.role()/auth.uid() via JWT; direct psql/SQL editor runs
  -- have auth.role() IS NULL under postgres/supabase_admin session_user.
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

  -- If cutoff is before audit log activation:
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

  -- Baseline coverage check:
  -- Did a schedule exist in the base table on this date/instructor that predated the audit activation
  -- and was never captured in schedule_audit_log before the cutoff?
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
    v_coverage_status := 'partial';
    v_coverage_notes := array_append(v_coverage_notes, 'Pre-existing schedule rows created before audit activation lack baseline log entry');
  END IF;

  -- ========================================================================
  -- 3. SCHEDULE REPLAY (Find latest state before filtering)
  -- ========================================================================
  -- Candidate schedules: only schedules that were ever on (p_instructor_id, p_date)
  -- in either old_data or new_data up to the cutoff.
  WITH candidate_schedules AS (
    SELECT DISTINCT l.schedule_id
    FROM public.schedule_audit_log l
    WHERE (
      (NOT p_inclusive AND l.changed_at < p_cutoff_time) OR
      (p_inclusive AND l.changed_at <= p_cutoff_time)
    )
    AND (
      (l.new_data->>'instructor_id')::uuid = p_instructor_id OR 
      (l.old_data->>'instructor_id')::uuid = p_instructor_id
    )
    AND (
      (l.new_data->>'date')::date = p_date OR 
      (l.old_data->>'date')::date = p_date
    )
  ),
  -- Latest event per candidate schedule before cutoff (deterministic order on changed_at DESC, id DESC)
  latest_schedule_events AS (
    SELECT DISTINCT ON (l.schedule_id)
      l.schedule_id,
      l.action,
      l.new_data,
      l.actor_id,
      l.changed_at,
      l.id AS audit_id
    FROM public.schedule_audit_log l
    JOIN candidate_schedules cs ON cs.schedule_id = l.schedule_id
    WHERE (
      (NOT p_inclusive AND l.changed_at < p_cutoff_time) OR
      (p_inclusive AND l.changed_at <= p_cutoff_time)
    )
    ORDER BY l.schedule_id, l.changed_at DESC, l.id DESC
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'schedule_id', lse.schedule_id,
        'start_time', lse.new_data->>'start_time',
        'end_time', lse.new_data->>'end_time',
        'status', lse.new_data->>'status',
        'learner_id', lse.new_data->>'learner_id',
        'course_id', lse.new_data->>'course_id',
        'lesson_id', lse.new_data->>'lesson_id',
        'actor_id', lse.actor_id,
        'last_event_action', lse.action,
        'last_changed_at', lse.changed_at
      )
      ORDER BY lse.new_data->>'start_time' ASC
    ),
    '[]'::jsonb
  )
  INTO v_classes
  FROM latest_schedule_events lse
  WHERE lse.action <> 'delete'
    AND (lse.new_data->>'instructor_id')::uuid = p_instructor_id
    AND (lse.new_data->>'date')::date = p_date
    AND COALESCE(lse.new_data->>'status', '') NOT IN ('cancelled', 'rejected', 'missed');

  -- ========================================================================
  -- 4. INSTRUCTOR AVAILABILITY BLOCKS REPLAY
  -- ========================================================================
  v_dow := lower(trim(to_char(p_date, 'Day'))); -- e.g. 'monday', 'thursday'

  WITH latest_blocks AS (
    SELECT DISTINCT ON (b.availability_block_id)
      b.availability_block_id,
      b.action,
      b.new_data,
      b.old_data,
      b.actor_id,
      b.source,
      b.changed_at,
      b.id AS audit_id
    FROM public.instructor_availability_audit_log b
    WHERE b.instructor_id = p_instructor_id
      AND (
        (NOT p_inclusive AND b.changed_at < p_cutoff_time) OR
        (p_inclusive AND b.changed_at <= p_cutoff_time)
      )
    ORDER BY b.availability_block_id, b.changed_at DESC, b.id DESC
  ),
  active_matching_blocks AS (
    SELECT
      lb.availability_block_id,
      lb.new_data AS data,
      lb.actor_id,
      lb.source,
      lb.changed_at
    FROM latest_blocks lb
    WHERE lb.action <> 'delete' AND lb.new_data IS NOT NULL
      AND (
        -- Exact date match
        (NULLIF(lb.new_data->>'booked_date', '') = p_date::text OR NULLIF(lb.new_data->>'date', '') = p_date::text)
        OR
        -- Date range match
        (
          NULLIF(lb.new_data->>'start_date', '') IS NOT NULL AND NULLIF(lb.new_data->>'end_date', '') IS NOT NULL
          AND p_date::text >= lb.new_data->>'start_date' AND p_date::text <= lb.new_data->>'end_date'
        )
        OR
        -- Single recurring day of week match
        (
          NULLIF(lb.new_data->>'day_of_week', '') IS NOT NULL 
          AND lower(lb.new_data->>'day_of_week') = v_dow
        )
        OR
        -- Multiple recurring days of week array match
        (
          lb.new_data ? 'days_of_week' 
          AND jsonb_typeof(lb.new_data->'days_of_week') = 'array'
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(lb.new_data->'days_of_week') dow 
            WHERE lower(dow) = v_dow
          )
        )
      )
  )
  SELECT COALESCE(
    jsonb_agg(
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
          (amb.data->>'all_day')::boolean, 
          (amb.data->>'range_all_day')::boolean, 
          (NULLIF(amb.data->>'booked_start_time', '') IS NULL
           AND NULLIF(amb.data->>'start_time', '') IS NULL
           AND NULLIF(amb.data->>'range_start_time', '') IS NULL),
          false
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
          '23:59:59'
        ),
        'reason', NULLIF(amb.data->>'reason', ''),
        'actor_id', amb.actor_id,
        'source', amb.source,
        'last_changed_at', amb.changed_at
      )
      ORDER BY COALESCE(
        NULLIF(amb.data->>'booked_start_time', ''),
        NULLIF(amb.data->>'start_time', ''),
        NULLIF(amb.data->>'range_start_time', ''),
        '00:00:00'
      ) ASC
    ),
    '[]'::jsonb
  )
  INTO v_blocks
  FROM active_matching_blocks amb;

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
    'blocks', v_blocks
  );
END;
$$;

-- Explicit access permissions
REVOKE ALL ON FUNCTION public.reconstruct_calendar_at_timestamp(UUID, DATE, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reconstruct_calendar_at_timestamp(UUID, DATE, TIMESTAMPTZ, BOOLEAN) TO authenticated, service_role;

COMMENT ON FUNCTION public.reconstruct_calendar_at_timestamp IS
  'Reconstructs an instructor calendar as of a cutoff timestamp from Phase 0 and Phase 1 audit logs.
   Supports strict pre-event cutoff (p_inclusive=false) or as-of cutoff (p_inclusive=true).
   Zero new tables created.';

COMMIT;
