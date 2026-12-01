-- Phase 1: Instructor Availability Block History & Block ID Management
-- Aligned with Phase 0 (booking_audit_phase_0.sql): reuses phase0_write_actor()
-- for actor_id, actor_name, actor_role, and page/app source attribution.
-- Safe & additive: preserves all existing Instructor data and unavailability blocks.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ============================================================================
-- PREFLIGHT CHECKS
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public."Instructor"') IS NULL THEN
    RAISE EXCEPTION 'Instructor table does not exist';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'Instructor' AND column_name = 'unavailability'
  ) THEN
    RAISE EXCEPTION 'Instructor.unavailability JSONB column does not exist';
  END IF;

  IF to_regprocedure('public.phase0_write_actor()') IS NULL THEN
    RAISE EXCEPTION 'Required helper public.phase0_write_actor() is missing. Apply booking_audit_phase_0.sql first.';
  END IF;
END;
$$;

-- ============================================================================
-- 1. BLOCK ID ENFORCEMENT & BACKFILL (Instructor.unavailability JSONB)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_ensure_unavailability_block_ids()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.unavailability IS NOT NULL AND jsonb_typeof(NEW.unavailability) = 'array' THEN
    NEW.unavailability := (
      SELECT COALESCE(
        jsonb_agg(
          CASE
            WHEN elem ? 'id' AND NULLIF(elem->>'id', '') IS NOT NULL THEN elem
            ELSE jsonb_build_object('id', gen_random_uuid()) || elem
          END
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(NEW.unavailability) AS elem
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ensure_unavailability_block_ids ON public."Instructor";
CREATE TRIGGER trg_ensure_unavailability_block_ids
  BEFORE INSERT OR UPDATE OF unavailability ON public."Instructor"
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_ensure_unavailability_block_ids();

-- Idempotent backfill of existing blocks lacking an 'id'
UPDATE public."Instructor"
SET unavailability = (
  SELECT COALESCE(
    jsonb_agg(
      CASE
        WHEN elem ? 'id' AND NULLIF(elem->>'id', '') IS NOT NULL THEN elem
        ELSE jsonb_build_object('id', gen_random_uuid()) || elem
      END
    ),
    '[]'::jsonb
  )
  FROM jsonb_array_elements(unavailability) AS elem
)
WHERE unavailability IS NOT NULL
  AND jsonb_typeof(unavailability) = 'array'
  AND jsonb_array_length(unavailability) > 0
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(unavailability) AS elem
    WHERE NULLIF(elem->>'id', '') IS NULL
  );

-- ============================================================================
-- 2. CREATE / ALIGN instructor_availability_audit_log TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.instructor_availability_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instructor_id UUID NOT NULL,
  availability_block_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
  old_data JSONB,
  new_data JSONB,
  actor_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_name TEXT,
  actor_role TEXT,
  source TEXT,
  reason TEXT,
  request_id TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT instructor_availability_audit_log_instructor_id_fkey
    FOREIGN KEY (instructor_id) REFERENCES public."Instructor"(id_instructor)
    ON DELETE RESTRICT
);

-- Clean up unreferenced/unsafe draft views & RPCs if present from earlier drafts
DROP VIEW IF EXISTS public.vw_instructor_availability_history;
DROP FUNCTION IF EXISTS public.get_availability_at_date(UUID, DATE);
DROP FUNCTION IF EXISTS public.record_availability_block_change(UUID, TEXT, TEXT, JSONB, JSONB, UUID, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.record_availability_block_change(UUID, TEXT, TEXT, JSONB, JSONB, TEXT, TEXT, TEXT, TEXT);

-- Reconcile existing table if created by an earlier draft
ALTER TABLE public.instructor_availability_audit_log
  ADD COLUMN IF NOT EXISTS actor_name TEXT,
  ADD COLUMN IF NOT EXISTS actor_role TEXT;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'instructor_availability_audit_log'
      AND column_name = 'actor_id' AND data_type = 'text'
  ) THEN
    ALTER TABLE public.instructor_availability_audit_log
      ALTER COLUMN actor_id TYPE UUID USING (
        CASE
          WHEN actor_id ~ '^[0-9a-fA-F-]{36}$' THEN actor_id::uuid
          ELSE NULL
        END
      );
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.instructor_availability_audit_log'::regclass
        AND conname = 'instructor_availability_audit_log_actor_id_fkey'
    ) THEN
      ALTER TABLE public.instructor_availability_audit_log
        ADD CONSTRAINT instructor_availability_audit_log_actor_id_fkey
        FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE SET NULL;
    END IF;
  END IF;
END;
$$;

-- Indexes for Phase 3 reconstruction & Phase 4 history queries
CREATE INDEX IF NOT EXISTS idx_instructor_availability_audit_log_instructor_block
  ON public.instructor_availability_audit_log(instructor_id, availability_block_id, changed_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_instructor_availability_audit_log_instructor_changed
  ON public.instructor_availability_audit_log(instructor_id, changed_at DESC);

CREATE INDEX IF NOT EXISTS idx_instructor_availability_audit_log_changed_at
  ON public.instructor_availability_audit_log(changed_at DESC);

-- ============================================================================
-- 3. IDEMPOTENT BASELINE & AUTOMATIC AUDIT TRIGGER
-- ============================================================================
-- Baseline existing active blocks (no actor inferred) so Phase 3 knows about
-- pre-existing recurring/range blocks from audit activation onward.
INSERT INTO public.instructor_availability_audit_log (
  instructor_id,
  availability_block_id,
  action,
  old_data,
  new_data,
  actor_id,
  actor_name,
  actor_role,
  source,
  reason,
  changed_at
)
SELECT
  i.id_instructor,
  elem->>'id',
  'create',
  NULL,
  elem,
  NULL,
  NULL,
  NULL,
  'legacy_baseline',
  elem->>'reason',
  clock_timestamp()
FROM public."Instructor" i
CROSS JOIN LATERAL jsonb_array_elements(i.unavailability) AS elem
WHERE i.unavailability IS NOT NULL
  AND jsonb_typeof(i.unavailability) = 'array'
  AND jsonb_array_length(i.unavailability) > 0
  AND NULLIF(elem->>'id', '') IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.instructor_availability_audit_log l
    WHERE l.instructor_id = i.id_instructor
      AND l.availability_block_id = elem->>'id'
  );

