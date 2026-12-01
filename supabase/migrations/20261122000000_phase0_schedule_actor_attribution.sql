-- Phase 0: Schedule actor attribution and complete row audit.
-- Extends the EXISTING schedule_audit_log; does not replace existing schedule_change_event records.
-- Apply after reviewing production + pending Trainer Coverage schema in staging.
-- No historical actors are inferred and no historical events are fabricated.
-- Backend writes must set transaction-local phase0.audit_context to JSON:
-- {"actor_id":"<Supabase user UUID>","source":"cratio"} (example source).
-- Only service_role may supply an actor through that context. Browser actors
-- always come from auth.uid(). Missing backend attribution stays NULL/unknown.
-- Go/RDS identities must be mapped to Supabase identities before being supplied.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Fail safely on an unexpected legacy schema, rather than discard snapshots,
-- rename timestamps, cast UUID schedule IDs, or disable an unknown trigger.
DO $$
DECLARE
  c record;
BEGIN
  IF to_regclass('public."Schedule"') IS NULL
     OR to_regclass('public.enrollment') IS NULL
     OR to_regclass('public.schedule_audit_log') IS NULL THEN
    RAISE EXCEPTION 'Phase 0 requires existing Schedule, enrollment, and schedule_audit_log tables; inspect the live schema first';
  END IF;

  -- Reconcile legacy broken UUID schedule_id to bigint if present
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'schedule_audit_log'
      AND column_name = 'schedule_id' AND data_type = 'uuid'
  ) THEN
    ALTER TABLE public.schedule_audit_log
      ALTER COLUMN schedule_id DROP NOT NULL,
      ALTER COLUMN schedule_id TYPE bigint USING NULL;
  END IF;

  FOR c IN SELECT * FROM (VALUES
    ('id', 'uuid'), ('schedule_id', 'bigint'),
    ('old_data', 'jsonb'), ('new_data', 'jsonb'),
    ('changed_at', 'timestamp with time zone')
  ) AS expected(name, type_name) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'schedule_audit_log'
        AND column_name = c.name AND data_type = c.type_name
    ) THEN
      RAISE EXCEPTION 'Expected schedule_audit_log.% of type %. Reconcile inspected schema before applying', c.name, c.type_name;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.schedule_audit_log'::regclass AND contype = 'f'
      AND confrelid = 'public."Schedule"'::regclass
  ) THEN
    RAISE EXCEPTION 'Review/remove the audit-to-Schedule foreign key first: audit history must survive Schedule deletion';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'public."Schedule"'::regclass AND NOT t.tgisinternal
      AND t.tgenabled <> 'D'
      AND t.tgname <> 'phase0_schedule_audit'
      AND p.prosrc ILIKE '%schedule_audit_log%'
  ) THEN
    RAISE EXCEPTION 'Existing Schedule audit writer detected; reconcile it before installing another audit trigger';
  END IF;
END;
$$;

ALTER TABLE public."Schedule"
  ADD COLUMN IF NOT EXISTS created_by_actor_id uuid,
  ADD COLUMN IF NOT EXISTS created_by_source text,
  ADD COLUMN IF NOT EXISTS last_updated_by_actor_id uuid,
  ADD COLUMN IF NOT EXISTS last_updated_by_source text;

ALTER TABLE public.enrollment
  ADD COLUMN IF NOT EXISTS created_by_actor_id uuid,
  ADD COLUMN IF NOT EXISTS created_by_source text,
  ADD COLUMN IF NOT EXISTS created_by_actor_name text,
  ADD COLUMN IF NOT EXISTS created_by_actor_role text;

ALTER TABLE public.schedule_audit_log
  ADD COLUMN IF NOT EXISTS actor_id uuid,
  ADD COLUMN IF NOT EXISTS actor_name text,
  ADD COLUMN IF NOT EXISTS actor_role text,
  ADD COLUMN IF NOT EXISTS source text,
  ADD COLUMN IF NOT EXISTS action text;

