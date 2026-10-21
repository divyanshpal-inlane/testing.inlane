-- Map integration. Reuses the LOCAL inspected trainer_reallocation and
-- trainer_reallocation_event contract. These tables/functions exist locally but
-- their DDL is absent from repo history. IF NOT EXISTS below only bootstraps that
-- same contract on installations missing it; it does NOT create a parallel audit.
-- No Instructor/Learner/Schedule/enrollment columns are added.
BEGIN;

CREATE TABLE IF NOT EXISTS public.trainer_reallocation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES public.enrollment(id),
  learner_id uuid NOT NULL REFERENCES public."Learner"(id),
  previous_instructor_id uuid NOT NULL REFERENCES public."Instructor"(id_instructor),
  schedule_id bigint REFERENCES public."Schedule"(id),
  previous_slot jsonb,
  replacement_instructor_id uuid REFERENCES public."Instructor"(id_instructor),
  assigned_slot jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','awaiting_acceptance','reallocated','no_replacement','rejected','expired','resolved')),
  reason text NOT NULL,
  escalation_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  assigned_by uuid,
  acceptance_deadline timestamptz
);
CREATE TABLE IF NOT EXISTS public.trainer_reallocation_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reallocation_id uuid NOT NULL REFERENCES public.trainer_reallocation(id),
  learner_id uuid NOT NULL REFERENCES public."Learner"(id),
  previous_instructor_id uuid REFERENCES public."Instructor"(id_instructor),
  new_instructor_id uuid REFERENCES public."Instructor"(id_instructor),
  previous_slot jsonb,
  new_slot jsonb,
  reason text NOT NULL,
  status text NOT NULL,
  actor_id uuid DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  notifications jsonb NOT NULL DEFAULT '{"learner":"pending","instructor":"pending"}',
  notification_errors jsonb NOT NULL DEFAULT '{}',
  notification_claimed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS trainer_reallocation_schedule_unique ON public.trainer_reallocation(schedule_id)
  WHERE schedule_id IS NOT NULL AND status <> 'resolved';
CREATE UNIQUE INDEX IF NOT EXISTS trainer_reallocation_unscheduled_unique ON public.trainer_reallocation(enrollment_id)
  WHERE schedule_id IS NULL AND status <> 'resolved';
CREATE INDEX IF NOT EXISTS trainer_reallocation_queue_idx ON public.trainer_reallocation(status,created_at);
CREATE INDEX IF NOT EXISTS trainer_reallocation_event_source_idx ON public.trainer_reallocation_event(previous_instructor_id,created_at DESC);
CREATE INDEX IF NOT EXISTS trainer_reallocation_event_target_idx ON public.trainer_reallocation_event(new_instructor_id,created_at DESC);
CREATE INDEX IF NOT EXISTS trainer_reallocation_event_case_idx ON public.trainer_reallocation_event(reallocation_id,created_at DESC);

-- Prefer the existing schedule_management permission helper when installed.
CREATE FUNCTION public.can_reallocate_trainers() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE allowed boolean;
BEGIN
  IF to_regprocedure('public.coverage_can_manage()') IS NOT NULL THEN
    EXECUTE 'SELECT public.coverage_can_manage()' INTO allowed;
    RETURN allowed;
  END IF;
  RETURN auth.uid() IS NOT NULL AND public.is_admin_or_team_member() AND (
    EXISTS (SELECT 1 FROM "Admin" a WHERE a.is_super_admin AND
      (a.id=auth.uid() OR right(regexp_replace(a.phone,'[^0-9]','','g'),10)=right(regexp_replace(auth.jwt()->>'phone','[^0-9]','','g'),10))) OR
    EXISTS (SELECT 1 FROM admin_permissions p JOIN "Admin" a ON a.id=p.admin_id WHERE p.permission='schedule_management' AND
      (a.id=auth.uid() OR right(regexp_replace(a.phone,'[^0-9]','','g'),10)=right(regexp_replace(auth.jwt()->>'phone','[^0-9]','','g'),10))) OR
    EXISTS (SELECT 1 FROM user_permissions p JOIN "User" u ON u.id=p.user_id WHERE p.permission='schedule_management' AND
      (u.id=auth.uid() OR right(regexp_replace(u.phone,'[^0-9]','','g'),10)=right(regexp_replace(auth.jwt()->>'phone','[^0-9]','','g'),10)))
  );