CREATE OR REPLACE FUNCTION public.phase1_audit_instructor_unavailability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  attribution jsonb := public.phase0_write_actor();
  v_actor uuid := (attribution->>'actor_id')::uuid;
  v_actor_name text := attribution->>'actor_name';
  v_actor_role text := attribution->>'actor_role';
  v_source text := attribution->>'source';
  v_old_arr jsonb := CASE
    WHEN TG_OP = 'UPDATE' AND OLD.unavailability IS NOT NULL AND jsonb_typeof(OLD.unavailability) = 'array'
    THEN OLD.unavailability
    ELSE '[]'::jsonb
  END;
  v_new_arr jsonb := CASE
    WHEN NEW.unavailability IS NOT NULL AND jsonb_typeof(NEW.unavailability) = 'array'
    THEN NEW.unavailability
    ELSE '[]'::jsonb
  END;
BEGIN
  -- Log created blocks (present in NEW, not in OLD)
  INSERT INTO public.instructor_availability_audit_log (
    instructor_id, availability_block_id, action, old_data, new_data,
    actor_id, actor_name, actor_role, source, reason, changed_at
  )
  SELECT
    NEW.id_instructor,
    n.elem->>'id',
    'create',
    NULL,
    n.elem,
    v_actor,
    v_actor_name,
    v_actor_role,
    v_source,
    n.elem->>'reason',
    clock_timestamp()
  FROM jsonb_array_elements(v_new_arr) AS n(elem)
  WHERE NULLIF(n.elem->>'id', '') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_old_arr) AS o(elem)
      WHERE o.elem->>'id' = n.elem->>'id'
    );

  IF TG_OP = 'UPDATE' THEN
    -- Log modified blocks (same id, payload changed)
    INSERT INTO public.instructor_availability_audit_log (
      instructor_id, availability_block_id, action, old_data, new_data,
      actor_id, actor_name, actor_role, source, reason, changed_at
    )
    SELECT
      NEW.id_instructor,
      n.elem->>'id',
      'update',
      o.elem,
      n.elem,
      v_actor,
      v_actor_name,
      v_actor_role,
      v_source,
      n.elem->>'reason',
      clock_timestamp()
    FROM jsonb_array_elements(v_new_arr) AS n(elem)
    JOIN jsonb_array_elements(v_old_arr) AS o(elem)
      ON o.elem->>'id' = n.elem->>'id'
    WHERE NULLIF(n.elem->>'id', '') IS NOT NULL
      AND o.elem IS DISTINCT FROM n.elem;

    -- Log deleted blocks (present in OLD, removed in NEW)
    INSERT INTO public.instructor_availability_audit_log (
      instructor_id, availability_block_id, action, old_data, new_data,
      actor_id, actor_name, actor_role, source, reason, changed_at
    )
    SELECT
      NEW.id_instructor,
      COALESCE(NULLIF(o.elem->>'id', ''), md5(o.elem::text)),
      'delete',
      o.elem,
      NULL,
      v_actor,
      v_actor_name,
      v_actor_role,
      v_source,
      o.elem->>'reason',
      clock_timestamp()
    FROM jsonb_array_elements(v_old_arr) AS o(elem)
    WHERE NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_new_arr) AS n(elem)
      WHERE n.elem->>'id' = o.elem->>'id'
    );
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_instructor_unavailability ON public."Instructor";
CREATE TRIGGER trg_audit_instructor_unavailability
  AFTER INSERT OR UPDATE OF unavailability ON public."Instructor"
  FOR EACH ROW
  EXECUTE FUNCTION public.phase1_audit_instructor_unavailability();

-- ============================================================================
-- 4. ROW LEVEL SECURITY & PERMISSIONS
-- ============================================================================
ALTER TABLE public.instructor_availability_audit_log ENABLE ROW LEVEL SECURITY;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.instructor_availability_audit_log FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.instructor_availability_audit_log TO authenticated, service_role;

DO $$
BEGIN
  DROP POLICY IF EXISTS instructor_availability_audit_read ON public.instructor_availability_audit_log;
  DROP POLICY IF EXISTS instructor_availability_audit_service_role ON public.instructor_availability_audit_log;
  IF to_regprocedure('public.is_admin_or_team_member()') IS NOT NULL THEN
    EXECUTE 'CREATE POLICY instructor_availability_audit_read ON public.instructor_availability_audit_log FOR SELECT TO authenticated USING (public.is_admin_or_team_member())';
  ELSE
    EXECUTE 'CREATE POLICY instructor_availability_audit_read ON public.instructor_availability_audit_log FOR SELECT TO authenticated USING (true)';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_ensure_unavailability_block_ids(),
  public.phase1_audit_instructor_unavailability()
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;