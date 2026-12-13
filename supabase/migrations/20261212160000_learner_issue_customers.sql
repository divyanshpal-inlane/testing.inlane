BEGIN;

-- Narrow, permission-checked access to receipts. Ordinary learner/enrollment/
-- payment reads in the customer query below retain the caller's existing RLS.
CREATE OR REPLACE FUNCTION public.learner_issue_customer_receipts()
RETURNS SETOF jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_links jsonb := '[]'::jsonb; v_phone_visible boolean;
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(public.current_staff_has_permission('learner_issue_fixer'), false) THEN
    RAISE EXCEPTION 'Learner Issue Fixer permission required' USING ERRCODE='42501';
  END IF;
  v_phone_visible := coalesce(public.current_staff_has_permission('view_unmasked_customer_phone_numbers'), false);
  IF to_regclass('public.dp_enrollment_links') IS NOT NULL THEN
    EXECUTE 'SELECT coalesce(jsonb_agg(jsonb_build_object(
      ''dp_payment_id'',dp_payment_id,''enrollment_id'',enrollment_id,
      ''learner_id'',learner_id,''course_total'',course_total)),''[]''::jsonb)
      FROM public.dp_enrollment_links' INTO v_links;
  END IF;
  RETURN QUERY SELECT jsonb_build_object(
    'id',p.id,'shortage_id',s.id,'amount',p.amount,'status',p.status,
    'payment_id',p.payment_id,'order_id',p.order_id,
    'paid_at',coalesce(p.paid_at,p.created_at),'mode',p.mode,
    'name',s.contact_name,'email',s.contact_email,
    'phone',CASE WHEN v_phone_visible THEN s.phone_normalized END,
    'masked_phone',CASE WHEN s.phone_normalized IS NOT NULL THEN '******'||right(s.phone_normalized,4) END,
    -- Stable identity for grouping/search; never return an unmasked number as an ID.
    'phone_key',CASE WHEN length(n.digits)=10 THEN md5(n.digits) END,
    'location',s.location_label,'course_name',s.course_name,
    'course_total',coalesce(dl.course_total,s.course_price),
    'linked_learner_id',dl.learner_id,'linked_enrollment_id',dl.enrollment_id,
    'preferences',to_jsonb(s)->'preferences',
    'availability_requirements',to_jsonb(s)->'availability_requirements'
  ) FROM public.funnel_dp_payments p
  JOIN public.funnel_instructor_shortages s ON s.id=p.shortage_id
  CROSS JOIN LATERAL (SELECT right(regexp_replace(coalesce(s.phone_normalized,''),'[^0-9]','','g'),10) AS digits) n
  LEFT JOIN jsonb_to_recordset(v_links) AS dl(dp_payment_id text,enrollment_id text,learner_id text,course_total numeric)
    ON dl.dp_payment_id=p.id::text
  WHERE p.status IN ('captured','refunded') AND p.payment_id IS NOT NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.learner_issue_customer_receipts() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.learner_issue_customer_receipts() TO authenticated;

