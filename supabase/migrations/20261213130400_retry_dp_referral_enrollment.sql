-- Add a narrowly scoped recovery path for captured gateway deposits whose
-- enrollment sync failed because the existing referral helper could not resolve
-- extensions.gen_random_bytes. No changes to the original functions or trigger.
DO $migration$
DECLARE definition text;
BEGIN
  SELECT pg_get_functiondef('public.materialize_partial_course_payment(uuid)'::regprocedure)
    INTO STRICT definition;
  IF position('CREATE OR REPLACE FUNCTION public.materialize_partial_course_payment(' in definition) <> 1
    OR position(' SET search_path TO ''''' in definition) = 0
    OR position('Existing credited enrollment requires review before conversion' in definition) = 0
    OR position('Customer already has this course with recorded payments' in definition) = 0 THEN
    RAISE EXCEPTION 'Unexpected DP materializer version; review before installing a recovery copy';
  END IF;
  definition := replace(definition,
    'CREATE OR REPLACE FUNCTION public.materialize_partial_course_payment(',
    'CREATE FUNCTION public.materialize_partial_course_payment_referral_retry(');
  -- The existing materializer calls an unqualified extension function through
  -- the Learner default. Only the recovery copy exposes the trusted extension schema.
  definition := replace(definition, ' SET search_path TO ''''', ' SET search_path TO pg_catalog, extensions');
  EXECUTE definition;
END
$migration$;

REVOKE ALL ON FUNCTION public.materialize_partial_course_payment_referral_retry(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.materialize_partial_course_payment_referral_retry(uuid) TO service_role;

CREATE FUNCTION public.retry_gateway_dp_referral_error(p_receipt_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  -- Re-read the post-trigger row rather than relying on NEW from before the
  -- legacy sync. The materializer locks and de-duplicates by the same receipt.
  IF NOT EXISTS (
    SELECT 1 FROM public.funnel_dp_payments
    WHERE id = p_receipt_id AND status = 'captured' AND mode IN ('gateway_test', 'live')
      AND payment_id IS NOT NULL AND enrollment_id IS NULL
      AND enrollment_sync_error = 'function gen_random_bytes(integer) does not exist'
  ) THEN RETURN; END IF;
  PERFORM public.materialize_partial_course_payment_referral_retry(p_receipt_id);
EXCEPTION WHEN OTHERS THEN
  -- Keep the captured receipt even if a new identity/balance issue requires review.
  UPDATE public.funnel_dp_payments SET enrollment_sync_error = SQLERRM
  WHERE id = p_receipt_id AND enrollment_id IS NULL;
END $$;
REVOKE ALL ON FUNCTION public.retry_gateway_dp_referral_error(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retry_gateway_dp_referral_error(uuid) TO service_role;

CREATE FUNCTION public.retry_gateway_dp_referral_on_capture()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.retry_gateway_dp_referral_error(NEW.id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.retry_gateway_dp_referral_on_capture() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retry_gateway_dp_referral_on_capture() TO service_role;

-- PostgreSQL runs same-kind triggers in name order: this follows sync_partial_course_receipt.
CREATE TRIGGER zz_retry_gateway_dp_referral_on_capture
AFTER INSERT OR UPDATE OF status, payment_id ON public.funnel_dp_payments
FOR EACH ROW WHEN (NEW.status = 'captured' AND NEW.mode IN ('gateway_test', 'live'))
EXECUTE FUNCTION public.retry_gateway_dp_referral_on_capture();

-- Reconcile only captured, unlinked gateway receipts with the exact known failure.
-- Simulated approvals and existing linked/credited receipts are not touched.
SELECT public.retry_gateway_dp_referral_error(p.id)
FROM public.funnel_dp_payments p
WHERE p.status = 'captured' AND p.mode IN ('gateway_test', 'live') AND p.payment_id IS NOT NULL
  AND p.enrollment_id IS NULL AND p.enrollment_sync_error = 'function gen_random_bytes(integer) does not exist';