END;
$$;
REVOKE ALL ON FUNCTION public.can_reallocate_trainers() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.can_reallocate_trainers() TO authenticated;
ALTER TABLE public.trainer_reallocation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trainer_reallocation_event ENABLE ROW LEVEL SECURITY;
-- Retain installed policies (including instructor acceptance/history reads).
-- Newly bootstrapped tables stay service-only; map reads go through the Edge.
-- Do not add a duplicate/broader authenticated audit policy.
GRANT ALL ON public.trainer_reallocation,public.trainer_reallocation_event TO service_role;

CREATE FUNCTION public.trainer_coverage_learner(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE remaining numeric; result jsonb;
BEGIN
  IF to_regprocedure('public.coverage_remaining(uuid)') IS NOT NULL THEN
    EXECUTE 'SELECT sum(public.coverage_remaining(id)) FROM public.enrollment WHERE learner_id=$1 AND status=''active'''
      INTO remaining USING p_id;
  ELSE
    SELECT sum(greatest(0,coalesce(CASE WHEN e.progress->>'total_hours' ~ '^[0-9]+([.][0-9]+)?$'
      THEN (e.progress->>'total_hours')::numeric END,c.total_lessons,0) -
      coalesce((SELECT sum(extract(epoch FROM (s.end_time-s.start_time))/3600) FROM "Schedule" s
        WHERE s.learner_id=p_id AND s.course_id IS NOT DISTINCT FROM e.course_id AND s.status='completed'),0)))
      INTO remaining FROM enrollment e LEFT JOIN "Courses" c ON c.id=e.course_id WHERE e.learner_id=p_id AND e.status='active';
  END IF;
  SELECT jsonb_build_object('id',l.id,'name',coalesce(l.name,'Unnamed learner'),'enabled',l.enabled,
    'pick_up_location',l.pick_up_location,'area',l.area,'address_lat',l.address_lat,'address_lng',l.address_lng,
    'unavailability',l.unavailability,'prefers_two_hour_classes',l.prefers_two_hour_classes,
    'coverage_preferences',coalesce(to_jsonb(l)->'coverage_preferences','{}'),
    'remaining_classes',coalesce(remaining,0)) INTO result FROM "Learner" l WHERE l.id=p_id;
  RETURN result;
END;
$$;

-- Correct the installed legacy coverage helper to use the SAME verified DB
-- polygons as the map, instead of its obsolete name/KML app_settings fallback.
-- Reuse its existing geometry function rather than creating another algorithm.
DO $patch$ BEGIN
  IF to_regprocedure('public.coverage_service_area(uuid,uuid)') IS NOT NULL THEN
    EXECUTE $ddl$ CREATE OR REPLACE FUNCTION public.coverage_service_area(p_instructor uuid,p_learner uuid)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $body$
      SELECT EXISTS(SELECT 1 FROM instructor_service_zones z JOIN "Learner" l ON l.id=p_learner
        JOIN "Instructor" i ON i.id_instructor=z.instructor_id WHERE z.instructor_id=p_instructor
        AND z.kind='polygon' AND NOT z.is_rough AND coalesce(i.status,'active')='active' AND i.enabled IS DISTINCT FROM false
        AND NOT coalesce((to_jsonb(i)->>'is_company_instructor')::boolean,false)
        AND lower(btrim(i.name)) NOT IN ('amanulla khan','krupakar daniel dennish')
        AND l.address_lat IS NOT NULL AND l.address_lng IS NOT NULL
        AND public.coverage_in_polygon(l.address_lat,l.address_lng,z.coordinates))
      $body$; $ddl$;
  END IF;
END $patch$;

CREATE FUNCTION public.get_trainer_coverage(p_instructor_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'instructor',(to_jsonb(i)-ARRAY['password','phone','email','DL_number'])||jsonb_build_object('unavailability',
      coalesce(i.unavailability::jsonb,'[]')||coalesce((SELECT jsonb_agg(to_jsonb(u)) FROM "Instructor Unavailability" u WHERE u.instructor_id=i.id_instructor),'[]')),
    'learners',coalesce((SELECT jsonb_agg(public.trainer_coverage_learner(l.id) ORDER BY l.id) FROM "Learner" l
      WHERE l.enabled IS DISTINCT FROM false AND EXISTS(SELECT 1 FROM enrollment e WHERE e.learner_id=l.id AND e.status='active')
      AND (EXISTS(SELECT 1 FROM "Schedule" s WHERE s.learner_id=l.id AND s.instructor_id=i.id_instructor
        AND (s.date>=(now() AT TIME ZONE 'Asia/Kolkata')::date OR EXISTS(SELECT 1 FROM trainer_reallocation r WHERE r.schedule_id=s.id AND r.status IN ('pending','no_replacement','rejected','expired'))))
        OR EXISTS(SELECT 1 FROM trainer_reallocation r WHERE r.learner_id=l.id AND r.previous_instructor_id=i.id_instructor AND r.schedule_id IS NULL AND r.status IN ('pending','no_replacement','rejected','expired')))),'[]'),
    'schedules',coalesce((SELECT jsonb_agg(to_jsonb(s)-ARRAY['otp','otp_end'] ORDER BY s.id) FROM "Schedule" s
      WHERE s.instructor_id=i.id_instructor AND (s.date>=(now() AT TIME ZONE 'Asia/Kolkata')::date OR EXISTS(
        SELECT 1 FROM trainer_reallocation r WHERE r.schedule_id=s.id AND r.status IN ('pending','no_replacement','rejected','expired')))),'[]'),
    'cases',coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.created_at) FROM trainer_reallocation r
      WHERE r.status<>'resolved' AND (r.schedule_id IN (SELECT id FROM "Schedule" WHERE instructor_id=i.id_instructor)
        OR (r.schedule_id IS NULL AND r.previous_instructor_id=i.id_instructor))),'[]'),
    'leaves',coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM instructor_leave_request l
      WHERE l.instructor_id=i.id_instructor AND l.status='approved'),'[]'),
    'history',coalesce((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.created_at DESC) FROM (
      SELECT ev.id,ev.learner_id,ev.previous_slot,ev.new_slot,ev.reason,ev.status,ev.created_at,
        ev.actor_id AS performed_by,ev.notifications AS notification_status,
        coalesce(ev.new_slot->>'learner_name',l.name,'Unnamed') AS learner_name,
        coalesce(ev.previous_slot->>'instructor_name',old_i.name,'Unknown') AS previous_instructor_name,
        coalesce(ev.new_slot->>'instructor_name',new_i.name,'Unknown') AS new_instructor_name
      FROM trainer_reallocation_event ev LEFT JOIN "Learner" l ON l.id=ev.learner_id
      LEFT JOIN "Instructor" old_i ON old_i.id_instructor=ev.previous_instructor_id
      LEFT JOIN "Instructor" new_i ON new_i.id_instructor=ev.new_instructor_id
      WHERE ev.previous_instructor_id=i.id_instructor ORDER BY ev.created_at DESC LIMIT 50) h),'[]')
  ) FROM "Instructor" i WHERE i.id_instructor=p_instructor_id;
