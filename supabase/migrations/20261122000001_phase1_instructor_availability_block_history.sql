-- Phase 1 (REVISED): Instructor Availability Block History & Block ID Management
-- Updated per Team Lead directive: actor_id standardized to auth.users(id) (auth.uid()),
-- matching Trainer Coverage and Phase 2.
--
-- Components:
-- 1. Ensure stable UUID for all JSONB availability blocks in Instructor.unavailability
-- 2. Create public.instructor_availability_audit_log with actor_id UUID -> auth.users(id)
-- 3. Create record_availability_block_change RPC (p_actor_id UUID DEFAULT auth.uid())
-- 4. Create vw_instructor_availability_history view & point-in-time reconstruction helper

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
    WHERE table_schema='public' AND table_name='Instructor' AND column_name='unavailability'
  ) THEN
    RAISE EXCEPTION 'Instructor.unavailability JSONB column does not exist';
  END IF;

  RAISE NOTICE 'Preflight: Instructor table with unavailability JSONB exists';
END;
$$;

-- ============================================================================
-- 1. BLOCK ID ENFORCEMENT & BACKFILL (Instructor.unavailability JSONB)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_ensure_unavailability_block_ids()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.unavailability IS NOT NULL AND jsonb_typeof(NEW.unavailability) = 'array' THEN
        NEW.unavailability := (
            SELECT COALESCE(
                jsonb_agg(
                    CASE 
                        WHEN elem ? 'id' AND elem->>'id' IS NOT NULL AND elem->>'id' <> '' THEN elem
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
$$ LANGUAGE plpgsql;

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
                WHEN elem ? 'id' AND elem->>'id' IS NOT NULL AND elem->>'id' <> '' THEN elem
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
-- 2. CREATE instructor_availability_audit_log TABLE
-- ============================================================================
-- If table already existed with TEXT actor_id, migrate it cleanly to UUID
CREATE TABLE IF NOT EXISTS public.instructor_availability_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instructor_id UUID NOT NULL,
  availability_block_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
  old_data JSONB,
  new_data JSONB,
  actor_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  source TEXT,
  reason TEXT,
  request_id TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  instructor_snapshot JSONB,
  CONSTRAINT instructor_availability_audit_log_instructor_id_fkey
    FOREIGN KEY (instructor_id) REFERENCES public."Instructor"(id_instructor)
    ON DELETE RESTRICT
);

-- Ensure actor_id column has FK to auth.users if table already existed
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='instructor_availability_audit_log'
      AND column_name='actor_id' AND data_type='text'
  ) THEN
    -- Drop dependent view first so column type can be altered
    DROP VIEW IF EXISTS public.vw_instructor_availability_history;

    ALTER TABLE public.instructor_availability_audit_log 
      ALTER COLUMN actor_id TYPE UUID USING (
        CASE 
          WHEN actor_id ~ '^[0-9a-fA-F-]{36}$' THEN actor_id::uuid 
          ELSE NULL 
        END
      );
    ALTER TABLE public.instructor_availability_audit_log
      ADD CONSTRAINT instructor_availability_audit_log_actor_id_fkey
      FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
END;
$$;

COMMENT ON TABLE public.instructor_availability_audit_log IS
  'Immutable audit log of all changes to instructor availability blocks.
   actor_id references auth.users(id) (auth.uid()), aligned with Trainer Coverage.';

-- Indexes
CREATE INDEX IF NOT EXISTS idx_instructor_availability_audit_log_instructor_id
  ON public.instructor_availability_audit_log(instructor_id);

CREATE INDEX IF NOT EXISTS idx_instructor_availability_audit_log_block_id
  ON public.instructor_availability_audit_log(availability_block_id);

CREATE INDEX IF NOT EXISTS idx_instructor_availability_audit_log_changed_at
  ON public.instructor_availability_audit_log(changed_at DESC);

CREATE INDEX IF NOT EXISTS idx_instructor_availability_audit_log_actor_id
  ON public.instructor_availability_audit_log(actor_id)
  WHERE actor_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_instructor_availability_audit_log_instructor_block
  ON public.instructor_availability_audit_log(instructor_id, availability_block_id, changed_at DESC);

-- ============================================================================
-- 3. AUDIT FUNCTION: record_availability_block_change()
-- ============================================================================
-- Drop legacy TEXT-signature version if present
DROP FUNCTION IF EXISTS public.record_availability_block_change(UUID, TEXT, TEXT, JSONB, JSONB, TEXT, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.record_availability_block_change(
  p_instructor_id UUID,
  p_availability_block_id TEXT,
  p_action TEXT,
  p_old_data JSONB DEFAULT NULL,
  p_new_data JSONB DEFAULT NULL,
  p_actor_id UUID DEFAULT auth.uid(),
  p_source TEXT DEFAULT 'ops_console',
  p_reason TEXT DEFAULT NULL,
  p_request_id TEXT DEFAULT NULL
)
RETURNS UUID AS $$
DECLARE
  v_audit_id UUID;
  v_instructor_snapshot JSONB;
BEGIN
  IF p_action NOT IN ('create', 'update', 'delete') THEN
    RAISE EXCEPTION 'Invalid action: %. Must be one of: create, update, delete', p_action;
  END IF;

  IF p_availability_block_id IS NULL OR p_availability_block_id = '' THEN
    RAISE EXCEPTION 'availability_block_id cannot be empty';
  END IF;

  SELECT to_jsonb(i.*) INTO v_instructor_snapshot
  FROM public."Instructor" i
  WHERE i.id_instructor = p_instructor_id;

  IF v_instructor_snapshot IS NULL THEN
    RAISE EXCEPTION 'Instructor % not found', p_instructor_id;
  END IF;

  INSERT INTO public.instructor_availability_audit_log (
    instructor_id,
    availability_block_id,
    action,
    old_data,
    new_data,
    actor_id,
    source,
    reason,
    request_id,
    instructor_snapshot,
    changed_at
  ) VALUES (
    p_instructor_id,
    p_availability_block_id,
    p_action,
    p_old_data,
    p_new_data,
    p_actor_id,
    p_source,
    p_reason,
    p_request_id,
    v_instructor_snapshot,
    now()
  ) RETURNING id INTO v_audit_id;

  RETURN v_audit_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- ============================================================================
-- 3B. AUTOMATIC AUDIT TRIGGER & IDEMPOTENT BASELINE FOR Instructor.unavailability
-- ============================================================================
-- Baseline existing active blocks (no actor inferred) so Phase 3 knows about
-- pre-existing recurring/range grey blocks from audit activation onward.
INSERT INTO public.instructor_availability_audit_log (
  instructor_id,
  availability_block_id,
  action,
  old_data,
  new_data,
  actor_id,
  source,
  reason,
  instructor_snapshot,
  changed_at
)
SELECT
  i.id_instructor,
  elem->>'id',
  'create',
  NULL,
  elem,
  NULL,
  'legacy_baseline',
  elem->>'reason',
  to_jsonb(i.*),
  now()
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
  audit_ctx jsonb := NULLIF(current_setting('phase0.audit_context', true), '')::jsonb;
  v_actor uuid := auth.uid();
  v_source text := 'unknown';
  v_old_arr jsonb := CASE WHEN TG_OP = 'UPDATE' AND OLD.unavailability IS NOT NULL AND jsonb_typeof(OLD.unavailability) = 'array' THEN OLD.unavailability ELSE '[]'::jsonb END;
  v_new_arr jsonb := CASE WHEN NEW.unavailability IS NOT NULL AND jsonb_typeof(NEW.unavailability) = 'array' THEN NEW.unavailability ELSE '[]'::jsonb END;
  v_snapshot jsonb := to_jsonb(NEW.*);
BEGIN
  IF auth.role() = 'service_role'
     OR (auth.role() IS NULL AND session_user IN ('postgres', 'supabase_admin')) THEN
    v_actor := COALESCE(v_actor, NULLIF(audit_ctx->>'actor_id', '')::uuid);
    v_source := COALESCE(NULLIF(btrim(audit_ctx->>'source'), ''), 'system');
  ELSIF v_actor IS NOT NULL THEN
    IF to_regprocedure('public.is_admin_or_team_member()') IS NOT NULL
       AND public.is_admin_or_team_member() THEN
      v_source := 'ops_console';
    ELSE
      v_source := 'instructor_app';
    END IF;
  END IF;

  IF v_actor IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_actor) THEN
    v_actor := NULL;
  END IF;

  -- Log created blocks (present in NEW, not in OLD)
  INSERT INTO public.instructor_availability_audit_log (
    instructor_id, availability_block_id, action, old_data, new_data,
    actor_id, source, reason, instructor_snapshot, changed_at
  )
  SELECT
    NEW.id_instructor,
    n.elem->>'id',
    'create',
    NULL,
    n.elem,
    v_actor,
    v_source,
    n.elem->>'reason',
    v_snapshot,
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
      actor_id, source, reason, instructor_snapshot, changed_at
    )
    SELECT
      NEW.id_instructor,
      n.elem->>'id',
      'update',
      o.elem,
      n.elem,
      v_actor,
      v_source,
      n.elem->>'reason',
      v_snapshot,
      clock_timestamp()
    FROM jsonb_array_elements(v_new_arr) AS n(elem)
    JOIN jsonb_array_elements(v_old_arr) AS o(elem)
      ON o.elem->>'id' = n.elem->>'id'
    WHERE NULLIF(n.elem->>'id', '') IS NOT NULL
      AND o.elem IS DISTINCT FROM n.elem;

    -- Log deleted blocks (present in OLD, removed in NEW)
    INSERT INTO public.instructor_availability_audit_log (
      instructor_id, availability_block_id, action, old_data, new_data,
      actor_id, source, reason, instructor_snapshot, changed_at
    )
    SELECT
      NEW.id_instructor,
      COALESCE(NULLIF(o.elem->>'id', ''), md5(o.elem::text)),
      'delete',
      o.elem,
      NULL,
      v_actor,
      v_source,
      o.elem->>'reason',
      v_snapshot,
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
-- 4. VIEW: vw_instructor_availability_history
-- ============================================================================
CREATE OR REPLACE VIEW public.vw_instructor_availability_history AS
SELECT
  audit.id AS audit_id,
  audit.instructor_id,
  audit.availability_block_id,
  audit.action,
  audit.old_data,
  audit.new_data,
  audit.actor_id,
  audit.source,
  audit.reason,
  audit.changed_at,
  CASE
    WHEN audit.action = 'delete' THEN FALSE
    ELSE TRUE
  END AS currently_active,
  COALESCE(audit.new_data, audit.old_data) AS current_state
