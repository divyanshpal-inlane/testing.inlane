-- An unassigned lesson stays attached to the learner and visible in calendars,
-- but releases its instructor's time for a different learner booking.
CREATE OR REPLACE FUNCTION public.schedule_blocks_instructor(p_status text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT coalesce(p_status, '') NOT IN ('cancelled', 'rejected', 'missed', 'unassigned')
$$;

-- Preserve installed legacy statuses and known application statuses while
-- allowing the new state. This mirrors the initial integrity migration's
-- defensive handling of the legacy text status column.
ALTER TABLE public."Schedule"
  DROP CONSTRAINT IF EXISTS schedule_status_phase0_check;

DO $$
DECLARE
  values_sql text;
BEGIN
  SELECT string_agg(quote_literal(status), ',' ORDER BY status)
    INTO values_sql
  FROM (
    SELECT DISTINCT status
    FROM public."Schedule"
    WHERE status IS NOT NULL
    UNION
    SELECT unnest(ARRAY[
      'booked', 'ongoing', 'completed', 'cancelled', 'rejected', 'missed',
      'hold', 'paused', 'pending_payment', 'topup', 'reschedule_requested',
      'confirmed', 'active', 'tentative', 'unassigned'
    ])
  ) AS known_statuses;

  EXECUTE 'ALTER TABLE public."Schedule" ADD CONSTRAINT schedule_status_phase0_check '
    || 'CHECK (status IS NULL OR status IN (' || values_sql || ')) NOT VALID';
END $$;

ALTER TABLE public."Schedule"
  VALIDATE CONSTRAINT schedule_status_phase0_check;

COMMENT ON FUNCTION public.schedule_blocks_instructor(text) IS
  'Whether a Schedule row reserves instructor time. Unassigned lessons remain visible to the learner but do not reserve the former instructor slot.';
