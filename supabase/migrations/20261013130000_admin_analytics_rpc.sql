-- 20261013 — Read-only analytics for the admin Analytics module.
--
-- The admin web-app runs on the anon/authenticated key. The funnel's `booking`
-- table is RLS-locked to service_role (RLS enabled, zero policies), so the
-- browser cannot aggregate funnel booking data client-side. `enrollment`,
-- `payment`, `Schedule` and `ll_applications` are readable, but pulling whole
-- tables into the browser to chart them is not acceptable at production volume
-- (payment ~6.8k, Schedule ~29k rows and growing).
--
-- This function does all the aggregation server-side and returns a single jsonb
-- document. It is SELECT-only (no writes), STABLE and SECURITY DEFINER so it can
-- read `booking`; access is restricted to authenticated admins via the same
-- REVOKE/GRANT pattern as `get_game_analytics`.
--
-- Counts are bucketed by the period [p_from, p_to); pass NULL to widen to all
-- time. Reported in DB_change.md. Applied to prod via the Management API.

create or replace function public.get_admin_analytics(
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_from timestamptz := coalesce(p_from, 'epoch'::timestamptz);
  v_to   timestamptz := coalesce(p_to, now());
  v_result jsonb;
begin
  v_result := jsonb_build_object(
    'range', jsonb_build_object('from', v_from, 'to', v_to),

    -- --- KPIs -------------------------------------------------------------
    'kpis', jsonb_build_object(
      'enrollments', (
        select count(*) from enrollment e
         where e.created_at >= v_from and e.created_at < v_to
      ),
      'enrollmentAmount', (
        select coalesce(sum(e.amount), 0) from enrollment e
         where e.created_at >= v_from and e.created_at < v_to
      ),
      'funnelEnrollments', (
        select count(*) from enrollment e
         where e.acquired_via_funnel
           and e.created_at >= v_from and e.created_at < v_to
      ),
      'bookings', (
        select count(*) from booking b
         where b.created_at >= v_from and b.created_at < v_to
      ),
      'paidBookings', (
        select count(*) from booking b
         where b.status in ('payment_completed', 'confirmed')
           and b.created_at >= v_from and b.created_at < v_to
      ),
      'confirmedBookings', (
        select count(*) from booking b
         where b.status = 'confirmed'
           and b.created_at >= v_from and b.created_at < v_to
      ),
      'heldLessons', (
        select count(*) from "Schedule" s
         where s.booking_id is not null and s.status = 'pending_payment'
           and s.created_at >= v_from and s.created_at < v_to
      ),
      'tentativeLessons', (
        select count(*) from "Schedule" s
         where s.booking_id is not null and s.status = 'tentative'
           and s.created_at >= v_from and s.created_at < v_to
      ),
      'revenueTotal', (
        select coalesce(sum(p.amount), 0) from payment p
         where p.status = 'completed'
           and p.created_at >= v_from and p.created_at < v_to
      ),
      'revenueFunnel', (
        select coalesce(sum(p.amount), 0) from payment p
         where p.status = 'completed'
           and p.created_at >= v_from and p.created_at < v_to
           and (
             exists (select 1 from enrollment e
                      where e.payment_id = p.id and e.acquired_via_funnel)
             or exists (select 1 from "Schedule" sc
                         where sc.payment_id = p.id and sc.booking_id is not null)
           )
      ),
      'llApplications', (
        select count(*) from ll_applications a
         where a.created_at >= v_from and a.created_at < v_to
      ),
      'llFunnelApplications', (
        select count(*) from ll_applications a
         where a.acquired_via_funnel
           and a.created_at >= v_from and a.created_at < v_to
      )
    ),

    -- --- Source breakdown: classes xor RTO, funnel xor direct -------------
    'source_breakdown', coalesce((
      select jsonb_agg(jsonb_build_object(
               'bucket', bucket, 'source', source, 'count', cnt, 'amount', amt
             ) order by bucket, source)
        from (
          select
            case when e.case_type = 'classes_only' then 'classes' else 'rto' end as bucket,
            case when e.acquired_via_funnel then 'funnel' else 'direct' end as source,
            count(*) as cnt,
            coalesce(sum(e.amount), 0) as amt
          from enrollment e
          where e.created_at >= v_from and e.created_at < v_to
          group by 1, 2
        ) s
    ), '[]'::jsonb),

    -- --- Funnel conversion stages ----------------------------------------
    'booking_status', coalesce((
      select jsonb_agg(jsonb_build_object('status', status, 'count', cnt) order by cnt desc)
        from (
          select b.status, count(*) cnt from booking b
           where b.created_at >= v_from and b.created_at < v_to
           group by b.status
        ) s
    ), '[]'::jsonb),
    'lesson_status', coalesce((
      select jsonb_agg(jsonb_build_object(
               'status', status, 'lessons', lessons, 'bookings', bookings
             ) order by lessons desc)
        from (
          select s.status, count(*) lessons, count(distinct s.booking_id) bookings
            from "Schedule" s
           where s.booking_id is not null
             and s.created_at >= v_from and s.created_at < v_to
           group by s.status
        ) s
    ), '[]'::jsonb),

    -- --- Revenue ----------------------------------------------------------
    'revenue_by_month', coalesce((
      select jsonb_agg(jsonb_build_object('month', month, 'amount', amt, 'count', cnt) order by month)
        from (
          select to_char(date_trunc('month', p.created_at), 'YYYY-MM') as month,
                 coalesce(sum(p.amount), 0) amt, count(*) cnt
            from payment p
           where p.status = 'completed'
             and p.created_at >= v_from and p.created_at < v_to
           group by 1
        ) s
    ), '[]'::jsonb),
    'revenue_by_source', coalesce((
      select jsonb_agg(jsonb_build_object('source', source, 'amount', amt, 'count', cnt) order by source)
        from (
          select
            case when exists (select 1 from enrollment e
                               where e.payment_id = p.id and e.acquired_via_funnel)
                   or exists (select 1 from "Schedule" sc
                               where sc.payment_id = p.id and sc.booking_id is not null)
                 then 'funnel' else 'direct' end as source,
            coalesce(sum(p.amount), 0) amt, count(*) cnt
          from payment p
          where p.status = 'completed'
            and p.created_at >= v_from and p.created_at < v_to
          group by 1
        ) s
    ), '[]'::jsonb),
    'revenue_by_gateway', coalesce((
      select jsonb_agg(jsonb_build_object('gateway', gateway, 'amount', amt, 'count', cnt) order by amt desc)
        from (
          select coalesce(p.gateway, 'unknown') gateway,
                 coalesce(sum(p.amount), 0) amt, count(*) cnt
            from payment p
           where p.status = 'completed'
             and p.created_at >= v_from and p.created_at < v_to
           group by 1
        ) s
    ), '[]'::jsonb),
    'revenue_by_type', coalesce((
      select jsonb_agg(jsonb_build_object('type', ptype, 'amount', amt, 'count', cnt) order by amt desc)
        from (
          select p.payment_type::text ptype,
                 coalesce(sum(p.amount), 0) amt, count(*) cnt
            from payment p
           where p.status = 'completed'
             and p.created_at >= v_from and p.created_at < v_to
           group by 1
        ) s
    ), '[]'::jsonb),

    -- --- LL / RTO application pipeline -----------------------------------
    'll_by_status', coalesce((
      select jsonb_agg(jsonb_build_object('status', status, 'count', cnt, 'funnel', funnel) order by cnt desc)
        from (
          select a.status, count(*) cnt,
                 count(*) filter (where a.acquired_via_funnel) funnel
            from ll_applications a
           where a.created_at >= v_from and a.created_at < v_to
           group by a.status
        ) s
    ), '[]'::jsonb),
    'll_by_batch', coalesce((
      select jsonb_agg(jsonb_build_object('batch', batch, 'count', cnt) order by batch)
        from (
          select coalesce(a.batch_code, 'unset') batch, count(*) cnt
            from ll_applications a
           where a.created_at >= v_from and a.created_at < v_to
           group by 1
        ) s
    ), '[]'::jsonb),
    'll_by_source', coalesce((
      select jsonb_agg(jsonb_build_object('source', source, 'count', cnt) order by source)
        from (
          select case when a.acquired_via_funnel then 'funnel' else 'direct' end source,
                 count(*) cnt
            from ll_applications a
           where a.created_at >= v_from and a.created_at < v_to
           group by 1
        ) s
    ), '[]'::jsonb),

    -- --- Breakdowns: course + area ---------------------------------------
    'by_course', coalesce((
      select jsonb_agg(jsonb_build_object(
               'courseId', course_id, 'course', course, 'count', cnt, 'amount', amt
             ) order by cnt desc)
        from (
          select e.course_id, coalesce(c.name, 'Unknown') course,
                 count(*) cnt, coalesce(sum(e.amount), 0) amt
            from enrollment e
            left join "Courses" c on c.id = e.course_id
           where e.created_at >= v_from and e.created_at < v_to
           group by e.course_id, c.name
        ) s
    ), '[]'::jsonb),
    'by_area', coalesce((
      select jsonb_agg(jsonb_build_object('area', area, 'count', cnt, 'amount', amt) order by cnt desc)
        from (
          select coalesce(nullif(trim(l.area), ''), 'Unknown') area,
                 count(*) cnt, coalesce(sum(e.amount), 0) amt
            from enrollment e
            left join "Learner" l on l.id = e.learner_id
           where e.created_at >= v_from and e.created_at < v_to
           group by 1
           order by count(*) desc
           limit 30
        ) s
    ), '[]'::jsonb),

    -- --- Volume over time by case type (funnel bookings) -----------------
    'volume_over_time', coalesce((
      select jsonb_agg(jsonb_build_object('month', month, 'caseType', case_type, 'count', cnt)
                       order by month, case_type)
        from (
          select to_char(date_trunc('month', b.created_at), 'YYYY-MM') as month,
                 b.case_type, count(*) cnt
            from booking b
           where b.created_at >= v_from and b.created_at < v_to
           group by 1, 2
        ) s
    ), '[]'::jsonb)
  );

  return v_result;
end;
$$;

revoke all on function public.get_admin_analytics(timestamptz, timestamptz) from public, anon;
grant execute on function public.get_admin_analytics(timestamptz, timestamptz) to authenticated;