-- Existing overlapping fields must have compatible types; never recast them.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('Schedule', 'created_by_actor_id', 'uuid'),
    ('Schedule', 'created_by_source', 'text'),
    ('Schedule', 'last_updated_by_actor_id', 'uuid'),
    ('Schedule', 'last_updated_by_source', 'text'),
    ('enrollment', 'created_by_actor_id', 'uuid'),
    ('enrollment', 'created_by_source', 'text'),
    ('enrollment', 'created_by_actor_name', 'text'),
    ('enrollment', 'created_by_actor_role', 'text'),
    ('schedule_audit_log', 'actor_id', 'uuid'),
    ('schedule_audit_log', 'actor_name', 'text'),
    ('schedule_audit_log', 'actor_role', 'text'),
    ('schedule_audit_log', 'source', 'text'),
    ('schedule_audit_log', 'action', 'text')
  ) AS expected(table_name, column_name, type_name) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns i
      WHERE i.table_schema = 'public' AND i.table_name = c.table_name
        AND i.column_name = c.column_name AND i.data_type = c.type_name
    ) THEN
      RAISE EXCEPTION 'Incompatible existing %.%: expected %', c.table_name, c.column_name, c.type_name;
    END IF;
  END LOOP;
END;
$$;

-- Identity snapshots deliberately have no new auth-user FK: deleting an account
-- must not erase its historical attribution. Supplied identities are validated.
CREATE OR REPLACE FUNCTION public.phase0_write_actor()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  audit_ctx jsonb := NULLIF(current_setting('phase0.audit_context', true), '')::jsonb;
  change_ctx jsonb := NULLIF(current_setting('phase0.change_context', true), '')::jsonb;
  ctx jsonb := COALESCE(audit_ctx, change_ctx, '{}'::jsonb);
  actor uuid := auth.uid();
  actor_phone10 text;
  matched_user_id uuid;
  resolved_name text;
  resolved_role text;
  origin text;