$$;

CREATE FUNCTION public.get_trainer_reallocation_context(p_schedule_id bigint,p_today date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE s "Schedule"; payload jsonb; locked boolean:=false;
BEGIN
  SELECT * INTO STRICT s FROM "Schedule" WHERE id=p_schedule_id;
  IF to_regprocedure('public.is_schedule_payment_locked(bigint,text)') IS NOT NULL THEN
    EXECUTE 'SELECT public.is_schedule_payment_locked($1,''start'')' INTO locked USING s.id;
  END IF;
  SELECT jsonb_build_object('today',p_today,'schedule',to_jsonb(s)-ARRAY['otp','otp_end'],
    'learner',public.trainer_coverage_learner(s.learner_id),'payment_locked',locked,
    'active_case',(SELECT to_jsonb(r) FROM trainer_reallocation r WHERE r.schedule_id=s.id AND r.status<>'resolved' ORDER BY r.created_at DESC LIMIT 1),
    'requires_acceptance',to_regprocedure('public.coverage_assign(uuid,uuid,date,time without time zone,text)') IS NOT NULL,
    'strict_preferences',to_regprocedure('public.coverage_slot_reason(uuid,uuid,date,time without time zone,boolean)') IS NOT NULL,
    'instructors',(SELECT jsonb_agg(jsonb_build_object('id_instructor',i.id_instructor,'name',coalesce(i.name,'Unnamed'),
      'status',i.status,'enabled',i.enabled,'latitude',i.latitude,'longitude',i.longitude,
      'is_company_instructor',coalesce((to_jsonb(i)->>'is_company_instructor')::boolean,false),
      'car_make',i.car_make,'car_mode',i.car_mode,'languages',to_jsonb(i)->'languages',
      'max_daily_classes',to_jsonb(i)->'max_daily_classes','imported_calendar_events',to_jsonb(i)->'imported_calendar_events',
      'unavailability',coalesce(i.unavailability::jsonb,'[]')||coalesce((SELECT jsonb_agg(to_jsonb(u)) FROM "Instructor Unavailability" u WHERE u.instructor_id=i.id_instructor),'[]')
    ) ORDER BY i.id_instructor) FROM "Instructor" i),
    'zones',coalesce((SELECT jsonb_agg(jsonb_build_object('instructor_id',z.instructor_id,'coordinates',z.coordinates,'is_rough',z.is_rough) ORDER BY z.instructor_id)
      FROM instructor_service_zones z WHERE z.kind='polygon'),'[]'),
    'schedules',coalesce((SELECT jsonb_agg(jsonb_build_object('id',b.id,'learner_id',b.learner_id,'instructor_id',b.instructor_id,
      'date',b.date,'start_time',b.start_time,'end_time',b.end_time,'status',b.status) ORDER BY b.id)
      FROM "Schedule" b WHERE b.date BETWEEN p_today AND p_today+60),'[]'),
    'leaves',coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM instructor_leave_request l
      WHERE l.status='approved' AND l.to_date>=p_today AND l.from_date<=p_today+60),'[]'),
    'preferences',coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM schedule_preferences p WHERE p.learner_id=s.learner_id),'[]'),
    'enrollment',(SELECT jsonb_build_object('id',e.id,'status',e.status,'vehicle_type',to_jsonb(e)->'vehicle_type','payment_status',to_jsonb(e)->'payment_status')
      FROM enrollment e WHERE e.learner_id=s.learner_id AND
        (CASE WHEN to_jsonb(s)->>'enrollment_id' IS NOT NULL THEN e.id=(to_jsonb(s)->>'enrollment_id')::uuid ELSE e.course_id IS NOT DISTINCT FROM s.course_id END)
      ORDER BY e.created_at DESC LIMIT 1),
    'config',(SELECT value FROM app_settings WHERE key='booking_flow'),
    'coverage_config',(SELECT value FROM app_settings WHERE key='trainer_coverage')
  ) INTO payload;
  RETURN jsonb_build_object('context',payload,'fingerprint',md5(payload::text));
