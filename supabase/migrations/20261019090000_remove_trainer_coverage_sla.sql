-- Remove coverage SLA calculations/report metadata only. Preserve existing
-- case history, settings, assignment/acceptance workflows and function security.
DO $remove$
DECLARE definition text; body text; needle text;
expected_body text := $old$
 WITH policy AS (
  SELECT CASE WHEN jsonb_typeof(value->'reallocation_sla_hours')='number'
    THEN nullif(greatest((value->>'reallocation_sla_hours')::double precision,0),0) END AS hours FROM public.app_settings WHERE key='trainer_coverage'
 ), rows AS (
  SELECT c,(c->>'created_at')::timestamptz AS opened,
    (c->>'status'='no_replacement' OR (c->>'status' IN ('rejected','expired') AND c->>'escalation_reason' LIKE 'no_replacement:%')) AS unresolved
  FROM jsonb_array_elements(coalesce(p_cases,'[]')) c
 )
 SELECT coalesce(jsonb_agg(c||jsonb_build_object('no_replacement',coalesce(unresolved,false),
   'sla_due_at',CASE WHEN unresolved THEN opened+(SELECT hours FROM policy)*interval '1 hour' END,
   'sla_breached',coalesce(unresolved AND now()>=opened+(SELECT hours FROM policy)*interval '1 hour',false)) ORDER BY opened),'[]') FROM rows;
$old$;
new_body text := $new$
 SELECT coalesce(jsonb_agg(c||jsonb_build_object('no_replacement',coalesce(
   c->>'status'='no_replacement' OR (c->>'status' IN ('rejected','expired') AND c->>'escalation_reason' LIKE 'no_replacement:%'),false))
   ORDER BY (c->>'created_at')::timestamptz),'[]')
 FROM jsonb_array_elements(coalesce(p_cases,'[]')) c;
$new$;
BEGIN
 SELECT pg_get_functiondef(p.oid),p.prosrc INTO definition,body FROM pg_proc p
 WHERE p.oid=to_regprocedure('public.trainer_coverage_case_status(jsonb)')
   AND p.prosecdef AND pg_get_userbyid(p.proowner) IN ('postgres','supabase_admin');
 IF definition IS NULL OR btrim(body) IS DISTINCT FROM btrim(expected_body) THEN
   RAISE EXCEPTION 'Unknown coverage case projection; inspect before removing deadline calculations';
 END IF;
 EXECUTE replace(definition,body,new_body);

 SELECT pg_get_functiondef(p.oid) INTO definition FROM pg_proc p
 WHERE p.oid=to_regprocedure('public.get_trainer_coverage(uuid)')
   AND p.prosecdef AND pg_get_userbyid(p.proowner) IN ('postgres','supabase_admin');
 needle:=$n$,'coverage_config',(SELECT value FROM public.app_settings WHERE key='trainer_coverage')$n$;
 IF definition IS NULL OR (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN
   RAISE EXCEPTION 'Unknown coverage configuration boundary; inspect before removing deadline settings';
 END IF;
 EXECUTE replace(definition,needle,'');

 SELECT pg_get_functiondef(p.oid) INTO definition FROM pg_proc p
 WHERE p.oid=to_regprocedure('public.mark_trainer_no_replacement(bigint,text,uuid,date,text)')
   AND p.prosecdef AND pg_get_userbyid(p.proowner) IN ('postgres','supabase_admin');
 needle:='-- Retry/poll: no writes, event spam or SLA reset.';
 IF definition IS NULL OR (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN
   RAISE EXCEPTION 'Unknown escalation boundary; inspect before updating comment';
 END IF;
 EXECUTE replace(definition,needle,'-- Retry/poll: preserve existing case timestamps; no writes or event spam.');
END $remove$;
NOTIFY pgrst, 'reload schema';
