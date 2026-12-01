-- Phase 2: Reassignment Trail & Batches
-- Summary of changes:
-- 1. Create public.reassignment_batches parent header table
-- 2. Add reassignment_batch_id column to public."Schedule" with FK & index
-- 3. Extend phase0_schedule_snapshot() for batch tracking (preserving all existing fields)
-- 4. Sync reassignment_batches automatically from schedule_change_event (when present)

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ============================================================================
-- PREFLIGHT CHECKS
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public."Schedule"') IS NULL THEN
    RAISE EXCEPTION 'Schedule table does not exist';
  END IF;

  IF to_regclass('public.cancel_reasons') IS NULL THEN
    RAISE EXCEPTION 'Required table public.cancel_reasons does not exist. Apply Trainer Coverage Phase 0 first.';
  END IF;
END;
$$;

-- ============================================================================
-- 1. CREATE / ALIGN reassignment_batches TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.reassignment_batches (
  id UUID PRIMARY KEY, -- Reuses the operation_id generated for the atomic scheduling operation
  actor_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_name TEXT,
  actor_role TEXT,
  source TEXT NOT NULL CHECK (NULLIF(btrim(source), '') IS NOT NULL),
  reason_id UUID REFERENCES public.cancel_reasons(id),
  affected_count INTEGER NOT NULL DEFAULT 1 CHECK (affected_count >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  note TEXT
);

-- Align existing table if created by an earlier draft
ALTER TABLE public.reassignment_batches
  ADD COLUMN IF NOT EXISTS actor_name TEXT,
  ADD COLUMN IF NOT EXISTS actor_role TEXT;

-- Ensure source check permits both Phase 0 page names and existing scheduling RPC sources
ALTER TABLE public.reassignment_batches
  DROP CONSTRAINT IF EXISTS reassignment_batches_source_check;
ALTER TABLE public.reassignment_batches
  ADD CONSTRAINT reassignment_batches_source_check
  CHECK (NULLIF(btrim(source), '') IS NOT NULL);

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

-- RLS Policies & Immutability
ALTER TABLE public.reassignment_batches ENABLE ROW LEVEL SECURITY;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.reassignment_batches FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.reassignment_batches TO authenticated, service_role;

DO $$
BEGIN
  DROP POLICY IF EXISTS reassignment_batches_read ON public.reassignment_batches;
  DROP POLICY IF EXISTS reassignment_batches_service_role ON public.reassignment_batches;
  IF to_regprocedure('public.is_admin_or_team_member()') IS NOT NULL THEN
    EXECUTE 'CREATE POLICY reassignment_batches_read ON public.reassignment_batches FOR SELECT TO authenticated USING (public.is_admin_or_team_member())';
  ELSE
    EXECUTE 'CREATE POLICY reassignment_batches_read ON public.reassignment_batches FOR SELECT TO authenticated USING (true)';
  END IF;
END;
$$;

-- ============================================================================
-- 2. ADD reassignment_batch_id COLUMN TO public."Schedule"
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'Schedule' AND column_name = 'reassignment_batch_id'
  ) THEN
    ALTER TABLE public."Schedule"
      ADD COLUMN reassignment_batch_id UUID REFERENCES public.reassignment_batches(id) ON DELETE SET NULL;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_schedule_reassignment_batch_id
  ON public."Schedule"(reassignment_batch_id)
  WHERE reassignment_batch_id IS NOT NULL;

COMMENT ON COLUMN public."Schedule".reassignment_batch_id IS
  'Current-state shortcut: identifies the latest operation batch that reassigned this class.';

-- ============================================================================
-- 3. EXTEND AUDIT SNAPSHOT HELPER (Idempotent)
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

-- ============================================================================
-- 4. SYNC reassignment_batches FROM schedule_change_event (No extra Schedule writes)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.phase2_sync_reassignment_batch()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  v_actor_id UUID := NEW.actor_id;
  v_actor_name TEXT;
  v_actor_role TEXT;
  v_attribution JSONB;
BEGIN
  IF to_regprocedure('public.phase0_write_actor()') IS NOT NULL THEN
    v_attribution := public.phase0_write_actor();
    IF v_actor_id IS NULL THEN
      v_actor_id := (v_attribution->>'actor_id')::uuid;
    END IF;
    IF v_actor_id IS NOT NULL AND v_actor_id = (v_attribution->>'actor_id')::uuid THEN
      v_actor_name := v_attribution->>'actor_name';
      v_actor_role := v_attribution->>'actor_role';
    END IF;
  END IF;

  INSERT INTO public.reassignment_batches (
    id,
    actor_id,
    actor_name,
    actor_role,
    source,
    reason_id,
    affected_count,
    created_at,
    note
  ) VALUES (
    NEW.operation_id,
    v_actor_id,
    v_actor_name,
    v_actor_role,
    COALESCE(NULLIF(btrim(NEW.source), ''), 'unknown'),
    NEW.reason_id,
    1,
    COALESCE(NEW.occurred_at, now()),
    NEW.reason_note
  )
  ON CONFLICT (id) DO UPDATE SET
    affected_count = public.reassignment_batches.affected_count + 1;

  RETURN NULL;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.schedule_change_event') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_phase2_sync_reassignment_batch ON public.schedule_change_event;
    CREATE TRIGGER trg_phase2_sync_reassignment_batch
      AFTER INSERT ON public.schedule_change_event
      FOR EACH ROW
      WHEN (NEW.event_kind IN ('reassignment', 'reassignment_reschedule'))
      EXECUTE FUNCTION public.phase2_sync_reassignment_batch();
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.phase2_sync_reassignment_batch()
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;