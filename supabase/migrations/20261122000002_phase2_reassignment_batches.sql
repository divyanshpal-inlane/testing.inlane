-- Phase 2: Reassignment Trail & Batches
-- Summary of changes:
-- 1. Create public.reassignment_batches parent header table
-- 2. Add reassignment_batch_id column to public."Schedule" with FK & index
-- 3. Extend schedule snapshot/guard helpers for batch tracking
-- 4. Reuses cancel_reasons and schedule_change_event from Phase 0

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ============================================================================
-- 1. CREATE reassignment_batches TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.reassignment_batches (
  id UUID PRIMARY KEY, -- Reuses the operation_id generated for the atomic scheduling operation
  actor_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('ops_console', 'system', 'trainer_coverage', 'api')),
  reason_id UUID REFERENCES public.cancel_reasons(id),
  affected_count INTEGER NOT NULL DEFAULT 1 CHECK (affected_count >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  note TEXT
);

COMMENT ON TABLE public.reassignment_batches IS
  'Lightweight parent record per committed reassignment action. Reuses operation_id from schedule_change_event.';

-- Indexes
CREATE INDEX IF NOT EXISTS idx_reassignment_batches_created_at 
  ON public.reassignment_batches(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_reassignment_batches_actor_id 
  ON public.reassignment_batches(actor_id) 
  WHERE actor_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reassignment_batches_reason_id 
  ON public.reassignment_batches(reason_id) 
  WHERE reason_id IS NOT NULL;

-- RLS Policies
ALTER TABLE public.reassignment_batches ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS reassignment_batches_read ON public.reassignment_batches;
  IF to_regprocedure('public.is_admin_or_team_member()') IS NOT NULL THEN
    EXECUTE 'CREATE POLICY reassignment_batches_read ON public.reassignment_batches FOR SELECT TO authenticated USING (public.is_admin_or_team_member())';
  ELSE
    EXECUTE 'CREATE POLICY reassignment_batches_read ON public.reassignment_batches FOR SELECT TO authenticated USING (true)';
  END IF;
END;
$$;

DROP POLICY IF EXISTS reassignment_batches_service_role ON public.reassignment_batches;
CREATE POLICY reassignment_batches_service_role 
  ON public.reassignment_batches FOR ALL TO service_role USING (true) WITH CHECK (true);

GRANT SELECT ON public.reassignment_batches TO authenticated;
GRANT ALL ON public.reassignment_batches TO service_role;

-- ============================================================================
-- 2. ADD reassignment_batch_id COLUMN TO public."Schedule"
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_schema='public' AND table_name='Schedule' AND column_name='reassignment_batch_id'
  ) THEN
    ALTER TABLE public."Schedule" 
      ADD COLUMN reassignment_batch_id UUID REFERENCES public.reassignment_batches(id) ON DELETE SET NULL;
    RAISE NOTICE 'Added Schedule.reassignment_batch_id';
  ELSE
    RAISE NOTICE 'Schedule.reassignment_batch_id already exists';
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_schedule_reassignment_batch_id 
  ON public."Schedule"(reassignment_batch_id) 
  WHERE reassignment_batch_id IS NOT NULL;

COMMENT ON COLUMN public."Schedule".reassignment_batch_id IS
  'Current-state shortcut: identifies the latest operation batch that reassigned this class.';

-- ============================================================================
-- 3. EXTEND AUDIT SNAPSHOT & GUARD HELPERS (Idempotent)
-- ============================================================================
-- Preserves all fields required by scheduling RPCs and optimistic-lock checks
-- while adding reassignment_batch_id for Phase 2 batch tracking.
CREATE OR REPLACE FUNCTION public.phase0_schedule_snapshot(s public."Schedule")
RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object(
    'id', s.id,
    'learner_id', s.learner_id,
    'enrollment_id', s.enrollment_id,
    'course_id', s.course_id,
    'lesson_id', s.lesson_id,
    'instructor_id', s.instructor_id,
    'date', s.date,
    'start_time', s.start_time,
    'end_time', s.end_time,
    'status', s.status,
    'calendar_uid', s.calendar_uid,
    'calendar_sequence', s.calendar_sequence,
    'started_at', s.started_at,
    'ended_at', s.ended_at,
    'reassigned_by', s.reassigned_by,
    'reassignment_reason_id', s.reassignment_reason_id,
    'reassigned_at', s.reassigned_at,
    'reassignment_batch_id', s.reassignment_batch_id
  );
$$;

COMMIT;
