-- Daily, IST-aware close-out. Started-without-ended classes are NEVER closed.
-- Operationally disabled by default while existing outcome/payment anomalies
-- await review. Tests explicitly enable it only in an isolated local database.
CREATE TABLE public.schedule_closeout_run (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),finished_at timestamptz,
 as_of timestamptz NOT NULL, status text NOT NULL CHECK(status IN ('running','ok','failed','disabled','already_running')),
 counts jsonb NOT NULL DEFAULT '{}',errors jsonb NOT NULL DEFAULT '[]'
);
CREATE TABLE public.schedule_operations_alert (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 run_id bigint REFERENCES public.schedule_closeout_run(id),
 kind text NOT NULL,severity text NOT NULL CHECK(severity IN ('warning','error')),
 summary jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),acknowledged_at timestamptz,
 UNIQUE(run_id,kind)
);
ALTER TABLE public.schedule_closeout_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.schedule_operations_alert ENABLE ROW LEVEL SECURITY;
CREATE POLICY phase0_closeout_read ON public.schedule_closeout_run FOR SELECT TO authenticated USING(public.phase0_can_manage());
CREATE POLICY phase0_alert_read ON public.schedule_operations_alert FOR SELECT TO authenticated USING(public.phase0_can_manage());
GRANT SELECT ON public.schedule_closeout_run,public.schedule_operations_alert TO authenticated;
GRANT ALL ON public.schedule_closeout_run,public.schedule_operations_alert TO service_role;
REVOKE INSERT,UPDATE,DELETE ON public.schedule_closeout_run,public.schedule_operations_alert FROM anon,authenticated;
INSERT INTO app_settings(key,value) VALUES ('phase0_closeout','{"enabled":false,"timezone":"Asia/Kolkata","started_without_end_policy":"review_only"}') ON CONFLICT(key) DO NOTHING;
CREATE FUNCTION public.close_out_stale_classes(p_as_of timestamptz DEFAULT now()) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE run_id bigint; s "Schedule"; closed integer:=0; examined integer:=0; failed integer:=0; skipped_payment integer:=0;
 started_unended integer:=0; started_ended integer:=0; malformed integer:=0; errs jsonb:='[]'; run_counts jsonb; old_context text; outcome text:='ok';
