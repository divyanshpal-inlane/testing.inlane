BEGIN;

-- A down-payment customer often already has a course enrollment: Operations
-- (or the older DP handoff) created it before the receipt was converted. The
-- previous conversion refused that case, so the customer never got a payment
-- row or a scheduling request and stayed out of Schedule Management, Payment
-- Tracker and the other admin screens.
--
-- Adopt that existing enrollment when it has no completed payment for the
-- course. Never touch an enrollment that already holds money: that case stays
-- visible in the receipt report and needs manual reconciliation.
CREATE OR REPLACE FUNCTION public.materialize_partial_course_payment(p_receipt_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p public.funnel_dp_payments; s public.funnel_instructor_shortages;
  learner_ids uuid[]; learner uuid; enrollment uuid; v_phone text; lessons integer;
  existing public.enrollment; v_link_text text; v_link_enrollment uuid; v_link_credit numeric;
  lesson_ids text[];
BEGIN
  SELECT * INTO p FROM public.funnel_dp_payments WHERE id=p_receipt_id FOR UPDATE;
  IF NOT FOUND OR p.status<>'captured' OR p.payment_id IS NULL THEN RETURN NULL; END IF;
  IF p.enrollment_id IS NOT NULL THEN RETURN p.enrollment_id; END IF;
  SELECT * INTO STRICT s FROM public.funnel_instructor_shortages WHERE id=p.shortage_id;
  IF EXISTS(SELECT 1 FROM public.payment WHERE id=p.id OR gateway_reference=p.payment_id) THEN
    RAISE EXCEPTION 'This receipt already has an ordinary payment; reconcile its enrollment before conversion';
  END IF;
  IF s.course_id IS NULL OR s.course_price IS NULL OR s.course_price<=0 THEN
    RAISE EXCEPTION 'Saved course and price required; do not substitute current catalogue price';
  END IF;
  IF p.amount>s.course_price THEN RAISE EXCEPTION 'Receipt exceeds saved course price'; END IF;
  SELECT coalesce(nullif(s.course_lessons,0),nullif(c.total_lessons,0),nullif(c.duration,0))::integer
    INTO lessons FROM public."Courses" c WHERE c.id=s.course_id;
  IF lessons IS NULL OR lessons<1 THEN RAISE EXCEPTION 'Course lessons required'; END IF;
  v_phone := regexp_replace(coalesce(s.phone_normalized,''),'[^0-9]','','g');
  IF length(v_phone)=12 AND left(v_phone,2)='91' THEN v_phone:=right(v_phone,10); END IF;
  IF v_phone !~ '^[0-9]{10}$' THEN RAISE EXCEPTION 'Valid customer phone required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('partial-course:'||v_phone,0));
  SELECT array_agg(l.id) INTO learner_ids FROM public."Learner" l
    WHERE l.phone IN (v_phone,'91'||v_phone,'+91'||v_phone);
  IF cardinality(learner_ids)>1 THEN RAISE EXCEPTION 'Multiple learners match the customer phone; resolve identity first'; END IF;
  learner := learner_ids[1];

  -- The older DP handoff recorded the enrollment it credited. Prefer it, so a
  -- receipt is attached to the enrollment Operations already knows.
  IF to_regclass('public.dp_enrollment_links') IS NOT NULL THEN
    EXECUTE 'SELECT enrollment_id::text, dp_credit FROM public.dp_enrollment_links WHERE dp_payment_id::text=$1::text LIMIT 1'
      INTO v_link_text, v_link_credit USING p.id;
    -- That handoff already credited this money to the enrollment. Adopting it
    -- here would crediting the same receipt twice: Payment Tracker adds the
    -- legacy dp_credit on top of the new payment row (₹2,000 paid on a ₹1,000
    -- receipt). Send it to manual review instead.
    IF coalesce(v_link_credit,0) > 0 THEN
      RAISE EXCEPTION 'Existing credited enrollment requires review before conversion';
    END IF;
    IF v_link_text IS NOT NULL AND v_link_text<>'' THEN
      v_link_enrollment := v_link_text::uuid;
    END IF;
  END IF;

  IF v_link_enrollment IS NOT NULL THEN
    SELECT * INTO existing FROM public.enrollment WHERE id=v_link_enrollment;
    IF NOT FOUND THEN v_link_enrollment := NULL; END IF;
  END IF;

  IF v_link_enrollment IS NULL AND learner IS NOT NULL THEN
    SELECT * INTO existing FROM public.enrollment e
      WHERE e.learner_id=learner AND e.course_id=s.course_id
        AND e.status IN ('active','pending')
      ORDER BY e.created_at DESC NULLS LAST LIMIT 1;
  END IF;

  IF existing.id IS NOT NULL THEN
    IF existing.course_id IS DISTINCT FROM s.course_id THEN
      RAISE EXCEPTION 'Existing credited enrollment requires review before conversion';
    END IF;
    IF learner IS NOT NULL AND existing.learner_id IS DISTINCT FROM learner THEN
      RAISE EXCEPTION 'Existing credited enrollment requires review before conversion';
    END IF;
    IF EXISTS(SELECT 1 FROM public.payment pm
      WHERE pm.enrollment_id=existing.id AND pm.status='completed') THEN
      RAISE EXCEPTION 'Customer already has this course with recorded payments; reconcile the receipt with that enrollment before conversion';
    END IF;
    -- No money on this enrollment yet: turn it into the ordinary half-paid
    -- (cumulative) plan so every admin screen shows it like other part payers.
    learner := existing.learner_id;
    UPDATE public.enrollment e SET
      payment_plan='staged',
      amount=s.course_price,
      status='active',
      acquired_via_funnel=coalesce(e.acquired_via_funnel,true),
      case_type=coalesce(e.case_type,'classes_only'),
      progress=coalesce(e.progress,'{}'::jsonb)
        || jsonb_build_object('type','course','total_hours',lessons)
        || CASE WHEN coalesce(e.progress,'{}'::jsonb) ? 'learner_preferences'
                THEN '{}'::jsonb
                ELSE jsonb_build_object('learner_preferences',s.preferences) END
      WHERE e.id=existing.id;
    enrollment := existing.id;
    UPDATE public."Learner" SET needs_scheduling=true,
      pick_up_location=coalesce(pick_up_location,s.location_label),
      address_lat=coalesce(address_lat,s.latitude),address_lng=coalesce(address_lng,s.longitude),
      preferred_start_date=coalesce(preferred_start_date,nullif(s.preferences->>'startDate','')::date)
      WHERE id=learner;
  ELSE
    IF learner IS NULL THEN
      INSERT INTO public."Learner"(name,email,phone,pick_up_location,address_lat,address_lng,
        needs_scheduling,preferred_start_date,"has_a_DL")
      VALUES(s.contact_name,s.contact_email,v_phone,s.location_label,s.latitude,s.longitude,true,
        nullif(s.preferences->>'startDate','')::date,
        coalesce((s.licence->>'hasFourWheelerDl')::boolean,
          to_jsonb(s)->>'licence_type'='DL',false)) RETURNING id INTO learner;
    ELSE
      -- Preserve existing profile/contact choices; fill missing pickup data only.
      UPDATE public."Learner" SET needs_scheduling=true,
        pick_up_location=coalesce(pick_up_location,s.location_label),
        address_lat=coalesce(address_lat,s.latitude),address_lng=coalesce(address_lng,s.longitude),
        preferred_start_date=coalesce(preferred_start_date,nullif(s.preferences->>'startDate','')::date)
        WHERE id=learner;
    END IF;
    INSERT INTO public.enrollment(learner_id,course_id,amount,status,payment_status,
      payment_plan,unlocked_lessons,acquired_via_funnel,case_type,progress)
    VALUES(learner,s.course_id,s.course_price,'active','pending','staged','{}',true,'classes_only',
      jsonb_build_object('type','course','total_hours',lessons,'completed_lessons','[]'::jsonb,
        'current_lesson',1,'learner_preferences',s.preferences,
        'requested_service',to_jsonb(s)->'service','licence',s.licence,
        'licence_type',to_jsonb(s)->'licence_type')) RETURNING id INTO enrollment;
  END IF;

  -- Re-use the immutable receipt UUID and Razorpay payment reference. Any
  -- collision is an error, never an additional credit or an overwritten payment.
  INSERT INTO public.payment(id,learner_id,enrollment_id,amount,total_amount,status,
    email,phone,name,payment_type,installment_type,gateway,gateway_reference,created_at)
  VALUES(p.id,learner,enrollment,p.amount,s.course_price,'completed',s.contact_email,v_phone,
    s.contact_name,'course','first_half','razorpay',p.payment_id,coalesce(p.paid_at,p.created_at));

  SELECT coalesce(array_agg(l.id::text ORDER BY l.number),'{}'::text[]) INTO lesson_ids
    FROM public."Lesson" l WHERE l.course_id=s.course_id;
  IF cardinality(lesson_ids)=0 THEN RAISE EXCEPTION 'Course lesson records are required for scheduling'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.reschedule_requests r
    WHERE r.learner_id=learner AND r.type='new' AND r.status='pending') THEN
    INSERT INTO public.reschedule_requests(learner_id,enrollment_id,payment_id,type,status,amount,lesson_ids)
      VALUES(learner,enrollment,p.id,'new','pending',0,lesson_ids);
  END IF;
  UPDATE public.funnel_dp_payments SET enrollment_id=enrollment,enrollment_sync_error=NULL WHERE id=p.id;
  RETURN enrollment;
END $$;
REVOKE ALL ON FUNCTION public.materialize_partial_course_payment(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.materialize_partial_course_payment(uuid) TO service_role;

-- Retry the captured receipts that the earlier guard skipped. Those whose
-- enrollment already holds money simply record the review message again.
UPDATE public.funnel_dp_payments SET status=status
WHERE status='captured' AND enrollment_id IS NULL
  AND (enrollment_sync_error LIKE 'Customer already has this course%'
    OR enrollment_sync_error='Existing credited enrollment requires review before conversion');

NOTIFY pgrst,'reload schema';
COMMIT;
