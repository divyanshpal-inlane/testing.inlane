-- Correct a customer's onboarding flow (Classes Only <-> RTO + Classes) from
-- Learner Issue Fixer, with a staff-only change history.
--
-- A learner's onboarding route is decided by the case_type of their latest
-- active/pending enrollment (src/lib/learner-service.ts):
--   classes_only      -> classes onboarding form
--   lessons_with_rto  -> LL (licence) flow first
-- When Sales picks the wrong one the customer lands on the wrong form. The fix is
-- to change that single column, so this adds ONE function that does it safely.
--
-- What the function does (all in one transaction):
--   * staff only (is_admin_or_team_member()), nobody else can call it;
--   * only classes_only <-> lessons_with_rto (rto_only is a different service
--     and is rejected);
--   * locks the enrollment row, refuses a stale request (the flow changed since
--     the admin opened the screen) and treats an already-applied request as a
--     no-op, so a double click can never write twice;
--   * going to RTO + Classes requires the licence requirements (2W / 4W, not both
--     "not_required"); going to Classes Only leaves the requirement columns
--     untouched so nothing is lost and the change is fully reversible;
--   * touches NOTHING else: not lessons, bookings, payments, learner or LL data;
--   * appends one row to enrollment_flow_changes (who, when, before, after, why).
--
-- Additive only: one new table + one new function. No existing table is altered.
-- Rollback: 20261123000000_enrollment_flow_correction_ROLLBACK.sql.