BEGIN
 INSERT INTO schedule_closeout_run(as_of,status) VALUES(p_as_of,'running') RETURNING id INTO run_id;
 IF NOT pg_try_advisory_xact_lock(730093002) THEN
  UPDATE schedule_closeout_run SET status='already_running',finished_at=clock_timestamp() WHERE id=run_id;
  RETURN jsonb_build_object('run_id',run_id,'status','already_running');
 END IF;
 IF NOT coalesce((SELECT (value->>'enabled')::boolean FROM app_settings WHERE key='phase0_closeout'),false) THEN
  UPDATE schedule_closeout_run SET status='disabled',finished_at=clock_timestamp() WHERE id=run_id;
  RETURN jsonb_build_object('run_id',run_id,'status','disabled');
 END IF;
 -- A savepoint catches a fatal scan/update failure without losing its run log.
 BEGIN
  PERFORM pg_advisory_xact_lock(730093001);
  old_context:=current_setting('phase0.change_context',true);
  PERFORM set_config('phase0.change_context','{"initiator":"system","responsible_party":"unknown","reason_code":"stale_unstarted_class","source":"daily_closeout"}',true);
  FOR s IN SELECT * FROM "Schedule" WHERE status IN ('booked','ongoing','pending_payment') AND "isTentative" IS DISTINCT FROM true
    AND (date IS NULL OR end_time IS NULL OR (date+end_time) AT TIME ZONE 'Asia/Kolkata'<p_as_of)
    ORDER BY id FOR UPDATE SKIP LOCKED LOOP
   examined:=examined+1;
   IF s.date IS NULL OR s.start_time IS NULL OR s.end_time IS NULL OR s.start_time>=s.end_time THEN malformed:=malformed+1; CONTINUE; END IF;
   IF s.started_at IS NOT NULL AND s.ended_at IS NULL THEN started_unended:=started_unended+1; CONTINUE; END IF;
   -- Started AND ended but still active also needs outcome review; don't infer
   -- completion/payout eligibility solely from timestamps.
   IF s.started_at IS NOT NULL OR s.ended_at IS NOT NULL THEN started_ended:=started_ended+1; CONTINUE; END IF;
   BEGIN
    IF NOT public.phase0_payment_eligible(s) THEN skipped_payment:=skipped_payment+1; CONTINUE; END IF;
    PERFORM public.phase0_require_payment(s); -- locks/revalidates enrollment at commit boundary
    UPDATE "Schedule" SET status='missed',calendar_sequence=coalesce(calendar_sequence,0)+1
      WHERE id=s.id AND status IN ('booked','ongoing','pending_payment') AND started_at IS NULL AND ended_at IS NULL;
    closed:=closed+1;
   EXCEPTION WHEN OTHERS THEN
    failed:=failed+1;
    errs:=errs||jsonb_build_object('schedule_id',s.id,'sqlstate',SQLSTATE,'message',SQLERRM);
   END;
  END LOOP;
  PERFORM set_config('phase0.change_context',coalesce(old_context,''),true);
 EXCEPTION WHEN OTHERS THEN
  closed:=0; outcome:='failed';
  errs:=errs||jsonb_build_object('sqlstate',SQLSTATE,'message',SQLERRM,'scope','scan');
 END;
 IF failed>0 THEN outcome:='failed'; END IF;
 run_counts:=jsonb_build_object('examined',examined,'closed_missed',closed,'skipped_payment',skipped_payment,
   'started_without_end_review',started_unended,'started_with_end_review',started_ended,'malformed_intervals',malformed,'errors',failed);
 UPDATE schedule_closeout_run SET status=outcome,finished_at=clock_timestamp(),counts=run_counts,errors=errs WHERE id=run_id;
 IF outcome='failed' THEN INSERT INTO schedule_operations_alert(run_id,kind,severity,summary) VALUES(run_id,'closeout_failed','error',jsonb_build_object('counts',run_counts,'errors',errs)); END IF;
 IF started_unended+started_ended+malformed+skipped_payment>0 THEN
  INSERT INTO schedule_operations_alert(run_id,kind,severity,summary) VALUES(run_id,'closeout_requires_review','warning',run_counts);
 END IF;
 RETURN jsonb_build_object('run_id',run_id,'status',outcome,'counts',run_counts,'errors',errs);
END $$;
CREATE FUNCTION public.get_phase0_scheduling_health() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF NOT public.phase0_can_manage() THEN RAISE EXCEPTION 'Scheduling permission required' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object('closeout_enabled',coalesce((SELECT (value->>'enabled')::boolean FROM app_settings WHERE key='phase0_closeout'),false),
  'integrity_issues',(SELECT coalesce(jsonb_object_agg(issue,total),'{}') FROM (SELECT issue,count(*) AS total FROM phase0_schedule_integrity_issues GROUP BY issue) q),
  'alerts',(SELECT coalesce(jsonb_agg(q),'[]') FROM (SELECT id,kind,severity,summary,created_at FROM schedule_operations_alert WHERE acknowledged_at IS NULL ORDER BY id DESC LIMIT 10) q),
  'runs',(SELECT coalesce(jsonb_agg(q),'[]') FROM (SELECT id,started_at,finished_at,status,counts FROM schedule_closeout_run ORDER BY id DESC LIMIT 5) q));
END $$;
REVOKE ALL ON FUNCTION public.close_out_stale_classes(timestamptz),public.get_phase0_scheduling_health() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.close_out_stale_classes(timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_phase0_scheduling_health() TO authenticated;
CREATE EXTENSION IF NOT EXISTS pg_cron;
DO $$ DECLARE jid bigint; BEGIN
 SELECT jobid INTO jid FROM cron.job WHERE jobname='phase0-stale-class-closeout';
 IF jid IS NOT NULL THEN PERFORM cron.unschedule(jid); END IF;
 -- Installed cron timezone is GMT. 21:00 UTC = 02:30 IST next day.
 -- Both gates stay disabled. This transaction never commits an active job;
 -- enabling the setting alone must not activate a scheduled execution.
 jid:=cron.schedule('phase0-stale-class-closeout','0 21 * * *','SELECT public.close_out_stale_classes();');
 PERFORM cron.alter_job(jid,active:=false);
END $$;
