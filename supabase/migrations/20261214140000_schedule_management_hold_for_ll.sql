-- Add a schedule-specific version of the paginated report. Leave other
-- consumers of get_active_learners_paginated untouched. Filter before
-- pagination so page sizes and totals stay correct.
DO $migration$
DECLARE
  definition text;
  anchor constant text := E'        OR pl.learner_id IS NOT NULL\n      )\n      AND (';
  replacement constant text := $predicate$        OR pl.learner_id IS NOT NULL
      )
      AND (
        l."LL_received" IS TRUE
        OR COALESCE(s.live_count, 0) > 0
        OR NOT EXISTS (
          SELECT 1 FROM public.enrollment rto
          WHERE rto.learner_id = l.id AND rto.acquired_via_funnel IS TRUE
            AND rto.status IN ('pending', 'active')
            AND rto.case_type = 'lessons_with_rto'
            AND rto.payment_status IN ('half_paid', 'full_paid')
            AND rto.funnel_licence_status = 'none'
            AND rto.four_wheeler_requirement IN ('ll', 'll_and_dl')
        )
        OR EXISTS (
          SELECT 1 FROM public.enrollment other_course
          WHERE other_course.learner_id = l.id AND other_course.status = 'active'
            AND other_course.case_type = 'classes_only'
            AND other_course.payment_status IN ('half_paid', 'full_paid')
        )
      )
      AND ($predicate$;
BEGIN
  SELECT pg_get_functiondef('public.get_active_learners_paginated(integer,integer,text,uuid,text)'::regprocedure) INTO definition;
  IF definition IS NULL OR (length(definition) - length(replace(definition, anchor, ''))) <> length(anchor) THEN
    RAISE EXCEPTION 'Schedule Management report changed; review the licence-first predicate before applying';
  END IF;
  definition := replace(definition, 'get_active_learners_paginated', 'get_schedule_learners_paginated');
  EXECUTE replace(definition, anchor, replacement);
END $migration$;

REVOKE ALL ON FUNCTION public.get_schedule_learners_paginated(integer,integer,text,uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_schedule_learners_paginated(integer,integer,text,uuid,text) TO authenticated, service_role;
