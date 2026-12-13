BEGIN;

-- A down-payment (DP) customer never picks a class, so the website creates no
-- booking and no tentative lesson for them. Their document check used to be
-- skipped: they appeared only in New Schedules, with no Approve step.
-- Ops now reviews them in the same "Website bookings" queue as a paid funnel
-- booking; with no booking to log against, the approval is recorded here.
-- NULL = still waiting for Ops to verify the learner's documents.
ALTER TABLE public.enrollment
  ADD COLUMN IF NOT EXISTS funnel_review_approved_at timestamptz;

COMMENT ON COLUMN public.enrollment.funnel_review_approved_at IS
  'Ops verified this funnel learner''s documents in Website bookings (down-payment customers have no booking row).';

NOTIFY pgrst,'reload schema';
COMMIT;
