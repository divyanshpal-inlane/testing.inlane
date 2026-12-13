-- Extend the EXISTING snapshot, not the booking/search horizon. Reallocation
-- must check a persisted future appointment even when it is beyond today+60.
-- Keep the normal rolling window AND all conflicts/approved leave on that exact
-- saved date. No business rows, status transitions, assignments or new APIs.
DO $patch$
DECLARE
  target regprocedure := 'public.phase0_original_reallocation_context(bigint,date)'::regprocedure;
  definition text;
  needles text[] := ARRAY[
    '''today'',p_today,''schedule'',',
    'b.date BETWEEN p_today AND p_today+60',
    'l.status=''approved'' AND l.to_date>=p_today AND l.from_date<=p_today+60'
  ];
  replacements text[] := ARRAY[
    '''today'',p_today,''evidence_dates'',jsonb_build_array(s.date),''schedule'',',
    '(b.date BETWEEN p_today AND p_today+60 OR b.date=s.date)',
    'l.status=''approved'' AND ((l.to_date>=p_today AND l.from_date<=p_today+60) OR (l.from_date<=s.date AND l.to_date>=s.date))'
  ];
  n integer;
BEGIN
  definition := pg_get_functiondef(target);
  IF strpos(definition, '''evidence_dates''') > 0 THEN
    RAISE NOTICE 'Saved-class conflict evidence is already installed';
    RETURN;
  END IF;
  FOR n IN 1..array_length(needles, 1) LOOP
    IF (length(definition)-length(replace(definition,needles[n],'')))/length(needles[n]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected context implementation at patch %; refusing partial evidence coverage', n;
    END IF;
    definition := replace(definition,needles[n],replacements[n]);
  END LOOP;
  -- pg_get_functiondef retains owner-independent signature, SECURITY DEFINER,
  -- search_path and existing wrapper behavior; CREATE OR REPLACE retains ACLs.
  EXECUTE definition;
END $patch$;