CREATE OR REPLACE FUNCTION public.get_learner_issue_customers(
  p_search text DEFAULT '', p_page integer DEFAULT 1,
  p_issue_filter text DEFAULT 'all', p_customer_id text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_search text := lower(btrim(coalesce(p_search,'')));
  v_phone text;
  v_page bigint := greatest(1,coalesce(p_page,1));
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(public.current_staff_has_permission('learner_issue_fixer'),false) THEN
    RAISE EXCEPTION 'Learner Issue Fixer permission required' USING ERRCODE='42501';
  END IF;
  IF v_search ~ '^[+0-9 ().-]+$' THEN
    v_phone := regexp_replace(v_search,'[^0-9]','','g');
    IF length(v_phone)=12 AND left(v_phone,2)='91' THEN v_phone:=right(v_phone,10); END IF;
  END IF;

  WITH learners AS MATERIALIZED (
    SELECT l.*, CASE WHEN length(n.digits)=10 THEN md5(n.digits) END AS phone_key
    FROM public."Learner" l
    CROSS JOIN LATERAL (SELECT right(regexp_replace(coalesce(l.phone,''),'[^0-9]','','g'),10) AS digits) n
  ), receipts AS MATERIALIZED (
    SELECT r, coalesce(explicit_learner.id::text, phone_match.id,
      'receipt:'||coalesce(r->>'phone_key',r->>'shortage_id')) AS customer_id
    FROM public.learner_issue_customer_receipts() r
    LEFT JOIN learners explicit_learner ON explicit_learner.id::text=r->>'linked_learner_id'
    LEFT JOIN LATERAL (
      -- A phone match is display-only, and only when exactly one visible learner
      -- matches. Never guess between duplicate accounts or apply a money credit.
      SELECT min(l.id::text) AS id FROM learners l
      WHERE l.phone_key=r->>'phone_key' HAVING count(*)=1
    ) phone_match ON true
  ), resolved AS MATERIALIZED (
    SELECT customer_id, r || jsonb_build_object(
      'amount_paid',CASE WHEN r->>'status'='captured' THEN (r->>'amount')::numeric ELSE 0 END + coalesce(paid.amount,0),
      'balance',CASE WHEN r->>'course_total' IS NOT NULL THEN greatest(0,
        (r->>'course_total')::numeric - CASE WHEN r->>'status'='captured' THEN (r->>'amount')::numeric ELSE 0 END - coalesce(paid.amount,0)) END
    ) AS r
    FROM receipts
    LEFT JOIN LATERAL (
      SELECT CASE WHEN e.payment_status IN ('full_paid','completed') THEN e.amount
        WHEN e.payment_status='half_paid' THEN e.installment1_amount ELSE 0 END AS amount
      FROM public.enrollment e JOIN public.payment p ON p.id=e.payment_id AND p.status='completed'
      WHERE e.id::text=r->>'linked_enrollment_id' AND e.learner_id::text=customer_id
    ) paid ON true
  ), receipt_groups AS MATERIALIZED (
    SELECT customer_id,jsonb_agg(r ORDER BY r->>'paid_at' DESC,r->>'id' DESC) AS items,
      bool_or(v_search='' OR strpos(lower(coalesce(r->>'name','')),v_search)>0
        OR strpos(lower(coalesce(r->>'location','')),v_search)>0
        OR strpos(lower(coalesce(r->>'course_name','')),v_search)>0
        OR strpos(lower(coalesce(r->>'payment_id','')),v_search)>0
        OR strpos(lower(coalesce(r->>'order_id','')),v_search)>0
        OR (length(v_phone)=10 AND r->>'phone_key'=md5(v_phone))
        OR (v_phone IS NOT NULL AND strpos(coalesce(r->>'phone',''),v_phone)>0)) AS matches
    FROM resolved GROUP BY customer_id
  ), filter_ids AS MATERIALIZED (
    SELECT l.id FROM public.get_learners_with_issues('',p_issue_filter) l WHERE p_issue_filter<>'all'
  ), customers AS (
    SELECT l.id::text AS id,l.created_at,
      (to_jsonb(l)-'phone_key') || jsonb_build_object('receipt_only',false,'receipts',coalesce(g.items,'[]'::jsonb)) AS customer
    FROM learners l LEFT JOIN receipt_groups g ON g.customer_id=l.id::text
    WHERE (p_customer_id IS NULL OR l.id::text=p_customer_id)
      AND (p_issue_filter='all' OR l.id IN (SELECT id FROM filter_ids))
      AND (v_search='' OR coalesce(g.matches,false) OR strpos(lower(coalesce(l.name,'')),v_search)>0
        OR strpos(coalesce(l.phone,''),coalesce(v_phone,v_search))>0 OR strpos(lower(coalesce(l.area,'')),v_search)>0)
    UNION ALL
    SELECT g.customer_id,(g.items->0->>'paid_at')::timestamptz,
      jsonb_build_object('id',g.customer_id,'name',g.items->0->>'name',
        'email',g.items->0->>'email','phone',coalesce(g.items->0->>'phone',g.items->0->>'masked_phone'),
        'area',g.items->0->>'location','created_at',g.items->0->>'paid_at',
        'receipt_only',true,'receipts',g.items)
    FROM receipt_groups g
    WHERE g.customer_id LIKE 'receipt:%'
      AND (p_customer_id IS NULL OR g.customer_id=p_customer_id)
      -- No fabricated missing-enrollment/signature issues for a receipt-only customer.
      AND p_issue_filter IN ('all','no-issues') AND g.matches
  ), paged AS (
    SELECT * FROM customers ORDER BY created_at DESC NULLS LAST,id DESC LIMIT 15 OFFSET ((v_page-1)*15)
  ), detailed AS (
    SELECT c.id,c.created_at,c.customer || jsonb_build_object(
      'enrollment',coalesce((SELECT jsonb_agg(to_jsonb(e)||jsonb_build_object('Courses',to_jsonb(course)) ORDER BY e.created_at DESC,e.id DESC)
        FROM public.enrollment e LEFT JOIN public."Courses" course ON course.id=e.course_id WHERE e.learner_id::text=c.id),'[]'::jsonb),
      'payment',coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.created_at DESC,p.id DESC)
        FROM public.payment p WHERE p.learner_id::text=c.id),'[]'::jsonb)
    ) AS customer FROM paged c
  )
  SELECT jsonb_build_object('totalCount',(SELECT count(*) FROM customers),
    'learners',coalesce((SELECT jsonb_agg(customer ORDER BY created_at DESC NULLS LAST,id DESC) FROM detailed),'[]'::jsonb)) INTO v_result;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.get_learner_issue_customers(text,integer,text,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.get_learner_issue_customers(text,integer,text,text) TO authenticated;

-- Retire the separate view's RPC if its migration was already applied.
DROP FUNCTION IF EXISTS public.get_learner_issue_dp_payments(text,integer);
NOTIFY pgrst, 'reload schema';
COMMIT;
