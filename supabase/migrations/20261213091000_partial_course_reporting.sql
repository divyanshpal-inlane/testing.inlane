BEGIN;
-- Posted receipts are represented by their ordinary enrollment/payment once.
-- Preserve legacy unconverted receipt visibility and staff permission checks.
CREATE OR REPLACE FUNCTION public.payment_tracker_dp_rows(p_search text DEFAULT '')
RETURNS SETOF jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE legacy_links jsonb := '[]'::jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.current_staff_has_permission('payment_tracker'), false) THEN
    RAISE EXCEPTION 'Payment Tracker permission required' USING ERRCODE = '42501';
  END IF;
  -- Some development databases already have credits from the withdrawn
  -- handoff experiment. Read those without requiring that table in production
  -- and without changing or re-applying any financial credit.
  IF to_regclass('public.dp_enrollment_links') IS NOT NULL THEN
    EXECUTE 'SELECT COALESCE(jsonb_agg(jsonb_build_object(
      ''dp_payment_id'',dp_payment_id,''enrollment_id'',enrollment_id,
      ''learner_id'',learner_id,''course_total'',course_total,
      ''dp_credit'',dp_credit,''balance_amount'',balance_amount)),''[]''::jsonb)
      FROM public.dp_enrollment_links' INTO legacy_links;
  END IF;
  RETURN QUERY
  SELECT jsonb_build_object(
    'id', p.id, 'amount', p.amount, 'status', p.status, 'mode', p.mode,
    'payment_id', p.payment_id, 'order_id', p.order_id,
    'paid_at', COALESCE(p.paid_at,p.created_at), 'created_at',p.created_at,
    'name',s.contact_name, 'email',s.contact_email,
    'phone',CASE WHEN public.current_staff_has_permission('view_unmasked_customer_phone_numbers')
      THEN s.phone_normalized ELSE NULL END,
    'masked_phone',CASE WHEN s.phone_normalized IS NOT NULL THEN '******'||right(s.phone_normalized,4) END,
    'location',s.location_label, 'course_name',COALESCE(c.name,s.course_name,'Course not confirmed'),
    'enrollment_id',dl.enrollment_id, 'learner_id',dl.learner_id,
    'course_total',COALESCE(dl.course_total,s.course_price), 'dp_credit',dl.dp_credit,
    'balance_amount',CASE WHEN COALESCE(dl.course_total,s.course_price) IS NOT NULL
      THEN GREATEST(0,COALESCE(dl.course_total,s.course_price)-p.amount) END,
    'course',jsonb_build_object('id',COALESCE(e.course_id,s.course_id),
      'name',COALESCE(c.name,s.course_name,'Unknown'),
      'duration',COALESCE(c.duration,s.course_lessons),
      'total_lessons',COALESCE(c.total_lessons,s.course_lessons)),
    'matches_search',COALESCE(p_search,'')='' OR
      strpos(lower(COALESCE(s.contact_name,'')),lower(p_search))>0 OR
      strpos(COALESCE(s.phone_normalized,''),p_search)>0 OR
      strpos(COALESCE(p.payment_id,''),p_search)>0 OR strpos(COALESCE(p.order_id,''),p_search)>0 OR
      strpos(lower(COALESCE(c.name,s.course_name,'')),lower(p_search))>0
  )
  FROM public.funnel_dp_payments p
  JOIN public.funnel_instructor_shortages s ON s.id=p.shortage_id
  LEFT JOIN jsonb_to_recordset(legacy_links) AS dl(
    dp_payment_id text,enrollment_id text,learner_id text,
    course_total numeric,dp_credit numeric,balance_amount numeric)
    ON dl.dp_payment_id=p.id::text
  LEFT JOIN public.enrollment e ON e.id::text=dl.enrollment_id
  LEFT JOIN public."Courses" c ON c.id=e.course_id
  WHERE p.status IN ('captured','refunded') AND p.payment_id IS NOT NULL
    AND p.enrollment_id IS NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.payment_tracker_dp_rows(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.payment_tracker_dp_rows(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_payment_tracker_page(
  p_tab text DEFAULT 'half_paid',
  p_page integer DEFAULT 1,
  p_search text DEFAULT '',
  p_course text DEFAULT 'all',
  p_urgency text DEFAULT 'all'
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH dp_receipts AS MATERIALIZED (
    SELECT value AS dp FROM public.payment_tracker_dp_rows(p_search) value
  ), completed_counts AS (
    SELECT s.learner_id, count(*) AS completed_count
    FROM public."Schedule" s
    WHERE s.status = 'completed'
    GROUP BY s.learner_id
  ), enrollment_base AS (
    SELECT
      e.id, e.amount, e.installment1_amount, e.installment2_amount,
      e.payment_status, e.unlocked_lessons, e.created_at, e.learner_id,
      e.status, e.progress, e.payment_plan,
      l.name AS learner_name, l.phone AS learner_phone,
      c.name AS search_course_name,
      COALESCE(NULLIF(c.name, ''), CASE e.progress->>'type'
        WHEN 'demo' THEN 'Demo'
        WHEN 'custom' THEN 'Custom (' || COALESCE(
          NULLIF(NULLIF(e.progress->>'total_hours', ''), '0'), '?'
        ) || 'hr)'
        ELSE 'Unknown'
      END) AS course_name,
      COALESCE(
        NULLIF(c.total_lessons, 0), NULLIF(c.duration, 0),
        NULLIF((e.progress->>'total_hours')::numeric, 0), 10
      ) AS total_lessons,
      COALESCE(cc.completed_count, 0) AS completed_count,
      COALESCE(CASE WHEN p.status = 'completed' THEN p.updated_at END,
        p.created_at, e.created_at) AS payment_date,
      CASE WHEN e.payment_status = 'full_paid'
        THEN COALESCE(NULLIF(e.amount, 0), NULLIF(p.amount, 0), 0)
        ELSE COALESCE(NULLIF(e.installment1_amount, 0), NULLIF(p.amount, 0), 0)
      END AS amount_paid,
      COALESCE(NULLIF(e.installment2_amount, 0), GREATEST(0,
        COALESCE(e.amount, 0)
        - COALESCE(NULLIF(e.installment1_amount, 0), NULLIF(p.amount, 0), 0)
      )) AS balance_due,
      CASE WHEN l.id IS NOT NULL THEN jsonb_build_object(
        'id', l.id, 'name', l.name, 'phone', l.phone
      ) END AS learner,
      CASE WHEN c.id IS NOT NULL THEN jsonb_build_object(
        'id', c.id, 'name', c.name, 'duration', c.duration,
        'total_lessons', c.total_lessons
      ) END AS course,
      CASE WHEN p.id IS NOT NULL THEN jsonb_build_object(
        'id', p.id, 'amount', p.amount, 'status', p.status,
        'created_at', p.created_at, 'updated_at', p.updated_at,
        'installment_type', p.installment_type, 'payment_type', p.payment_type
      ) END AS payment
    FROM public.enrollment e
    LEFT JOIN public."Learner" l ON l.id = e.learner_id
    LEFT JOIN public."Courses" c ON c.id = e.course_id
    LEFT JOIN public.payment p ON p.id = e.payment_id
    LEFT JOIN completed_counts cc ON cc.learner_id = e.learner_id
    -- Payment reporting is independent of scheduling approval. Keep legacy
    -- active rows, and admit pending enrollments only with a settled payment.
    WHERE e.status = 'active'
      OR (
        e.status = 'pending'
        AND e.payment_status IN ('half_paid', 'full_paid', 'completed')
        AND p.status = 'completed'
      )
  ), enrollment_metrics AS (
    SELECT b.*, GREATEST(0, CASE
      WHEN b.payment_plan='staged' THEN coalesce(cardinality(b.unlocked_lessons),0)
      WHEN COALESCE(cardinality(b.unlocked_lessons), 0) > 0
        THEN cardinality(b.unlocked_lessons)
      WHEN b.payment_status IN ('full_paid', 'completed') THEN b.total_lessons
      WHEN b.payment_status = 'half_paid' THEN CASE
        WHEN b.total_lessons <= 2 THEN 1 ELSE b.total_lessons - 2 END
      ELSE b.total_lessons
    END - b.completed_count) AS remaining,
    CASE
      WHEN b.payment_status = 'half_paid' THEN 'half_paid'
      WHEN b.payment_status IN ('full_paid', 'completed') THEN 'full_paid'
      ELSE 'pending'
    END AS tab
    FROM enrollment_base b
  ), report_rows AS (
    SELECT m.id::text AS id, m.created_at, m.payment_date,
      m.learner_name,m.learner_phone,m.search_course_name,m.course_name,
      m.remaining,m.tab,m.balance_due,
      m.amount_paid + CASE WHEN d.dp->>'status'='captured' THEN COALESCE((d.dp->>'dp_credit')::numeric,0) ELSE 0 END AS amount_paid,
      m.amount, false AS is_dp,
      COALESCE((d.dp->>'matches_search')::boolean,false) AS dp_matches_search,
      jsonb_build_object(
        'id',m.id,'amount',m.amount,'installment1_amount',m.installment1_amount,
        'installment2_amount',m.installment2_amount,'payment_status',m.payment_status,
        'unlocked_lessons',m.unlocked_lessons,'created_at',m.created_at,'learner_id',m.learner_id,
        'status',m.status,'progress',m.progress,'completed_count',m.completed_count,
        'Learner',m.learner,'Courses',m.course,'payment',m.payment,
        
        'reported_paid',m.amount_paid + CASE WHEN d.dp->>'status'='captured' THEN COALESCE((d.dp->>'dp_credit')::numeric,0) ELSE 0 END,
        'reported_balance',m.balance_due
      ) || CASE WHEN m.payment_plan='staged'
        THEN jsonb_build_object('reported_unlocked',coalesce(cardinality(m.unlocked_lessons),0))
        ELSE '{}'::jsonb END AS item
    FROM enrollment_metrics m
    LEFT JOIN dp_receipts d ON d.dp->>'enrollment_id'=m.id::text
    -- An unpaid linked course is represented by its DP receipt, not twice.
    WHERE d.dp IS NULL OR m.tab <> 'pending' OR d.dp->>'status'='refunded'
    UNION ALL
    SELECT 'receipt:'||(d.dp->>'id'),(d.dp->>'created_at')::timestamptz,(d.dp->>'paid_at')::timestamptz,
      d.dp->>'name',d.dp->>'phone',d.dp->>'course_name',d.dp->>'course_name',
      NULL::numeric,'half_paid',(d.dp->>'balance_amount')::numeric,(d.dp->>'amount')::numeric,
      (d.dp->>'course_total')::numeric,true,(d.dp->>'matches_search')::boolean,
      jsonb_build_object(
        'id','receipt:'||(d.dp->>'id'),
        'amount',(d.dp->>'course_total')::numeric,
        'installment1_amount',(d.dp->>'amount')::numeric,
        'installment2_amount',(d.dp->>'balance_amount')::numeric,
        'created_at',d.dp->>'created_at','learner_id',d.dp->>'learner_id',
        'payment_status','half_paid','status','receipt','unlocked_lessons','[]'::jsonb,'completed_count',0,
        'Learner',jsonb_build_object('id',d.dp->>'learner_id','name',d.dp->>'name',
          'phone',d.dp->>'phone','masked_phone',d.dp->>'masked_phone'),
        'Courses',d.dp->'course',
        'payment',jsonb_build_object('id',d.dp->>'payment_id','status','completed',
          'amount',(d.dp->>'amount')::numeric,'created_at',d.dp->>'paid_at','updated_at',d.dp->>'paid_at'),
        'reported_paid',(d.dp->>'amount')::numeric,
        'reported_balance',(d.dp->>'balance_amount')::numeric,
        'reported_total_lessons',(d.dp->'course'->>'total_lessons')::numeric,
        'reported_unlocked',0,'urgency_applicable',false
      )
    FROM dp_receipts d
    -- Refunded/failed receipts are not outstanding partial payments.
    WHERE d.dp->>'status'='captured' AND NOT EXISTS (SELECT 1 FROM enrollment_metrics m
      WHERE m.id::text=d.dp->>'enrollment_id' AND m.tab <> 'pending')
  ), searched_enrollments AS (
    SELECT m.*
    FROM report_rows m
    WHERE (
      COALESCE(p_search, '') = ''
      OR m.dp_matches_search
      OR strpos(lower(m.learner_name), lower(p_search)) > 0
      OR strpos(m.learner_phone, p_search) > 0
      OR strpos(lower(m.search_course_name), lower(p_search)) > 0
    ) AND (p_course = 'all' OR m.course_name = p_course)
  ), filtered_enrollments AS (
    SELECT s.*
    FROM searched_enrollments s
    -- Urgency affects only half-paid rows, as in the existing tracker.
    WHERE s.tab <> 'half_paid' OR CASE p_urgency
      WHEN 'urgent' THEN NOT s.is_dp AND s.remaining <= 1
      WHEN 'soon' THEN NOT s.is_dp AND s.remaining = 2
      WHEN 'ok' THEN NOT s.is_dp AND s.remaining >= 3
      ELSE true
    END
  ), enrollment_page AS (
    SELECT f.*
    FROM filtered_enrollments f
    WHERE f.tab = p_tab
    ORDER BY
      CASE WHEN p_tab = 'half_paid' THEN f.remaining END ASC,
      CASE WHEN p_tab = 'half_paid' THEN f.payment_date END ASC,
      f.created_at DESC,
      f.id
    LIMIT 10 OFFSET (GREATEST(COALESCE(p_page, 1), 1)::bigint - 1) * 10
  ), topup_schedules AS (
    -- Page learners after grouping so their slot counts/dates stay complete.
    SELECT s.learner_id, count(*) AS total_slots,
      array_agg(s.date ORDER BY s.date, s.id) AS dates,
      min(s.date) AS first_date
    FROM public."Schedule" s
    WHERE s.status IN ('pending_payment', 'topup')
      AND s.learner_id IS NOT NULL
    GROUP BY s.learner_id
  ), topup_rows AS (
    SELECT t.*, COALESCE(NULLIF(l.name, ''), 'Unknown') AS learner_name,
      COALESCE(l.phone, '') AS learner_phone,
      COALESCE(p.status = 'completed', false) AS is_paid,
      CASE WHEN p.status = 'completed'
        THEN COALESCE(p.updated_at, p.created_at) END AS payment_date
    FROM topup_schedules t
    LEFT JOIN public."Learner" l ON l.id = t.learner_id
    LEFT JOIN LATERAL (
      -- Preserve the current latest demo-payment check for topup learners.
      SELECT p.status, p.updated_at, p.created_at
      FROM public.payment p
      WHERE p.learner_id = t.learner_id AND p.payment_type = 'demo'
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT 1
    ) p ON true
  ), filtered_topups AS (
    SELECT t.*
    FROM topup_rows t
    WHERE COALESCE(p_search, '') = ''
      OR strpos(lower(t.learner_name), lower(p_search)) > 0
      OR strpos(t.learner_phone, p_search) > 0
    -- Course/urgency filters have never applied to the topup tab.
  ), topup_page AS (
    SELECT t.*
    FROM filtered_topups t
    WHERE p_tab = 'topup'
    ORDER BY t.is_paid, t.first_date, t.learner_id
    LIMIT 10 OFFSET (GREATEST(COALESCE(p_page, 1), 1)::bigint - 1) * 10
  )
  SELECT jsonb_build_object(
    'tab', p_tab,
    'enrollments', COALESCE((SELECT jsonb_agg(e.item ORDER BY
      CASE WHEN p_tab = 'half_paid' THEN e.remaining END ASC,
      CASE WHEN p_tab = 'half_paid' THEN e.payment_date END ASC,
      e.created_at DESC, e.id
    ) FROM enrollment_page e), '[]'::jsonb),
    'topups', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'learner_id', t.learner_id, 'learner_name', t.learner_name,
      'learner_phone', t.learner_phone, 'totalSlots', t.total_slots,
      'dates', t.dates, 'isPaid', t.is_paid, 'paymentDate', t.payment_date
    ) ORDER BY t.is_paid, t.first_date, t.learner_id)
      FROM topup_page t), '[]'::jsonb),
    'courseNames', COALESCE((SELECT jsonb_agg(n.course_name ORDER BY n.course_name)
      FROM (SELECT DISTINCT course_name FROM report_rows) n), '[]'::jsonb),
    'counts', (SELECT jsonb_build_object(
      'half_paid', count(*) FILTER (WHERE e.tab = 'half_paid'),
      'full_paid', count(*) FILTER (WHERE e.tab = 'full_paid'),
      'pending', count(*) FILTER (WHERE e.tab = 'pending'),
      'topup', (SELECT count(*) FROM filtered_topups)
    ) FROM filtered_enrollments e),
    'totalOutstanding', (SELECT COALESCE(sum(e.balance_due), 0)
      FROM filtered_enrollments e WHERE e.tab = 'half_paid'),
    'totalRevenue', (SELECT COALESCE(sum(e.amount_paid), 0)
      FROM filtered_enrollments e WHERE e.tab = 'full_paid'),
    'pendingAmount', (SELECT COALESCE(sum(e.amount), 0)
      FROM filtered_enrollments e WHERE e.tab = 'pending'),
    -- Urgent Follow-up is independent of the selected urgency filter.
    'urgentCount', (SELECT count(*) FROM searched_enrollments e
      WHERE e.tab = 'half_paid' AND NOT e.is_dp AND e.remaining <= 1),
    'topupPaidCount', (SELECT count(*) FROM filtered_topups WHERE is_paid),
    'topupUnpaidCount', (SELECT count(*) FROM filtered_topups WHERE NOT is_paid)
  );
$$;

REVOKE ALL ON FUNCTION public.get_payment_tracker_page(text, integer, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_payment_tracker_page(text, integer, text, text, text)
  TO authenticated;

NOTIFY pgrst, 'reload schema';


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
  WHERE p.status IN ('captured','refunded') AND p.payment_id IS NOT NULL
    AND p.enrollment_id IS NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.learner_issue_customer_receipts() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.learner_issue_customer_receipts() TO authenticated;


NOTIFY pgrst,'reload schema';
COMMIT;