END;
$$;

-- Service-only: the Edge endpoint revalidates with the existing TS availability
-- engine. Locks + fresh snapshot comparison close the validation/write gap,
-- including direct legacy writes. Existing coverage constraints are checked too.
CREATE FUNCTION public.assign_trainer_slot(p_schedule_id bigint,p_replacement_id uuid,p_date date,p_start time,
  p_end time,p_reason text,p_actor uuid,p_today date,p_fingerprint text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE old_row "Schedule"; case_id uuid; event_id uuid; fresh jsonb; why text; enrollment_id uuid;
  actor_claims jsonb; previous_claims text; previous_sub text; previous_role text;
BEGIN
  SET LOCAL lock_timeout='5s';
  -- Every Schedule write is serialized by the existing (or fallback) BEFORE
  -- guard on this key. Do not also table-lock Schedule: legacy writers acquire
  -- RowExclusive before their BEFORE trigger, reversing that lock order.
  PERFORM pg_advisory_xact_lock(730093001);
  LOCK TABLE "Instructor","Learner",instructor_service_zones,instructor_leave_request,"Instructor Unavailability",
    enrollment,"Courses","Lesson",payment,schedule_preferences,app_settings,trainer_reallocation,trainer_reallocation_event IN SHARE ROW EXCLUSIVE MODE;
  IF p_today<>(now() AT TIME ZONE 'Asia/Kolkata')::date OR (p_date+p_start) AT TIME ZONE 'Asia/Kolkata'<=now() THEN RAISE EXCEPTION 'Slot is in the past. Refresh available slots.'; END IF;
  fresh:=public.get_trainer_reallocation_context(p_schedule_id,p_today);
  IF fresh->>'fingerprint' IS DISTINCT FROM p_fingerprint THEN RAISE EXCEPTION 'Availability changed. Refresh and select a valid slot.' USING ERRCODE='40001'; END IF;
  SELECT * INTO STRICT old_row FROM "Schedule" WHERE id=p_schedule_id;
  IF p_actor IS NULL OR p_replacement_id=old_row.instructor_id OR p_start>=p_end OR (old_row.status NOT IN ('booked','reschedule_requested') AND NOT (old_row.status='cancelled' AND fresh->'context'->'active_case'->>'status' IN ('rejected','expired')))
    OR old_row.started_at IS NOT NULL OR old_row."isTentative" IS TRUE OR length(btrim(p_reason)) NOT BETWEEN 3 AND 500
    OR p_end-p_start<>old_row.end_time-old_row.start_time THEN RAISE EXCEPTION 'Invalid reallocation'; END IF;
  enrollment_id:=(fresh->'context'->'enrollment'->>'id')::uuid;
  SELECT id INTO case_id FROM trainer_reallocation WHERE schedule_id=old_row.id AND status<>'resolved' FOR UPDATE;
  IF EXISTS(SELECT 1 FROM trainer_reallocation WHERE id=case_id AND status='awaiting_acceptance') THEN RAISE EXCEPTION 'Existing assignment is awaiting trainer acceptance; use its current workflow.'; END IF;
  IF case_id IS NULL THEN
    INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,schedule_id,previous_slot,reason)
      VALUES(enrollment_id,old_row.learner_id,old_row.instructor_id,old_row.id,
        jsonb_build_object('date',old_row.date,'start_time',old_row.start_time,'end_time',old_row.end_time),btrim(p_reason)) RETURNING id INTO case_id;
  END IF;
  UPDATE trainer_reallocation SET previous_instructor_id=old_row.instructor_id,
    enrollment_id=(fresh->'context'->'enrollment'->>'id')::uuid,
    previous_slot=jsonb_build_object('date',old_row.date,'start_time',old_row.start_time,'end_time',old_row.end_time),
    status='pending' WHERE id=case_id;
  IF to_regprocedure('public.coverage_assign(uuid,uuid,date,time without time zone,text)') IS NOT NULL THEN
    -- p_actor is derived from getUser by the service-only endpoint, never from
    -- browser input. Scope trusted claims to this transaction so the existing
    -- assignment RPC retains its permission checks, actor, payment locks and
    -- instructor acceptance workflow. Auth users are read, never modified.
    EXECUTE 'SELECT jsonb_build_object(''sub'',id::text,''role'',''authenticated'',''phone'',phone) FROM auth.users WHERE id=$1'
      INTO actor_claims USING p_actor;
    IF actor_claims IS NULL THEN RAISE EXCEPTION 'Authenticated actor no longer exists'; END IF;
    previous_claims:=current_setting('request.jwt.claims',true);
    previous_sub:=current_setting('request.jwt.claim.sub',true);
    previous_role:=current_setting('request.jwt.claim.role',true);
    PERFORM set_config('request.jwt.claims',actor_claims::text,true);
    PERFORM set_config('request.jwt.claim.sub',p_actor::text,true);
    PERFORM set_config('request.jwt.claim.role','authenticated',true);
    EXECUTE 'SELECT public.coverage_assign($1,$2,$3,$4,$5)' INTO event_id USING case_id,p_replacement_id,p_date,p_start,btrim(p_reason);
    UPDATE trainer_reallocation SET previous_slot=previous_slot||jsonb_build_object('instructor_name',
      (SELECT name FROM "Instructor" WHERE id_instructor=old_row.instructor_id)),
      assigned_slot=assigned_slot||jsonb_build_object('instructor_name',(SELECT name FROM "Instructor" WHERE id_instructor=p_replacement_id),
      'learner_name',(SELECT name FROM "Learner" WHERE id=old_row.learner_id)) WHERE id=case_id;
    UPDATE trainer_reallocation_event SET previous_slot=(SELECT previous_slot FROM trainer_reallocation WHERE id=case_id),
      new_slot=(SELECT assigned_slot FROM trainer_reallocation WHERE id=case_id) WHERE id=event_id;
    PERFORM set_config('request.jwt.claims',coalesce(previous_claims,''),true);
    PERFORM set_config('request.jwt.claim.sub',coalesce(previous_sub,''),true);
    PERFORM set_config('request.jwt.claim.role',coalesce(previous_role,''),true);
    RETURN jsonb_build_object('id',event_id,'schedule_id',old_row.id,'status',(SELECT status FROM trainer_reallocation WHERE id=case_id));
  END IF;
  -- The legacy coverage service-area function used app_settings/KML. Do not call
  -- it: the Edge already checked the authoritative DB polygon by instructor ID.
  -- Reuse its OTHER scheduling/payment/language/capacity constraints when present.
  IF to_regprocedure('public.coverage_slot_reason(uuid,uuid,date,time without time zone,boolean)') IS NOT NULL THEN
    EXECUTE 'SELECT public.coverage_slot_reason($1,$2,$3,$4,true)' INTO why USING case_id,p_replacement_id,p_date,p_start;
    IF why IS NOT NULL THEN RAISE EXCEPTION 'Assignment validation failed: %',why; END IF;
  END IF;
  UPDATE trainer_reallocation SET previous_instructor_id=old_row.instructor_id,
    previous_slot=jsonb_build_object('date',old_row.date,'start_time',old_row.start_time,'end_time',old_row.end_time,
      'instructor_name',(SELECT name FROM "Instructor" WHERE id_instructor=old_row.instructor_id)),
    replacement_instructor_id=p_replacement_id,assigned_slot=jsonb_build_object('date',p_date,'start_time',p_start,'end_time',p_end,
      'instructor_name',(SELECT name FROM "Instructor" WHERE id_instructor=p_replacement_id),
      'learner_name',(SELECT name FROM "Learner" WHERE id=old_row.learner_id)),
    status='reallocated',reason=btrim(p_reason),assigned_by=p_actor,acceptance_deadline=NULL,escalation_reason=NULL,updated_at=now() WHERE id=case_id;
  IF to_regprocedure('public.coverage_record(uuid,text,text)') IS NOT NULL THEN
    EXECUTE 'SELECT public.coverage_record($1,''reallocated'',$2)' INTO event_id USING case_id,btrim(p_reason);
    UPDATE trainer_reallocation_event SET actor_id=p_actor WHERE id=event_id;
  ELSE
    INSERT INTO trainer_reallocation_event(reallocation_id,learner_id,previous_instructor_id,new_instructor_id,previous_slot,new_slot,reason,status,actor_id)
      SELECT id,learner_id,previous_instructor_id,replacement_instructor_id,previous_slot,assigned_slot,btrim(p_reason),'reallocated',p_actor
      FROM trainer_reallocation WHERE id=case_id RETURNING id INTO event_id;
  END IF;
  UPDATE "Schedule" SET instructor_id=p_replacement_id,date=p_date,start_time=p_start,end_time=p_end,status='booked',
    calendar_sequence=coalesce(calendar_sequence,0)+1 WHERE id=old_row.id;
  RETURN jsonb_build_object('id',event_id,'schedule_id',old_row.id,'status','reallocated');
