-- Live metrics for the "New Schedules" queue on the Schedule Management page:
--   1. New student requests that came in today
--   2. New requests still pending (same de-dup rule as the queue itself —
--      a learner with ANY active schedule is no longer "new", even if a
--      stale reschedule_requests row says pending)
--   3. New requests resolved today
--
-- NB: reschedule_requests.updated_at had no trigger, so it only ever equaled
-- created_at (completing a request never bumped it). "Resolved today" would
-- have been silently wrong without fixing that first — attach the same
-- handle_updated_at() trigger already used on enrollment/payment/etc.

CREATE TRIGGER handle_reschedule_requests_updated_at
  BEFORE UPDATE ON public.reschedule_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_updated_at();

CREATE OR REPLACE FUNCTION public.scheduling_request_stats(
  p_tz text DEFAULT 'Asia/Kolkata'
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH today AS (
    SELECT (now() AT TIME ZONE p_tz)::date AS d
  ), unresolved_new AS (
    -- Mirrors filterUnfulfilledSchedulingRequests(): a "new" request is only
    -- still pending if the learner has no active (non-paused/cancelled)
    -- schedule yet.
    SELECT r.id
    FROM public.reschedule_requests r
    WHERE r.type = 'new'
      AND r.status = 'pending'
      AND NOT EXISTS (
        SELECT 1 FROM public."Schedule" s
        WHERE s.learner_id = r.learner_id
          AND lower(s.status) NOT IN ('paused', 'cancelled', 'canceled')
      )
  )
  SELECT jsonb_build_object(
    'new_today', (
      SELECT count(*) FROM public.reschedule_requests r, today
      WHERE r.type = 'new'
        AND (r.created_at AT TIME ZONE p_tz)::date = today.d
    ),
    'new_pending', (SELECT count(*) FROM unresolved_new),
    'new_resolved_today', (
      SELECT count(*) FROM public.reschedule_requests r, today
      WHERE r.type = 'new'
        AND r.status = 'completed'
        AND (r.updated_at AT TIME ZONE p_tz)::date = today.d
    )
  );
$$;

REVOKE ALL ON FUNCTION public.scheduling_request_stats(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.scheduling_request_stats(text) TO authenticated;

NOTIFY pgrst, 'reload schema';
