BEGIN;

-- Run after the website payment gateway and app payment-reporting migrations.
-- No instructor assignment, schedule confirmation, CRM calls or refunds here.
ALTER TABLE public.enrollment ADD COLUMN IF NOT EXISTS payment_plan text,
  ADD COLUMN IF NOT EXISTS amount_paid numeric(12,2);
ALTER TABLE public.funnel_dp_payments
  ADD COLUMN IF NOT EXISTS enrollment_id uuid REFERENCES public.enrollment(id),
  ADD COLUMN IF NOT EXISTS enrollment_sync_error text;
CREATE UNIQUE INDEX IF NOT EXISTS funnel_dp_payment_enrollment_unique
  ON public.funnel_dp_payments(enrollment_id) WHERE enrollment_id IS NOT NULL;

-- The ledger, not callback installment labels or browser updates, controls
-- paid/balance and lesson access. Other enrollment plans retain their behavior.
CREATE OR REPLACE FUNCTION public.enforce_staged_course_payment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE paid numeric; latest_payment uuid; lesson_count integer;
BEGIN
  IF TG_OP='UPDATE' AND OLD.payment_plan='staged' THEN
    IF NEW.amount IS DISTINCT FROM OLD.amount OR NEW.course_id IS DISTINCT FROM OLD.course_id
       OR NEW.learner_id IS DISTINCT FROM OLD.learner_id THEN
      RAISE EXCEPTION 'This course has a saved payment agreement; its price and customer cannot be replaced';
    END IF;
    NEW.payment_plan := OLD.payment_plan;
    NEW.amount := OLD.amount;
    NEW.course_id := OLD.course_id;
    NEW.learner_id := OLD.learner_id;
    NEW.progress := coalesce(OLD.progress,'{}'::jsonb) || coalesce(NEW.progress,'{}'::jsonb) || jsonb_build_object(
      'total_hours',OLD.progress->'total_hours',
      'learner_preferences',OLD.progress->'learner_preferences');
  END IF;
  IF NEW.payment_plan IS DISTINCT FROM 'staged' THEN RETURN NEW; END IF;
  IF NEW.amount IS NULL OR NEW.amount<=0 THEN RAISE EXCEPTION 'Saved course price required'; END IF;
  SELECT coalesce(sum(p.amount),0) INTO paid FROM public.payment p
    WHERE p.enrollment_id=NEW.id AND p.learner_id=NEW.learner_id AND p.status='completed';
  SELECT p.id INTO latest_payment FROM public.payment p
    WHERE p.enrollment_id=NEW.id AND p.learner_id=NEW.learner_id AND p.status='completed'
    ORDER BY p.created_at DESC,p.id DESC LIMIT 1;
  NEW.amount_paid := paid;
  NEW.installment1_amount := paid;
  NEW.installment2_amount := greatest(0,NEW.amount-paid);
  NEW.installment_mode := CASE WHEN paid>=NEW.amount THEN 'full'
    WHEN paid<ceil(NEW.amount*50)/100 THEN 'first_half' ELSE 'second_half' END;
  NEW.payment_status := CASE WHEN paid>=NEW.amount THEN 'full_paid'
    WHEN paid>0 THEN 'half_paid' ELSE 'pending' END;
  -- Retain a settled receipt while a later checkout is pending/cancelled.
  IF latest_payment IS NOT NULL THEN NEW.payment_id := latest_payment; END IF;
  lesson_count := greatest(1,coalesce((NEW.progress->>'total_hours')::integer,1));
  SELECT coalesce(array_agg(n),'{}'::integer[]) INTO NEW.unlocked_lessons
    FROM generate_series(1,CASE WHEN paid>=NEW.amount THEN lesson_count
      WHEN paid>=ceil(NEW.amount*50)/100 THEN 1 ELSE 0 END) n;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.enforce_staged_course_payment() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS enforce_staged_course_payment ON public.enrollment;
CREATE TRIGGER enforce_staged_course_payment BEFORE INSERT OR UPDATE ON public.enrollment
  FOR EACH ROW EXECUTE FUNCTION public.enforce_staged_course_payment();

