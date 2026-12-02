-- Keep the database slot claim consistent with the admin's normalized status
-- checks. Schedule.status is legacy freeform text, so casing and surrounding
-- whitespace must not make an unassigned lesson reserve an instructor slot.
CREATE OR REPLACE FUNCTION public.schedule_blocks_instructor(p_status text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT lower(btrim(coalesce(p_status, ''))) NOT IN
    ('cancelled', 'rejected', 'missed', 'unassigned')
$$;

COMMENT ON FUNCTION public.schedule_blocks_instructor(text) IS
  'Whether a Schedule row reserves instructor time. Status comparison is case/space normalized; unassigned lessons remain visible but do not reserve their former instructor slot.';

-- The blocker function is part of both the exclusion constraint predicate and
-- the persisted slot-claim set. Rebuild them so existing status variants are
-- re-evaluated with the normalized function body.
ALTER TABLE public."Schedule"
  DROP CONSTRAINT IF EXISTS schedule_no_overlap_new_rows;

ALTER TABLE public."Schedule"
  ADD CONSTRAINT schedule_no_overlap_new_rows EXCLUDE USING gist (
    instructor_id WITH =,
    tsrange(date + start_time, date + end_time, '[)') WITH &&
  ) WHERE (
    id > 19065
    AND public.schedule_blocks_instructor(status)
    AND start_time < end_time
  );

DELETE FROM public.schedule_slot_claim;

INSERT INTO public.schedule_slot_claim(schedule_id, instructor_id, slot)
SELECT
  s.id,
  s.instructor_id,
  tsrange(s.date + s.start_time, s.date + s.end_time, '[)')
FROM public."Schedule" AS s
WHERE public.schedule_blocks_instructor(s.status)
  AND s.instructor_id IS NOT NULL
  AND s.date IS NOT NULL
  AND s.start_time < s.end_time
  AND NOT EXISTS (
    SELECT 1
    FROM public.phase0_schedule_integrity_issues AS issue
    WHERE issue.schedule_id = s.id OR issue.related_schedule_id = s.id
  );
