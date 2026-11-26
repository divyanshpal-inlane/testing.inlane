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
     OR to_regclass('public.schedule_audit_log') IS NULL THEN
    RAISE EXCEPTION 'Phase 0 requires existing Schedule and schedule_audit_log tables; inspect the live schema first';
  END IF;

  -- Reconcile legacy broken UUID schedule_id to bigint if present
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'schedule_audit_log'
      AND column_name = 'schedule_id' AND data_type = 'uuid'
  ) THEN
    ALTER TABLE public.schedule_audit_log ALTER COLUMN schedule_id TYPE bigint USING NULL;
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

ALTER TABLE public.schedule_audit_log
  ADD COLUMN IF NOT EXISTS actor_id uuid,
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
    ('schedule_audit_log', 'actor_id', 'uuid'),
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
  origin text;
BEGIN
  IF auth.role() = 'service_role'
     OR (auth.role() IS NULL AND session_user IN ('postgres', 'supabase_admin')) THEN
    actor := COALESCE(actor, NULLIF(ctx->>'actor_id', '')::uuid);
    origin := COALESCE(NULLIF(btrim(ctx->>'source'), ''), 'unknown');
  ELSE
    -- Browser/RPC callers always use verified auth.uid(); never accept forged actor_id.
    origin := COALESCE(
      NULLIF(btrim(change_ctx->>'source'), ''),
      CASE WHEN actor IS NOT NULL THEN 'ops_console' ELSE 'unknown' END
    );
  END IF;
  IF actor IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users WHERE id = actor) THEN
    RAISE EXCEPTION 'Audit actor must identify an existing Supabase user';
  END IF;
  RETURN jsonb_build_object('actor_id', actor, 'source', origin);
END;
$$;

CREATE OR REPLACE FUNCTION public.phase0_schedule_attribution()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  attribution jsonb := public.phase0_write_actor();
  resolved_source text := attribution->>'source';
BEGIN
  IF resolved_source = 'unknown' AND NEW."isTentative" IS TRUE THEN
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

CREATE OR REPLACE FUNCTION public.phase0_schedule_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  attribution jsonb := public.phase0_write_actor();
  resolved_source text := attribution->>'source';
BEGIN
  IF TG_OP <> 'DELETE'
     AND resolved_source = 'unknown'
     AND NEW."isTentative" IS TRUE THEN
    resolved_source := 'sales_dashboard';
  ELSIF TG_OP = 'DELETE'
     AND resolved_source = 'unknown'
     AND OLD."isTentative" IS TRUE THEN
    resolved_source := 'sales_dashboard';
  END IF;
  INSERT INTO public.schedule_audit_log
    (id, schedule_id, actor_id, source, action, old_data, new_data, changed_at)
  VALUES (
    gen_random_uuid(), CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END,
    (attribution->>'actor_id')::uuid, resolved_source, lower(TG_OP),
    CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
    CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END,
    clock_timestamp()
  );
  RETURN NULL;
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
  public.phase0_schedule_attribution(), public.phase0_schedule_audit()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE INDEX IF NOT EXISTS phase0_schedule_audit_history_idx
  ON public.schedule_audit_log (schedule_id, changed_at DESC, id DESC);

-- Existing snapshot/timestamp columns and schedule_change_event remain unchanged.
-- Staging acceptance: insert/update/delete -> exactly one audit row each;
-- creator unchanged on update; forged actor ignored; backend identity validated;
-- deleted schedule history retained; rollback leaves no audit rows.
COMMIT;
