BEGIN;

-- Read-only receipt visibility for Learner Issue Fixer, including customers
-- without a Learner/enrollment. No operational workflow or financial mutation.
CREATE OR REPLACE FUNCTION public.get_learner_issue_dp_payments(
  p_search text DEFAULT '', p_page integer DEFAULT 1
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_search text := lower(btrim(coalesce(p_search, '')));
  v_phone text;
  v_page integer := greatest(1, coalesce(p_page, 1));
  v_unmasked boolean;
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(
    public.current_staff_has_permission('learner_issue_fixer'), false
  ) THEN
    RAISE EXCEPTION 'Learner Issue Fixer permission required' USING ERRCODE = '42501';
  END IF;
  v_unmasked := coalesce(public.current_staff_has_permission(
    'view_unmasked_customer_phone_numbers'), false);
  IF v_search ~ '^[+0-9 ().-]+$' THEN
    v_phone := regexp_replace(v_search, '[^0-9]', '', 'g');
    IF length(v_phone) = 12 AND left(v_phone, 2) = '91' THEN
      v_phone := right(v_phone, 10);
    END IF;
    IF length(v_phone) < 4 THEN v_phone := NULL; END IF;
  END IF;

  WITH matched AS MATERIALIZED (
    SELECT p.id, p.amount, p.status, p.mode, p.payment_id, p.order_id,
      coalesce(p.paid_at, p.created_at) AS paid_at,
      s.contact_name AS name, s.contact_email AS email,
      CASE WHEN v_unmasked THEN s.phone_normalized ELSE NULL END AS phone,
      CASE WHEN s.phone_normalized IS NOT NULL
        THEN '******' || right(s.phone_normalized, 4) END AS masked_phone,
      s.location_label AS location, s.course_name
    FROM public.funnel_dp_payments p
    JOIN public.funnel_instructor_shortages s ON s.id = p.shortage_id
    WHERE p.status IN ('captured', 'refunded') AND p.payment_id IS NOT NULL
      AND (v_search = ''
        OR strpos(lower(coalesce(s.contact_name, '')), v_search) > 0
        OR strpos(coalesce(s.phone_normalized, ''), coalesce(v_phone, v_search)) > 0
        OR strpos(lower(coalesce(s.location_label, '')), v_search) > 0
        OR strpos(lower(coalesce(s.course_name, '')), v_search) > 0
        OR strpos(lower(coalesce(p.payment_id, '')), v_search) > 0
        OR strpos(lower(coalesce(p.order_id, '')), v_search) > 0)
  ), page_rows AS (
    SELECT * FROM matched ORDER BY paid_at DESC NULLS LAST, id DESC
    LIMIT 15 OFFSET ((v_page::bigint - 1) * 15)
  )
  SELECT jsonb_build_object(
    'totalCount', (SELECT count(*) FROM matched),
    'receipts', coalesce((SELECT jsonb_agg(to_jsonb(r)
      ORDER BY r.paid_at DESC NULLS LAST, r.id DESC) FROM page_rows r), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_learner_issue_dp_payments(text, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_learner_issue_dp_payments(text, integer)
  TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