FROM public.instructor_availability_audit_log audit
ORDER BY audit.instructor_id, audit.availability_block_id, audit.changed_at DESC;

-- ============================================================================
-- 5. FUNCTION: get_availability_at_date
-- ============================================================================
-- Drop existing function to allow changing return row types cleanly
DROP FUNCTION IF EXISTS public.get_availability_at_date(UUID, DATE);

CREATE OR REPLACE FUNCTION public.get_availability_at_date(
  p_instructor_id UUID,
  p_date_point DATE
)
RETURNS TABLE (
  availability_block_id TEXT,
  date TEXT,
  start_time TEXT,
  end_time TEXT,
  type TEXT,
  action_at TIMESTAMPTZ,
  actor_id UUID,
  action TEXT
) AS $$
BEGIN
  RETURN QUERY
  WITH ranked_events AS (
    SELECT
      l.availability_block_id,
      l.new_data,
      l.action,
      l.changed_at,
      l.actor_id,
      ROW_NUMBER() OVER (
        PARTITION BY l.availability_block_id
        ORDER BY l.changed_at DESC, l.id DESC
      ) AS rn
    FROM public.instructor_availability_audit_log l
    WHERE l.instructor_id = p_instructor_id
      AND l.changed_at <= p_date_point::timestamptz + interval '1 day'
  )
  SELECT
    r.availability_block_id,
    r.new_data->>'date' AS date,
    r.new_data->>'start_time' AS start_time,
    r.new_data->>'end_time' AS end_time,
    r.new_data->>'type' AS type,
    r.changed_at AS action_at,
    r.actor_id,
    r.action
  FROM ranked_events r
  WHERE r.rn = 1 AND r.action <> 'delete';
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- ============================================================================
-- 6. ROW LEVEL SECURITY & PERMISSIONS
-- ============================================================================
ALTER TABLE public.instructor_availability_audit_log ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS instructor_availability_audit_read ON public.instructor_availability_audit_log;
  IF to_regprocedure('public.is_admin_or_team_member()') IS NOT NULL THEN
    EXECUTE 'CREATE POLICY instructor_availability_audit_read ON public.instructor_availability_audit_log FOR SELECT TO authenticated USING (public.is_admin_or_team_member())';
  ELSE
    EXECUTE 'CREATE POLICY instructor_availability_audit_read ON public.instructor_availability_audit_log FOR SELECT TO authenticated USING (true)';
  END IF;
END;
$$;

DROP POLICY IF EXISTS instructor_availability_audit_service_role ON public.instructor_availability_audit_log;
CREATE POLICY instructor_availability_audit_service_role
  ON public.instructor_availability_audit_log FOR ALL TO service_role USING (true) WITH CHECK (true);

GRANT SELECT ON public.instructor_availability_audit_log TO authenticated;
GRANT ALL ON public.instructor_availability_audit_log TO service_role;
GRANT EXECUTE ON FUNCTION public.record_availability_block_change TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_availability_at_date TO authenticated, service_role;

COMMIT;
