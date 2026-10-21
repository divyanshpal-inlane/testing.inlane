-- Schedule.enabled defaults to false on legacy/admin-created rows; it is NOT
-- the canonical class state. Keep booking/status semantics unchanged: only
-- actual class status, pause reason and lesson-level payment unlock gate the
-- coverage queue. Do not hide a booked, paid class because of this legacy flag.
DO $patch$
DECLARE signature regprocedure := 'public.trainer_coverage_payment_eligible(public."Schedule")'::regprocedure;
  definition text;
  needle text := 'AND p_schedule.enabled IS DISTINCT FROM false';
BEGIN
  definition:=pg_get_functiondef(signature);
  IF (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN
    RAISE EXCEPTION 'Unexpected per-class coverage helper; refusing unrelated eligibility changes';
  END IF;
  EXECUTE replace(definition,needle,'');
END $patch$;
