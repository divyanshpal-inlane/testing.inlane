-- Local/manual installation. Search and incident-detection policy only.
-- Historical filename retained; no learner-risk projection or background jobs.
-- Defaults live ONLY in app_settings, never in runtime fallback expressions.
INSERT INTO public.app_settings(key,value,description)
VALUES ('trainer_coverage','{"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}',
 'Trainer coverage incident-detection and reschedule-search policy')
ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value||coalesce(app_settings.value,'{}'::jsonb)||
 jsonb_build_object('reschedule_search_window_days',coalesce(app_settings.value->'reschedule_search_window_days',app_settings.value->'reschedule_window_days',EXCLUDED.value->'reschedule_search_window_days'));

CREATE FUNCTION public.trainer_coverage_policy() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE policy jsonb; setting text;
BEGIN
 SELECT value INTO policy FROM public.app_settings WHERE key='trainer_coverage';
 FOREACH setting IN ARRAY ARRAY['reschedule_search_window_days','repeated_reschedule_trigger','trainer_caused_miss_trigger'] LOOP
  IF jsonb_typeof(policy->setting) IS DISTINCT FROM 'number' OR (policy->>setting)::numeric<=0 THEN
   RAISE EXCEPTION 'Trainer coverage app_settings missing or invalid: %',setting;
  END IF;
  IF (policy->>setting)::numeric<>trunc((policy->>setting)::numeric) THEN
   RAISE EXCEPTION 'Trainer coverage setting must be a positive integer: %',setting;
  END IF;
 END LOOP;
 RETURN policy;
END $$;

REVOKE ALL ON FUNCTION public.trainer_coverage_policy() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.trainer_coverage_policy() TO postgres,supabase_admin;

-- Extend existing RPCs in place; keep owner, ACLs, volatility and signatures.
DO $patch$
DECLARE signature text; definition text; needle text; replacement text;
BEGIN
 FOR signature,needle,replacement IN SELECT * FROM (VALUES
  ('public.get_trainer_reallocation_context(bigint,date)',
   $n$RETURN jsonb_build_object('context',payload,'fingerprint',md5(payload::text));$n$,
   $r$payload:=payload||jsonb_build_object('coverage_config',coalesce(payload->'coverage_config','{}')||public.trainer_coverage_policy());
 RETURN jsonb_build_object('context',payload,'fingerprint',md5(payload::text));$r$),
  ('public.trainer_coverage_signals(uuid)',
   $n$reschedule_count>=3 OR trainer_missed_count>=1$n$,
   $r$reschedule_count>=(public.trainer_coverage_policy()->>'repeated_reschedule_trigger')::numeric OR trainer_missed_count>=(public.trainer_coverage_policy()->>'trainer_caused_miss_trigger')::numeric$r$)
 ) edits(signature,old_text,new_text) LOOP
  SELECT pg_get_functiondef(p.oid) INTO definition FROM pg_proc p WHERE p.oid=to_regprocedure(signature)
   AND p.prosecdef AND pg_get_userbyid(p.proowner) IN ('postgres','supabase_admin');
  IF definition IS NULL OR (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 THEN
   RAISE EXCEPTION 'Unknown Phase 1 boundary in %; inspect before installation',signature;
  END IF;
  EXECUTE replace(definition,needle,replacement);
 END LOOP;
END $patch$;
NOTIFY pgrst,'reload schema';
