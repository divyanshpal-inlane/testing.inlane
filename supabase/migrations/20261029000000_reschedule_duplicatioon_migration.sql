-- Prevent NEW overlapping active reschedule requests without changing history.
-- Manual apply only. This migration performs no request/payment data cleanup.
-- Identity is learner + overlapping lesson_ids because source Schedule IDs and
-- destination dates are not stored today. There is deliberately no time limit.
-- This is a database guard, NOT the full idempotent submission/payment endpoint:
-- callers must resolve 23505 by returning the active request, and must move
-- payment creation into that endpoint's transaction to avoid orphan payments.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_reschedule_active_learner
  ON public.reschedule_requests (learner_id)
  WHERE type = 'reschedule' AND status IN ('pending_payment', 'pending');

CREATE OR REPLACE FUNCTION public.guard_duplicate_active_reschedule()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  -- Existing duplicates may finish payment or be completed/cancelled normally.
  -- Only creation, reactivation, or changes to request identity need checking.
  IF TG_OP = 'UPDATE' THEN
    IF OLD.type = 'reschedule'
       AND OLD.status IN ('completed', 'cancelled')
       AND NEW.type = 'reschedule'
       AND NEW.status IN ('pending_payment', 'pending') THEN
      RAISE EXCEPTION USING
        ERRCODE = '23514',
        MESSAGE = 'A completed or cancelled reschedule request cannot be reopened';
    END IF;

    IF NEW.learner_id IS NOT DISTINCT FROM OLD.learner_id
       AND NEW.lesson_ids IS NOT DISTINCT FROM OLD.lesson_ids
       AND NEW.type IS NOT DISTINCT FROM OLD.type
       AND OLD.status IN ('pending_payment', 'pending') THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.type <> 'reschedule'
     OR NEW.status NOT IN ('pending_payment', 'pending') THEN
    RETURN NEW;
  END IF;

  -- A fresh snapshot after the advisory-lock wait is required. Supabase's
  -- normal READ COMMITTED writes satisfy this. Fail closed for other modes.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING
      ERRCODE = '25000',
      MESSAGE = 'Active reschedule creation requires READ COMMITTED isolation';
  END IF;

  IF cardinality(NEW.lesson_ids) = 0
     OR array_position(NEW.lesson_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'An active reschedule request requires non-null lesson IDs';
  END IF;

  -- Serialize requests for this learner, including batches sharing just one
  -- lesson. Hash collisions only serialize unrelated learners; they do not
  -- affect correctness. SECURITY DEFINER makes the check independent of RLS.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('reschedule-request:' || NEW.learner_id::text, 0)
  );

  IF EXISTS (
    SELECT 1
    FROM public.reschedule_requests AS existing
    WHERE existing.learner_id = NEW.learner_id
      AND existing.type = 'reschedule'
      AND existing.status IN ('pending_payment', 'pending')
      AND existing.id IS DISTINCT FROM NEW.id
      AND existing.lesson_ids && NEW.lesson_ids
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'An active reschedule request already exists for a selected lesson',
      HINT = 'Reuse the existing request and payment; do not create a second payment.';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_duplicate_active_reschedule() FROM PUBLIC;

DROP TRIGGER IF EXISTS guard_duplicate_active_reschedule
  ON public.reschedule_requests;
CREATE TRIGGER guard_duplicate_active_reschedule
  BEFORE INSERT OR UPDATE ON public.reschedule_requests
  FOR EACH ROW EXECUTE FUNCTION public.guard_duplicate_active_reschedule();

COMMIT;