CREATE TABLE IF NOT EXISTS public.enrollment_flow_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES public.enrollment (id) ON DELETE CASCADE,
  learner_id uuid REFERENCES public."Learner" (id) ON DELETE CASCADE,
  from_case_type text NOT NULL,
  to_case_type text NOT NULL,
  -- Snapshot of case_type + the licence columns before / after the change.
  before_state jsonb NOT NULL,
  after_state jsonb NOT NULL,
  reason text,
  -- Name as typed by the client (display only); the phone comes from the JWT on
  -- the server and is the trustworthy identity.
  changed_by_name text,
  changed_by_phone text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_enrollment_flow_changes_enrollment
  ON public.enrollment_flow_changes (enrollment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_enrollment_flow_changes_learner
  ON public.enrollment_flow_changes (learner_id);

ALTER TABLE public.enrollment_flow_changes ENABLE ROW LEVEL SECURITY;

-- Staff can read the history. There is deliberately NO insert/update/delete
-- policy: rows are only ever written by change_enrollment_flow() (SECURITY
-- DEFINER), so the log is append-only through the API for every role.
DROP POLICY IF EXISTS enrollment_flow_changes_select ON public.enrollment_flow_changes;
CREATE POLICY enrollment_flow_changes_select ON public.enrollment_flow_changes
  FOR SELECT USING (public.is_admin_or_team_member());

REVOKE ALL ON public.enrollment_flow_changes FROM anon;
GRANT SELECT ON public.enrollment_flow_changes TO authenticated;

COMMENT ON TABLE public.enrollment_flow_changes IS
  'Append-only history of Classes Only <-> RTO + Classes corrections (Learner Issue Fixer). Written only by change_enrollment_flow().';

CREATE OR REPLACE FUNCTION public.change_enrollment_flow(
  p_enrollment_id uuid,
  p_expected_case_type text,
  p_new_case_type text,
  p_two_wheeler_requirement text DEFAULT NULL,
  p_four_wheeler_requirement text DEFAULT NULL,
  p_rto_address_change boolean DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_changed_by_name text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_flows constant text[] := ARRAY['classes_only', 'lessons_with_rto'];
  v_reqs constant text[] := ARRAY['ll', 'dl', 'll_and_dl', 'not_required'];
  v_row public.enrollment%ROWTYPE;
  v_before jsonb;
  v_after jsonb;
  v_phone text := NULLIF(auth.jwt() ->> 'phone', '');
  v_history_id uuid;
BEGIN
  IF NOT public.is_admin_or_team_member() THEN
    RAISE EXCEPTION 'Not authorised to change a learner''s onboarding flow'
      USING ERRCODE = '42501';
  END IF;

  IF p_new_case_type IS NULL OR NOT (p_new_case_type = ANY (v_flows)) THEN
    RAISE EXCEPTION 'The new flow must be Classes Only or RTO + Classes'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row
  FROM public.enrollment
  WHERE id = p_enrollment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Enrollment not found' USING ERRCODE = 'P0002';
  END IF;

  -- Already applied (double click / retry): succeed without writing again.
  IF v_row.case_type = p_new_case_type THEN
    RETURN jsonb_build_object(
      'changed', false,
      'already_applied', true,
      'case_type', v_row.case_type
    );
  END IF;

  IF v_row.case_type IS NULL OR NOT (v_row.case_type = ANY (v_flows)) THEN
    RAISE EXCEPTION 'Only Classes Only and RTO + Classes enrollments can be corrected (this one is %)',
      COALESCE(v_row.case_type, 'legacy / not set')
      USING ERRCODE = '22023';
  END IF;

  -- Stale screen: the flow was changed by someone else after it was loaded.
  IF p_expected_case_type IS DISTINCT FROM v_row.case_type THEN
    RAISE EXCEPTION 'This learner''s flow changed since you opened it (now %). Reload and try again.',
      v_row.case_type
      USING ERRCODE = 'P0001'; -- not 40001: that reads as a retryable serialization failure
  END IF;

  IF p_new_case_type = 'lessons_with_rto' THEN
    IF p_two_wheeler_requirement IS NULL
       OR NOT (p_two_wheeler_requirement = ANY (v_reqs)) THEN
      RAISE EXCEPTION 'Choose the 2-wheeler licence requirement' USING ERRCODE = '22023';
    END IF;
    IF p_four_wheeler_requirement IS NULL
       OR NOT (p_four_wheeler_requirement = ANY (v_reqs)) THEN
      RAISE EXCEPTION 'Choose the 4-wheeler licence requirement' USING ERRCODE = '22023';
    END IF;
    IF p_two_wheeler_requirement = 'not_required'
       AND p_four_wheeler_requirement = 'not_required' THEN
      RAISE EXCEPTION 'Select at least one 2-wheeler or 4-wheeler RTO service'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_before := jsonb_build_object(
    'case_type', v_row.case_type,
    'two_wheeler_requirement', v_row.two_wheeler_requirement,
    'four_wheeler_requirement', v_row.four_wheeler_requirement,
    'rto_address_change_required', v_row.rto_address_change_required
  );

  IF p_new_case_type = 'lessons_with_rto' THEN
    UPDATE public.enrollment
    SET case_type = 'lessons_with_rto',
        two_wheeler_requirement = p_two_wheeler_requirement,
        four_wheeler_requirement = p_four_wheeler_requirement,
        rto_address_change_required =
          COALESCE(p_rto_address_change, v_row.rto_address_change_required, false)
    WHERE id = p_enrollment_id;
  ELSE
    -- Back to Classes Only: only the flow changes; the licence requirement
    -- columns are kept as they are so nothing is lost and it is reversible.
    UPDATE public.enrollment
    SET case_type = 'classes_only'
    WHERE id = p_enrollment_id;
  END IF;

  SELECT jsonb_build_object(
    'case_type', e.case_type,
    'two_wheeler_requirement', e.two_wheeler_requirement,
    'four_wheeler_requirement', e.four_wheeler_requirement,
    'rto_address_change_required', e.rto_address_change_required
  )
  INTO v_after
  FROM public.enrollment e
  WHERE e.id = p_enrollment_id;

  INSERT INTO public.enrollment_flow_changes (
    enrollment_id, learner_id, from_case_type, to_case_type,
    before_state, after_state, reason, changed_by_name, changed_by_phone
  )
  VALUES (
    p_enrollment_id, v_row.learner_id, v_row.case_type, p_new_case_type,
    v_before, v_after, NULLIF(btrim(p_reason), ''),
    NULLIF(btrim(p_changed_by_name), ''), v_phone
  )
  RETURNING id INTO v_history_id;

  RETURN jsonb_build_object(
    'changed', true,
    'already_applied', false,
    'case_type', p_new_case_type,
    'history_id', v_history_id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.change_enrollment_flow(uuid, text, text, text, text, boolean, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.change_enrollment_flow(uuid, text, text, text, text, boolean, text, text) TO authenticated;
