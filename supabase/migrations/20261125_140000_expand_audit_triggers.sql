-- Expand the admin change-audit coverage from the 9 core tables to the
-- operational tables, and make the generic audit branch safe for any table.
--
-- Applied to production (csnzgfzxnscumvjefpon) on 2026-11-25 via the
-- Management API. This file is the reproducible record.
--
-- What it does:
--   1. audit_trigger_fn()'s generic ELSE branch reads only from to_jsonb(), so
--      attaching the trigger to a table without id/name/phone columns (e.g.
--      composite-PK pivot tables) cannot break the write.
--   2. Adds AFTER INSERT/UPDATE/DELETE audit triggers to the remaining
--      operational tables. Existing triggers are dropped/recreated, so re-running
--      is safe.
--
-- No table, column, policy, grant or data is changed. audit_trigger_fn is not
-- created here; it must already exist (it is owned by the funnel/phase-0 work).
-- target_id is text (see migration 20261125_120000 / DB_change.md §23).

DO $$
DECLARE
  def text;
  newdef text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO def
  FROM pg_proc p
  WHERE p.proname = 'audit_trigger_fn'
    AND p.pronargs = 0
    AND p.prorettype = 'trigger'::regtype
  LIMIT 1;

  IF def IS NULL THEN
    RAISE EXCEPTION 'audit_trigger_fn() not found; apply the audit-trigger migration first';
  END IF;

  -- Already patched (the marker is the comment added by this migration).
  IF position('Generic tables' in def) > 0 THEN
    RETURN;
  END IF;

  newdef := replace(
    def,
$old$  ELSE
    IF TG_OP = 'DELETE' THEN
      v_target_id := OLD.id::text; v_target_name := COALESCE(OLD.name, OLD.phone::text);
      v_old_values := to_jsonb(OLD); v_new_values := NULL;
    ELSIF TG_OP = 'INSERT' THEN
      v_target_id := NEW.id::text; v_target_name := COALESCE(NEW.name, NEW.phone::text);
      v_old_values := NULL; v_new_values := to_jsonb(NEW) - 'id';
    ELSE
      v_target_id := NEW.id::text; v_target_name := COALESCE(NEW.name, NEW.phone::text);
      v_old_values := to_jsonb(OLD) - 'id'; v_new_values := to_jsonb(NEW) - 'id';
    END IF;
  END IF;$old$,
$new$  ELSE
    -- Generic tables (incl. composite-PK pivots): read only from to_jsonb, so a
    -- missing name/phone/id column can never break the actual write.
    IF TG_OP = 'DELETE' THEN
      v_target_id := to_jsonb(OLD) ->> 'id';
      v_target_name := COALESCE(to_jsonb(OLD) ->> 'name', to_jsonb(OLD) ->> 'phone');
      v_old_values := to_jsonb(OLD); v_new_values := NULL;
    ELSIF TG_OP = 'INSERT' THEN
      v_target_id := to_jsonb(NEW) ->> 'id';
      v_target_name := COALESCE(to_jsonb(NEW) ->> 'name', to_jsonb(NEW) ->> 'phone');
      v_old_values := NULL; v_new_values := to_jsonb(NEW) - 'id';
    ELSE
      v_target_id := to_jsonb(NEW) ->> 'id';
      v_target_name := COALESCE(to_jsonb(NEW) ->> 'name', to_jsonb(NEW) ->> 'phone');
      v_old_values := to_jsonb(OLD) - 'id'; v_new_values := to_jsonb(NEW) - 'id';
    END IF;
  END IF;$new$
  );

  IF newdef = def THEN
    RAISE EXCEPTION 'audit_trigger_fn: ELSE branch did not match; nothing applied';
  END IF;

  EXECUTE newdef;
END $$;

DO $$
DECLARE
  t text;
  tables text[] := ARRAY[
    'reschedule_requests','ll_applications','ll_documents','support_ticket',
    'safety_incident','schedule_no_show','no_show_fee','no_show_appeal',
    'instructor_leave_request','KAM','kam_instructor','instructor_payout',
    'instructor_earning_adjustment','instructor_earning_settings',
    'earning_program','earning_config','sales_issue_tickets','dl_test_slots',
    'Courses','Lesson','booking','booking_addons','course_addons',
    'enrollment_addons','trainer_reallocation'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass(format('%I.%I', 'public', t)) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', 'audit_' || t, t);
      EXECUTE format(
        'CREATE TRIGGER %I AFTER INSERT OR DELETE OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.audit_trigger_fn()',
        'audit_' || t, t
      );
    END IF;
  END LOOP;
END $$;