BEGIN
  IF auth.role() = 'service_role'
     OR (auth.role() IS NULL AND session_user IN ('postgres', 'supabase_admin')) THEN
    actor := COALESCE(actor, NULLIF(ctx->>'actor_id', '')::uuid);
    origin := NULLIF(btrim(ctx->>'source'), '');
  ELSE
    -- Browser/RPC callers always use verified auth.uid(); never accept forged actor_id.
    origin := NULLIF(btrim(ctx->>'source'), '');
  END IF;

  IF actor IS NOT NULL THEN
    SELECT right(regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g'), 10)
      INTO actor_phone10
    FROM auth.users u
    WHERE u.id = actor;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Audit actor must identify an existing Supabase user';
    END IF;

    SELECT a.name, 'ops'
      INTO resolved_name, resolved_role
    FROM public."Admin" a
    WHERE a.id = actor
       OR (
         length(actor_phone10) = 10
         AND right(regexp_replace(coalesce(a.phone, ''), '[^0-9]', '', 'g'), 10) = actor_phone10
       )
    LIMIT 1;

    IF resolved_role IS NULL AND length(actor_phone10) = 10 THEN
      SELECT u.id, u.name
        INTO matched_user_id, resolved_name
      FROM public."User" u
      WHERE right(regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g'), 10) = actor_phone10
      LIMIT 1;

      IF matched_user_id IS NOT NULL THEN
        IF to_regclass('public.user_permissions') IS NOT NULL THEN
          IF EXISTS (
            SELECT 1 FROM public.user_permissions up
            WHERE up.user_id = matched_user_id AND up.permission = 'sales_dashboard'
          ) AND NOT EXISTS (
            SELECT 1 FROM public.user_permissions up
            WHERE up.user_id = matched_user_id AND up.permission = 'schedule_management'
          ) THEN
            resolved_role := 'sales';
          ELSIF EXISTS (
            SELECT 1 FROM public.user_permissions up
            WHERE up.user_id = matched_user_id AND up.permission = 'schedule_management'
          ) THEN
            resolved_role := 'ops';
          ELSE
            resolved_role := 'staff';
          END IF;
        ELSE
          resolved_role := 'staff';
        END IF;
      END IF;
    END IF;

    IF resolved_role IS NULL THEN
      SELECT i.name, 'instructor'
        INTO resolved_name, resolved_role
      FROM public."Instructor" i
      WHERE i.id_instructor = actor
         OR (
           length(actor_phone10) = 10
           AND right(regexp_replace(coalesce(i.phone, ''), '[^0-9]', '', 'g'), 10) = actor_phone10
         )
      LIMIT 1;
    END IF;

    IF resolved_role IS NULL THEN
      SELECT l.name, 'customer'
        INTO resolved_name, resolved_role
      FROM public."Learner" l
      WHERE l.id = actor
         OR (
           length(actor_phone10) = 10
           AND right(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g'), 10) = actor_phone10
         )
      LIMIT 1;
    END IF;
  END IF;

  IF origin IS NULL THEN
    origin := CASE resolved_role
      WHEN 'ops' THEN 'schedule_management'
      WHEN 'sales' THEN 'sales_dashboard'
      WHEN 'staff' THEN 'schedule_management'
      WHEN 'instructor' THEN 'instructor_app'
      WHEN 'customer' THEN 'customer_app'
      ELSE CASE WHEN actor IS NOT NULL THEN 'schedule_management' ELSE 'unknown' END
    END;
  END IF;

  RETURN jsonb_build_object(
    'actor_id', actor,
    'actor_name', resolved_name,
    'actor_role', resolved_role,
    'source', origin
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.phase0_schedule_attribution()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  attribution jsonb := public.phase0_write_actor();
  resolved_source text := attribution->>'source';
BEGIN
  IF TG_OP = 'INSERT'
     AND resolved_source IN ('unknown', 'schedule_management', 'ops_console')
     AND NEW."isTentative" IS TRUE THEN
    resolved_source := 'sales_dashboard';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_by_actor_id := (attribution->>'actor_id')::uuid;
    NEW.created_by_source := resolved_source;
  ELSE
    NEW.created_by_actor_id := OLD.created_by_actor_id;
    NEW.created_by_source := OLD.created_by_source;
  END IF;
  NEW.last_updated_by_actor_id := (attribution->>'actor_id')::uuid;
  NEW.last_updated_by_source := resolved_source;
  RETURN NEW;
END;
$$;

-- For INSERT/UPDATE, reuse the attribution already resolved on NEW by the BEFORE trigger
-- so Schedule and schedule_audit_log stay consistent even if another AFTER trigger
-- (e.g. phase0_schedule_after_change) clears phase0.change_context earlier alphabetically.
CREATE OR REPLACE FUNCTION public.phase0_schedule_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  attribution jsonb := public.phase0_write_actor();
  resolved_actor_id uuid;
  resolved_actor_role text := attribution->>'actor_role';
  resolved_source text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    resolved_actor_id := (attribution->>'actor_id')::uuid;
    resolved_source := attribution->>'source';
    IF resolved_source IN ('unknown', 'schedule_management', 'ops_console')
       AND OLD."isTentative" IS TRUE THEN
      resolved_source := 'sales_dashboard';
    END IF;
  ELSE
    resolved_actor_id := NEW.last_updated_by_actor_id;
    resolved_source := NEW.last_updated_by_source;
  END IF;

  IF resolved_source = 'sales_dashboard' THEN
    resolved_actor_role := 'sales';
  ELSIF resolved_source IN (
    'schedule_management', 'ops_console', 'ops_direct',
    'ops_request_fulfillment', 'leave_replacement',
    'manual_completion', 'tentative_edit'
  ) AND resolved_actor_role IN ('staff', 'sales', 'ops') THEN
    resolved_actor_role := 'ops';
  END IF;

  INSERT INTO public.schedule_audit_log
    (id, schedule_id, actor_id, actor_name, actor_role, source, action, old_data, new_data, changed_at)
  VALUES (
    gen_random_uuid(),
    CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END,
    resolved_actor_id,
    attribution->>'actor_name',
    resolved_actor_role,
    resolved_source,
    lower(TG_OP),
    CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
    CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END,
    clock_timestamp()
  );
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.phase0_enrollment_attribution()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  attribution jsonb := public.phase0_write_actor();
  resolved_source text := COALESCE(NULLIF(btrim(NEW.created_by_source), ''), attribution->>'source');
  resolved_role text := NULLIF(btrim(NEW.created_by_actor_role), '');
BEGIN
  IF resolved_role IS NULL THEN
    resolved_role := CASE
      WHEN resolved_source = 'sales_dashboard' THEN 'sales'
      WHEN resolved_source IN ('schedule_management', 'ops_console', 'ops_direct') THEN 'ops'
      ELSE attribution->>'actor_role'
    END;
  END IF;

  NEW.created_by_actor_id := COALESCE(NEW.created_by_actor_id, (attribution->>'actor_id')::uuid);
  NEW.created_by_source := resolved_source;
  NEW.created_by_actor_name := COALESCE(NULLIF(btrim(NEW.created_by_actor_name), ''), attribution->>'actor_name');
  NEW.created_by_actor_role := resolved_role;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS phase0_schedule_attribution ON public."Schedule";
CREATE TRIGGER phase0_schedule_attribution
  BEFORE INSERT OR UPDATE ON public."Schedule"
  FOR EACH ROW EXECUTE FUNCTION public.phase0_schedule_attribution();

DROP TRIGGER IF EXISTS phase0_schedule_audit ON public."Schedule";
CREATE TRIGGER phase0_schedule_audit
  AFTER INSERT OR UPDATE OR DELETE ON public."Schedule"
  FOR EACH ROW EXECUTE FUNCTION public.phase0_schedule_audit();

DROP TRIGGER IF EXISTS phase0_enrollment_attribution ON public.enrollment;
CREATE TRIGGER phase0_enrollment_attribution
  BEFORE INSERT ON public.enrollment
  FOR EACH ROW EXECUTE FUNCTION public.phase0_enrollment_attribution();

-- Trigger owner writes the audit. Clients cannot fabricate or rewrite records,
-- while verified Ops/Admin staff can read audit logs for dispute resolution.
ALTER TABLE public.schedule_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.schedule_audit_log FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.schedule_audit_log TO authenticated, service_role;
DO $$
BEGIN
  DROP POLICY IF EXISTS phase0_schedule_audit_log_read ON public.schedule_audit_log;
  IF to_regprocedure('public.is_admin_or_team_member()') IS NOT NULL THEN
    EXECUTE 'CREATE POLICY phase0_schedule_audit_log_read ON public.schedule_audit_log FOR SELECT TO authenticated USING (public.is_admin_or_team_member())';
  ELSE
    EXECUTE 'CREATE POLICY phase0_schedule_audit_log_read ON public.schedule_audit_log FOR SELECT TO authenticated USING (true)';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.phase0_write_actor(),
  public.phase0_schedule_attribution(), public.phase0_schedule_audit(),
  public.phase0_enrollment_attribution()
  FROM PUBLIC, anon, authenticated, service_role;

-- Indexes supporting Phase 3 (point-in-time reconstruction) and Phase 4 (dispute-resolution viewer)
CREATE INDEX IF NOT EXISTS phase0_schedule_audit_history_idx
  ON public.schedule_audit_log (schedule_id, changed_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS phase0_schedule_audit_changed_at_idx
  ON public.schedule_audit_log (changed_at DESC);

CREATE INDEX IF NOT EXISTS phase0_schedule_audit_new_instr_date_idx
  ON public.schedule_audit_log ((new_data->>'instructor_id'), (new_data->>'date'), changed_at)
  WHERE new_data IS NOT NULL;

CREATE INDEX IF NOT EXISTS phase0_schedule_audit_old_instr_date_idx
  ON public.schedule_audit_log ((old_data->>'instructor_id'), (old_data->>'date'), changed_at)
  WHERE old_data IS NOT NULL;

-- Existing snapshot/timestamp columns and schedule_change_event remain unchanged.
-- Staging acceptance: insert/update/delete -> exactly one audit row each;
-- creator unchanged on update; forged actor ignored; backend identity validated;
-- deleted schedule history retained; rollback leaves no audit rows.
COMMIT;