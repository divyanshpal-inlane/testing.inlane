-- Operations now reallocates affected learners directly. Preserve historical
-- decisions and all payment, availability, authorization and booking contracts.
-- Only remove the two former consent guards; do not recreate/replay Phase 0.
DO $direct$
DECLARE
  target record;
  signature regprocedure;
  definition text;
  guard text;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('public.get_ops_replacement_context(bigint)', $guard$
 IF EXISTS(SELECT 1 FROM trainer_reallocation_decision d JOIN "Schedule" s ON s.learner_id=d.learner_id AND s.instructor_id=d.instructor_id
   WHERE s.id=p_schedule_id AND d.closed_at IS NULL AND s.id=ANY(d.affected_schedule_ids) AND d.state<>'NEW_INSTRUCTOR') THEN
  RAISE EXCEPTION 'Learner decision does not permit replacement search' USING ERRCODE='23514'; END IF;$guard$),
    ('public.ops_apply_schedule_changes(jsonb,text,text,text,boolean)', $guard$
  IF EXISTS(SELECT 1 FROM trainer_reallocation_decision d WHERE d.learner_id=old_row.learner_id AND d.instructor_id=old_row.instructor_id AND d.closed_at IS NULL
    AND old_row.id=ANY(d.affected_schedule_ids) AND d.state<>'NEW_INSTRUCTOR') AND (item->>'instructor_id')::uuid IS DISTINCT FROM old_row.instructor_id THEN
    RAISE EXCEPTION 'Learner decision does not permit instructor replacement' USING ERRCODE='23514'; END IF;$guard$)
  ) AS guards(name,body) LOOP
    signature:=to_regprocedure(target.name);
    -- Phase 0 is optional on older installations; never add a parallel workflow.
    IF signature IS NULL THEN CONTINUE; END IF;
    definition:=replace(pg_get_functiondef(signature),E'\r\n',E'\n');
    -- The guard text may arrive with Windows line endings (a pasted file); compare like with like.
    guard:=replace(target.body,E'\r\n',E'\n');
    IF strpos(definition,guard)>0 THEN
      IF (length(definition)-length(replace(definition,guard,'')))/length(guard)<>1 THEN
        RAISE EXCEPTION 'Unexpected duplicate consent guard in %',signature;
      END IF;
      EXECUTE replace(definition,guard,'');
    ELSIF strpos(definition,'trainer_reallocation_decision')>0 THEN
      RAISE EXCEPTION 'Consent guard differs in %; review before changing it',signature;
    END IF;
  END LOOP;

  -- Learner decisions are RETIRED, not merely hidden: nothing may call any part of
  -- the feature. Rows and function bodies are kept (history/migration compatibility,
  -- and the guard-removal tests), but every decision entry point is closed for every
  -- role. trainer_decision_affected_schedules stays service-only: it is an internal
  -- read helper that no user-facing path calls.
  FOR signature IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname IN (
      'prepare_trainer_decision','respond_trainer_decision','get_my_trainer_decisions',
      'set_trainer_decision_leave_dates','claim_trainer_decision_notification',
      'get_trainer_decision_notification_claim','finish_trainer_decision_notification',
      'get_trainer_decision_search_permission','close_trainer_decision_episode') LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',signature);
  END LOOP;

  -- The decision episode trigger would otherwise keep firing on every Instructor
  -- status / enabled change for a feature that no longer exists.
  DROP TRIGGER IF EXISTS trainer_decision_episode_closed ON public."Instructor";

  -- Learners can no longer read decision rows (service role / owner keep access).
  IF to_regclass('public.trainer_reallocation_decision') IS NOT NULL THEN
    DROP POLICY IF EXISTS trainer_decision_read ON public.trainer_reallocation_decision;
    REVOKE ALL ON TABLE public.trainer_reallocation_decision FROM PUBLIC,anon,authenticated;
  END IF;
END $direct$;