CREATE OR REPLACE FUNCTION public.refresh_staged_course_payment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  -- Updating the enrollment takes a row lock before the ledger is re-read.
  IF TG_OP='DELETE' THEN
    UPDATE public.enrollment SET amount_paid=amount_paid
      WHERE id=OLD.enrollment_id AND payment_plan='staged';
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND OLD.enrollment_id IS DISTINCT FROM NEW.enrollment_id THEN
    UPDATE public.enrollment SET amount_paid=amount_paid
      WHERE id=OLD.enrollment_id AND payment_plan='staged';
  END IF;
  UPDATE public.enrollment SET amount_paid=amount_paid
    WHERE id=NEW.enrollment_id AND payment_plan='staged';
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.refresh_staged_course_payment() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS refresh_staged_course_payment ON public.payment;
CREATE TRIGGER refresh_staged_course_payment AFTER INSERT OR UPDATE OF status,amount,enrollment_id,learner_id OR DELETE ON public.payment
  FOR EACH ROW EXECUTE FUNCTION public.refresh_staged_course_payment();

-- Provision one ordinary course purchase per captured receipt. Returning an
-- error leaves the original captured money visible in existing receipt reports.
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

CREATE OR REPLACE FUNCTION public.sync_partial_course_receipt()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.status='captured' AND NEW.payment_id IS NOT NULL AND NEW.enrollment_id IS NULL THEN
    BEGIN
      PERFORM public.materialize_partial_course_payment(NEW.id);
    EXCEPTION WHEN OTHERS THEN
      -- Do not roll back a verified receipt because an old customer/course
      -- cannot be provisioned. Preserve a repairable, server-only explanation.
      UPDATE public.funnel_dp_payments SET enrollment_sync_error=SQLERRM WHERE id=NEW.id;
    END;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sync_partial_course_receipt() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS sync_partial_course_receipt ON public.funnel_dp_payments;
CREATE TRIGGER sync_partial_course_receipt AFTER INSERT OR UPDATE OF status,payment_id ON public.funnel_dp_payments
  FOR EACH ROW EXECUTE FUNCTION public.sync_partial_course_receipt();

-- Slot creation/confirmation is allowed before 50%; starting/completing a
-- locked lesson is not. Applies only to the new cumulative-payment plan.
CREATE OR REPLACE FUNCTION public.guard_staged_lesson_start()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE e public.enrollment; lesson_number integer;
BEGIN
  IF NEW.status::text NOT IN ('ongoing','completed') THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  SELECT * INTO e FROM public.enrollment WHERE id=NEW.enrollment_id;
  IF e.id IS NULL THEN
    SELECT * INTO e FROM public.enrollment WHERE learner_id=NEW.learner_id
      AND course_id=NEW.course_id AND payment_plan='staged';
    IF FOUND THEN RAISE EXCEPTION 'Link this class to its course enrollment before starting'; END IF;
    RETURN NEW;
  END IF;
  IF e.payment_plan IS DISTINCT FROM 'staged' OR e.payment_status='full_paid' THEN RETURN NEW; END IF;
  SELECT number INTO lesson_number FROM public."Lesson" WHERE id=NEW.lesson_id AND course_id=e.course_id;
  IF lesson_number IS NULL OR NOT (lesson_number=ANY(coalesce(e.unlocked_lessons,'{}'::integer[])))
     OR NEW.end_time-NEW.start_time > interval '1 hour' THEN
    RAISE EXCEPTION 'Payment required before this class can start' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_staged_lesson_start() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS guard_staged_lesson_start ON public."Schedule";
CREATE TRIGGER guard_staged_lesson_start BEFORE INSERT OR UPDATE OF status ON public."Schedule"
  FOR EACH ROW EXECUTE FUNCTION public.guard_staged_lesson_start();

-- Backfill captured receipts through the same idempotent path. Unresolvable
-- old rows retain their receipt report and an enrollment_sync_error for review.
UPDATE public.funnel_dp_payments SET status=status
  WHERE status='captured' AND enrollment_id IS NULL;

NOTIFY pgrst,'reload schema';
COMMIT;
