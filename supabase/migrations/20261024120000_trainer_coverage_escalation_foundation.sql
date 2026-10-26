-- Phase 3.2 only: routing references and current-level metadata, not a timer.
-- Account IDs belong in local/server configuration, never in this migration.
-- Admin and User are independent profile identities; User.admin_id is NOT the
-- User's own Admin identity. Keep profile data/columns and permissions unchanged.
SET LOCAL lock_timeout = '10s';

-- The inspected Admin PK is phone, while application references use its UUID.
-- Add only the candidate-key protection needed for a real FK; never rewrite IDs
-- or replace the existing PK. Existing equivalent indexes need no duplicate.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid
      AND a.attname='id'
    WHERE i.indrelid='public."Admin"'::regclass AND i.indisunique
      AND i.indisvalid AND i.indimmediate AND i.indnkeyatts=1
      AND i.indkey[0]=a.attnum AND i.indpred IS NULL AND i.indexprs IS NULL
  ) THEN
    ALTER TABLE public."Admin" ADD CONSTRAINT admin_escalation_id_unique UNIQUE(id);
  END IF;
END $$;

CREATE TABLE public.trainer_coverage_escalation_owners (
  escalation_level smallint PRIMARY KEY
    CHECK (escalation_level BETWEEN 1 AND 3),
  user_id uuid REFERENCES public."User"(id) ON DELETE RESTRICT,
  admin_id uuid REFERENCES public."Admin"(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trainer_coverage_escalation_one_owner CHECK (
    (user_id IS NOT NULL AND admin_id IS NULL) OR
    (user_id IS NULL AND admin_id IS NOT NULL)
  )
);
COMMENT ON TABLE public.trainer_coverage_escalation_owners IS
  'Service-only routing configuration: one existing User OR Admin per fixed escalation level. Not accounts, permissions or a case store. 1=Support Lead, 2=Operations Manager, 3=City Operations Head.';

-- Supabase installations can inherit broad default ACLs. Remove those instead
-- of relying only on RLS (or exposing new role data through the open Admin table).
ALTER TABLE public.trainer_coverage_escalation_owners ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE grantee_oid oid;
BEGIN
  FOR grantee_oid IN
    SELECT DISTINCT a.grantee FROM pg_class c
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
    WHERE c.oid='public.trainer_coverage_escalation_owners'::regclass
      AND a.grantee<>c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.trainer_coverage_escalation_owners FROM %s',
      CASE WHEN grantee_oid=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(grantee_oid)) END);
  END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON public.trainer_coverage_escalation_owners TO service_role;

ALTER TABLE public.trainer_reallocation
  ADD COLUMN escalation_level smallint,
  ADD COLUMN escalated_to_level_at timestamptz,
  ADD CONSTRAINT trainer_reallocation_escalation_level_check
    CHECK (escalation_level BETWEEN 1 AND 3),
  ADD CONSTRAINT trainer_reallocation_escalation_owner_fk
    FOREIGN KEY (escalation_level)
    REFERENCES public.trainer_coverage_escalation_owners(escalation_level)
    ON DELETE RESTRICT,
  ADD CONSTRAINT trainer_reallocation_escalation_time_check CHECK (
    (escalation_level IS NULL AND escalated_to_level_at IS NULL) OR
    (escalation_level IS NOT NULL AND escalated_to_level_at IS NOT NULL
      AND isfinite(escalated_to_level_at) AND escalated_to_level_at>=created_at)
  );
COMMENT ON COLUMN public.trainer_reallocation.escalation_level IS
  'NULL=General Queue/not yet escalated; 1=Support Lead, 2=Operations Manager, 3=City Operations Head. No historical level is inferred.';
COMMENT ON COLUMN public.trainer_reallocation.escalated_to_level_at IS
  'Explicit entry time for the current level; NULL in General Queue. Writers must change level and entry time atomically. Never reset by polling or status updates.';

-- This validates explicit metadata writes only. It never chooses a level,
-- stamps a time, updates another row, sends, schedules, or invents an event.
CREATE FUNCTION public.validate_trainer_escalation_entry() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW.escalated_to_level_at>clock_timestamp() THEN
    RAISE EXCEPTION 'A level entry timestamp cannot be in the future'
      USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF NEW.escalation_level IS NOT DISTINCT FROM OLD.escalation_level THEN
    IF NEW.escalated_to_level_at IS DISTINCT FROM OLD.escalated_to_level_at THEN
      RAISE EXCEPTION 'A level entry timestamp cannot change without changing escalation level'
        USING ERRCODE='23514';
    END IF;
  ELSIF NEW.escalation_level IS NOT NULL AND OLD.escalated_to_level_at IS NOT NULL
    AND NEW.escalated_to_level_at<=OLD.escalated_to_level_at THEN
    RAISE EXCEPTION 'A new escalation level requires a later entry timestamp'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.validate_trainer_escalation_entry() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER validate_trainer_escalation_entry
  BEFORE INSERT OR UPDATE OF escalation_level,escalated_to_level_at
  ON public.trainer_reallocation FOR EACH ROW
  EXECUTE FUNCTION public.validate_trainer_escalation_entry();

-- Match the canonical non-resolved case predicate; do not redefine statuses.
-- Completed/reallocated evidence is still evaluated by existing Phase 1 rules.
CREATE INDEX trainer_reallocation_escalation_queue_idx
  ON public.trainer_reallocation(escalation_level,escalated_to_level_at)
  WHERE status<>'resolved' AND escalation_level IS NOT NULL;

-- Existing rows retain every original value, including status/created_at/audit.
-- Both new columns default to NULL: migration is not an escalation transition.
-- No owner is seeded here: deployment-specific configuration must use existing
-- profile primary keys, with no user/admin/auth provisioning or grants.
NOTIFY pgrst, 'reload schema';
