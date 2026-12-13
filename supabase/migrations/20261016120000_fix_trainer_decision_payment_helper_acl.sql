-- Metadata-only compatibility fix for mixed-owner installations. CREATE OR
-- REPLACE retained the legacy decision function's postgres owner, while the
-- Phase 0 payment helper was installed by supabase_admin with a private ACL.
-- Grant ONLY the trusted SECURITY DEFINER caller owner its missing dependency;
-- never expose the private helper to PUBLIC/anon/authenticated/service_role.
DO $fix$
DECLARE
  caller regprocedure := to_regprocedure('public.trainer_decision_affected_schedules(uuid,uuid)');
  helper regprocedure := to_regprocedure('public.phase0_payment_eligible(public."Schedule")');
  caller_owner name;
BEGIN
  IF caller IS NULL OR helper IS NULL THEN
    RAISE EXCEPTION 'Trainer decision/payment prerequisites are missing';
  END IF;
  SELECT pg_get_userbyid(proowner) INTO caller_owner FROM pg_proc WHERE oid=caller;
  IF caller_owner NOT IN ('postgres','supabase_admin')
    OR NOT (SELECT prosecdef FROM pg_proc WHERE oid=caller)
    OR NOT (SELECT prosecdef FROM pg_proc WHERE oid=helper) THEN
    RAISE EXCEPTION 'Unexpected trainer decision/payment security boundary; review ownership first';
  END IF;
  IF NOT has_function_privilege(caller_owner,helper,'EXECUTE') THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I',helper,caller_owner);
  END IF;
END $fix$;
