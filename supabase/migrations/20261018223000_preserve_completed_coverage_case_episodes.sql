-- Keep completed case history when a class later needs another replacement.
-- Metadata only at installation; future operations retain one OPEN case/class.
DO $patch$
DECLARE signature text; needle text; replacement text; definition text;
BEGIN
 FOR signature,needle,replacement IN SELECT * FROM (VALUES
 ('public.mark_trainer_no_replacement(bigint,text,uuid,date,text)',
  $n$fault:='no_replacement:'||p_reason;
 IF c.id IS NULL THEN$n$,
  $r$fault:='no_replacement:'||p_reason;
 IF c.id IS NOT NULL AND (c.status='reallocated' OR (c.previous_instructor_id<>s.instructor_id AND c.status NOT IN ('rejected','expired'))) THEN
   UPDATE public.trainer_reallocation SET status='resolved',updated_at=now() WHERE id=c.id;
   c.id:=NULL;
 END IF;
 IF c.id IS NULL THEN$r$),
 ('public.ops_override_trainer_coverage(bigint,uuid,jsonb,text,text)',
  $n$c.id IS NULL OR c.previous_instructor_id<>s.instructor_id OR NOT(c.status=$n$,
  $r$c.id IS NULL OR c.learner_id IS DISTINCT FROM s.learner_id OR (c.previous_instructor_id<>s.instructor_id AND c.status NOT IN ('rejected','expired')) OR NOT(c.status=$r$),
 ('public.ops_override_trainer_coverage(bigint,uuid,jsonb,text,text)',
  $n$SET replacement_instructor_id=target.instructor_id,assigned_slot=assigned$n$,
  $r$SET previous_instructor_id=s.instructor_id,enrollment_id=public.phase0_schedule_enrollment(s),replacement_instructor_id=target.instructor_id,assigned_slot=assigned$r$)
 ) edits(signature,needle,replacement) LOOP
  SELECT pg_get_functiondef(p.oid) INTO definition FROM pg_proc p WHERE p.oid=to_regprocedure(signature) AND p.prosecdef AND pg_get_userbyid(p.proowner) IN ('postgres','supabase_admin');
  IF definition IS NULL OR (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN RAISE EXCEPTION 'Inspect coverage case boundary: %',signature; END IF;
  EXECUTE replace(definition,needle,replacement);
 END LOOP;
END $patch$;
NOTIFY pgrst, 'reload schema';