END;
$$;

-- Reuse the existing guard if installed; otherwise install a narrowly scoped
-- guard protecting these SAME cases from legacy-ID and learner double bookings.
CREATE FUNCTION public.protect_reallocated_slot() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(730093001);
  IF coalesce(NEW.status,'') IN ('cancelled','rejected') THEN RETURN NEW; END IF;
  IF EXISTS(SELECT 1 FROM "Schedule" s WHERE s.id<>NEW.id AND s.date=NEW.date AND coalesce(s.status,'') NOT IN ('cancelled','rejected')
    AND s.start_time<NEW.end_time AND NEW.start_time<s.end_time AND (s.instructor_id=NEW.instructor_id OR s.learner_id=NEW.learner_id)
    AND EXISTS(SELECT 1 FROM trainer_reallocation r WHERE r.schedule_id IN (s.id,NEW.id) AND r.status IN ('awaiting_acceptance','reallocated')))
    THEN RAISE EXCEPTION 'Reallocated instructor or learner slot is already booked' USING ERRCODE='23P01'; END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public."Schedule"'::regclass AND tgname='coverage_schedule_guard') THEN
    CREATE TRIGGER protect_reallocated_slot BEFORE INSERT OR UPDATE OF instructor_id,learner_id,date,start_time,end_time,status ON "Schedule" FOR EACH ROW EXECUTE FUNCTION protect_reallocated_slot();
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.trainer_coverage_learner(uuid),public.get_trainer_coverage(uuid),public.get_trainer_reallocation_context(bigint,date),
  public.assign_trainer_slot(bigint,uuid,date,time,time,text,uuid,date,text),public.protect_reallocated_slot() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_trainer_coverage(uuid),public.get_trainer_reallocation_context(bigint,date),
  public.assign_trainer_slot(bigint,uuid,date,time,time,text,uuid,date,text) TO service_role;
COMMIT;
