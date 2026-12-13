-- Coverage is an actionable per-Schedule queue, not all planned lessons in an
-- active/half-paid enrollment. Reuse the existing enrollment association and
-- payment vocabulary, plus the SAME unlocked_lessons membership used by the
-- learner lesson plan. Do NOT tighten the general planning/booking helper:
-- Operations may still plan the whole course before the balance is paid.
CREATE FUNCTION public.trainer_coverage_payment_eligible(p_schedule public."Schedule")
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT public.phase0_payment_eligible(p_schedule)
   AND p_schedule.enabled IS DISTINCT FROM false
   AND coalesce(p_schedule.status,'') NOT IN ('paused','pending_payment')
   AND lower(btrim(coalesce(p_schedule.pause_reason,'')))<>'payment'
   AND EXISTS (
     SELECT 1 FROM enrollment e
     WHERE e.id=public.phase0_schedule_enrollment(p_schedule)
       AND (e.payment_status='full_paid' OR (
         e.payment_status='half_paid' AND EXISTS (
           SELECT 1 FROM "Lesson" lesson
           WHERE lesson.id=p_schedule.lesson_id
             AND lesson.course_id IS NOT DISTINCT FROM p_schedule.course_id
             AND lesson.number=ANY(coalesce(e.unlocked_lessons,'{}'::integer[]))
         )
       ))
   )
$$;
-- Internal projection helper, not a new user-facing RPC/API.
REVOKE ALL ON FUNCTION public.trainer_coverage_payment_eligible(public."Schedule") FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE target record; signature regprocedure; definition text;
BEGIN
 -- Match the existing private payment helper's owner, so security-definer
 -- projections keep their existing execution boundary without public grants.
 EXECUTE format('ALTER FUNCTION public.trainer_coverage_payment_eligible(public."Schedule") OWNER TO %I',
   (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='public.phase0_payment_eligible(public."Schedule")'::regprocedure));
 FOR target IN SELECT * FROM (VALUES
   ('public.get_trainer_coverage(uuid)',
    'WHERE public.phase0_payment_eligible(s)',
    'WHERE public.trainer_coverage_payment_eligible(s)'),
   ('public.get_trainer_reallocation_context(bigint,date)',
    'OR NOT public.phase0_payment_eligible(s)',
    'OR NOT public.trainer_coverage_payment_eligible(s)'),
   ('public.get_trainer_reallocation_progress(uuid)',
    'AND public.phase0_payment_eligible(s)',
    'AND public.trainer_coverage_payment_eligible(s)')
 ) AS patches(name,needle,replacement) LOOP
   signature:=target.name::regprocedure;
   definition:=pg_get_functiondef(signature);
   IF (length(definition)-length(replace(definition,target.needle,'')))/length(target.needle)<>1 THEN
     RAISE EXCEPTION 'Unexpected coverage projection in %; refusing a partial per-class payment filter',signature;
   END IF;
   EXECUTE replace(definition,target.needle,target.replacement);
 END LOOP;
END $patch$;
