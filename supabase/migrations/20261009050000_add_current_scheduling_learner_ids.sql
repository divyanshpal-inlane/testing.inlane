-- Reconciliation migration found during the Phase 0 / Phase 1 migration-readiness
-- audit (2026-10-21). UNRELATED to trainer reallocation/coverage: this helper
-- predates Phase 0/1 by nearly a year (it underlies the RLS policies on
-- schedule_preferences/reschedule_requests from the 2024-12 migrations, which
-- originally compared "Learner".phone = auth.jwt()->>'phone' directly) but was
-- never captured by a migration. 20261009_100000_trainer_learner_decisions.sql
-- is the first migration in the checked-in history to actually depend on it
-- (its "trainer_decision_read" policy), which is what surfaced the gap.
--
-- Body copied verbatim from `pg_dump --schema-only` of the actual working local
-- database. This migration only ADDS the function; it deliberately does not
-- rewrite the older 2024-12 policies that pre-date it (those still use their
-- original exact-phone-match USING clause both on production and in this
-- repo's migration history) -- reconciling that separate, older drift is out of
-- scope for this Phase 0/1 audit and is called out in the audit report instead.
CREATE OR REPLACE FUNCTION public.current_scheduling_learner_ids()
RETURNS SETOF uuid
LANGUAGE sql STABLE
SET search_path TO ''
AS $$
  SELECT l.id
  FROM public."Learner" AS l
  WHERE length(right(regexp_replace(auth.jwt() ->> 'phone', '[^0-9]', '', 'g'), 10)) = 10
    AND right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)
      = right(regexp_replace(auth.jwt() ->> 'phone', '[^0-9]', '', 'g'), 10);
$$;
