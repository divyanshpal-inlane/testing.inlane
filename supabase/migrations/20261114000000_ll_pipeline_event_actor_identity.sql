-- Keep an immutable account identity snapshot on LL → DL timeline events.
-- No foreign key: the audit trail must remain readable if an admin is removed.
ALTER TABLE public.ll_pipeline_events
  ADD COLUMN IF NOT EXISTS actor_id uuid,
  ADD COLUMN IF NOT EXISTS actor_phone text;

COMMENT ON COLUMN public.ll_pipeline_events.actor_id IS
  'ID of the admin User account that performed the operation, when available.';
COMMENT ON COLUMN public.ll_pipeline_events.actor_phone IS
  'Phone snapshot of the admin account that performed the operation.';
