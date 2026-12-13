BEGIN;

-- PostgreSQL folds unquoted identifiers to lowercase. The real Learner column
-- is the quoted mixed-case "has_a_DL". Replace only the conversion function;
-- keep its permissions and every existing identity/credit safeguard.
CREATE OR REPLACE FUNCTION public.materialize_partial_course_payment(p_receipt_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p public.funnel_dp_payments; s public.funnel_instructor_shortages;
  learner_ids uuid[]; learner uuid; enrollment uuid; v_phone text; lessons integer;
  legacy_link boolean := false; lesson_ids text[];
BEGIN
  SELECT * INTO p FROM public.funnel_dp_payments WHERE id=p_receipt_id FOR UPDATE;
  IF NOT FOUND OR p.status<>'captured' OR p.payment_id IS NULL THEN RETURN NULL; END IF;
  IF p.enrollment_id IS NOT NULL THEN RETURN p.enrollment_id; END IF;
  SELECT * INTO STRICT s FROM public.funnel_instructor_shortages WHERE id=p.shortage_id;
  IF EXISTS(SELECT 1 FROM public.payment WHERE id=p.id OR gateway_reference=p.payment_id) THEN
    RAISE EXCEPTION 'This receipt already has an ordinary payment; reconcile its enrollment before conversion';
  END IF;
  IF to_regclass('public.dp_enrollment_links') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS(SELECT 1 FROM public.dp_enrollment_links WHERE dp_payment_id=$1)'
      INTO legacy_link USING p.id;
    IF legacy_link THEN RAISE EXCEPTION 'Existing credited enrollment requires review before conversion'; END IF;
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
  IF EXISTS(SELECT 1 FROM public.enrollment e WHERE e.learner_id=learner
    AND e.course_id=s.course_id AND e.status IN ('active','pending')) THEN
    RAISE EXCEPTION 'Customer already has this course; reconcile the receipt with that enrollment before conversion';
  END IF;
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
  -- Re-use the immutable receipt UUID and Razorpay payment reference. Any
  -- collision is an error, never an additional credit or an overwritten payment.
  INSERT INTO public.payment(id,learner_id,enrollment_id,amount,total_amount,status,
    email,phone,name,payment_type,installment_type,gateway,gateway_reference,created_at)
  VALUES(p.id,learner,enrollment,p.amount,s.course_price,'completed',s.contact_email,v_phone,
    s.contact_name,'course','first_half','razorpay',p.payment_id,coalesce(p.paid_at,p.created_at));
  SELECT coalesce(array_agg(l.id::text ORDER BY l.number),'{}'::text[]) INTO lesson_ids
    FROM public."Lesson" l WHERE l.course_id=s.course_id;
  IF cardinality(lesson_ids)=0 THEN RAISE EXCEPTION 'Course lesson records are required for scheduling'; END IF;
  INSERT INTO public.reschedule_requests(learner_id,enrollment_id,payment_id,type,status,amount,lesson_ids)
    VALUES(learner,enrollment,p.id,'new','pending',0,lesson_ids);
  UPDATE public.funnel_dp_payments SET enrollment_id=enrollment,enrollment_sync_error=NULL WHERE id=p.id;
  RETURN enrollment;
END $$;
REVOKE ALL ON FUNCTION public.materialize_partial_course_payment(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.materialize_partial_course_payment(uuid) TO service_role;

-- Retry only unconverted, captured receipts that failed for this exact defect.
-- The existing receipt trigger records any remaining data issue without losing
-- the captured receipt. Already converted and manually credited rows are untouched.
UPDATE public.funnel_dp_payments
SET status=status
WHERE status='captured' AND enrollment_id IS NULL
  AND enrollment_sync_error='column "has_a_dl" of relation "Learner" does not exist';

NOTIFY pgrst,'reload schema';
COMMIT;
