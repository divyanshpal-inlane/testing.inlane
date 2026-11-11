CREATE INDEX learning_sessions_started_at_report
  ON public.learning_sessions (started_at DESC);

CREATE FUNCTION public.get_learning_analytics_overview(
  p_days integer DEFAULT 30,
  p_course_id uuid DEFAULT NULL,
  p_lesson_number integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_result jsonb;
  v_start date;
  v_trend_start date;
BEGIN
  IF NOT public.game_analytics_has_permission('game_analytics') THEN
    RAISE EXCEPTION 'Game Analytics permission required' USING ERRCODE = '42501';
  END IF;
  IF p_days IS NULL OR p_days NOT IN (0, 7, 30, 90)
    OR (p_lesson_number IS NOT NULL AND p_lesson_number < 1) THEN
    RAISE EXCEPTION 'Invalid learning analytics range';
  END IF;

  SELECT CASE WHEN p_days = 0 THEN tracking_since::date
              ELSE current_date - (p_days - 1) END,
         CASE WHEN p_days = 0 THEN greatest(current_date - 29, tracking_since::date)
              ELSE current_date - (p_days - 1) END
    INTO v_start, v_trend_start
    FROM public.learning_analytics_settings WHERE singleton;

  WITH filtered_sessions AS MATERIALIZED (
    SELECT s.learner_id, s.course_id, s.lesson_number, s.content_id,
      c.course_title, c.title, c.kind, s.started_at::date AS day, s.completed,
      s.correct, s.wrong, s.timeouts, s.first_correct, s.first_total,
      s.coverage,
      coalesce((s.snapshot->>'active_ms')::numeric, 0) AS active_ms,
      coalesce((s.snapshot->>'plays')::integer, 0) AS plays,
      coalesce((s.snapshot->>'pauses')::integer, 0) AS pauses,
      coalesce((s.snapshot->>'seeks')::integer, 0) AS seeks,
      coalesce((s.snapshot->>'errors')::integer, 0) AS errors
    FROM public.learning_sessions s
    JOIN public.learning_content c USING (course_id, lesson_number, content_id)
    WHERE s.started_at >= v_start::timestamptz
      AND (p_course_id IS NULL OR s.course_id = p_course_id)
      AND (p_lesson_number IS NULL OR s.lesson_number = p_lesson_number)
  ), daily AS (
    SELECT d.day::date AS day,
      count(*) FILTER (WHERE f.kind = 'video') AS video_sessions,
      count(*) FILTER (WHERE f.kind = 'quiz') AS quiz_sessions,
      count(DISTINCT f.learner_id) AS learners
    FROM generate_series(v_trend_start, current_date, interval '1 day') d(day)
    LEFT JOIN filtered_sessions f ON f.day = d.day::date
    GROUP BY d.day
  ), content AS (
    SELECT course_id, course_title, lesson_number, content_id, title, kind, count(*) AS sessions,
      count(DISTINCT learner_id) AS learners
    FROM filtered_sessions
    GROUP BY course_id, course_title, lesson_number, content_id, title, kind
    ORDER BY count(*) DESC, title
    LIMIT 8
  ), enrolled_content AS (
    SELECT DISTINCT e.learner_id, c.course_id, c.lesson_number,
      c.content_id, c.kind
    FROM public.enrollment e
    JOIN public.learning_content c USING (course_id)
    WHERE c.active
      AND (p_course_id IS NULL OR c.course_id = p_course_id)
      AND (p_lesson_number IS NULL OR c.lesson_number = p_lesson_number)
  ), content_progress AS (
    SELECT kind, count(*) AS assigned,
      count(*) FILTER (WHERE
        (kind = 'video' AND public.learning_video_coverage(
          learner_id, course_id, lesson_number, content_id
        ) >= 0.9)
        OR (kind = 'quiz' AND EXISTS (
          SELECT 1 FROM public.learning_sessions s
          WHERE s.learner_id = enrolled_content.learner_id
            AND s.course_id = enrolled_content.course_id
            AND s.lesson_number = enrolled_content.lesson_number
            AND s.content_id = enrolled_content.content_id
            AND s.completed
        ))
      ) AS completed
    FROM enrolled_content
    GROUP BY kind
  ), summary AS (
    SELECT count(*) AS total_sessions,
      count(DISTINCT learner_id) AS active_learners,
      count(*) FILTER (WHERE kind = 'video') AS video_sessions,
      count(*) FILTER (WHERE kind = 'quiz') AS quiz_sessions,
      count(*) FILTER (WHERE completed) AS completed_sessions,
      coalesce(sum(active_ms), 0) AS active_ms,
      coalesce(sum(plays) FILTER (WHERE kind = 'video'), 0) AS video_plays,
      coalesce(sum(pauses) FILTER (WHERE kind = 'video'), 0) AS video_pauses,
      coalesce(sum(seeks) FILTER (WHERE kind = 'video'), 0) AS video_seeks,
      coalesce(sum(errors) FILTER (WHERE kind = 'video'), 0) AS video_errors,
      coalesce(sum(first_correct) FILTER (WHERE kind = 'quiz'), 0) AS first_correct,
      coalesce(sum(first_total) FILTER (WHERE kind = 'quiz'), 0) AS first_total,
      coalesce(avg(coverage) FILTER (WHERE kind = 'video'), 0) AS avg_video_coverage,
      coalesce(sum(correct), 0) AS correct,
      coalesce(sum(wrong), 0) AS wrong,
      coalesce(sum(timeouts), 0) AS timeouts
    FROM filtered_sessions
  )
  SELECT jsonb_build_object(
    'total_sessions', summary.total_sessions,
    'active_learners', summary.active_learners,
    'video_sessions', summary.video_sessions,
    'quiz_sessions', summary.quiz_sessions,
    'completed_sessions', summary.completed_sessions,
    'active_ms', summary.active_ms,
    'video_plays', summary.video_plays,
    'video_pauses', summary.video_pauses,
    'video_seeks', summary.video_seeks,
    'video_errors', summary.video_errors,
    'first_correct', summary.first_correct,
    'first_total', summary.first_total,
    'avg_video_coverage', summary.avg_video_coverage,
    'assigned_videos', coalesce((SELECT assigned FROM content_progress WHERE kind = 'video'), 0),
    'completed_videos', coalesce((SELECT completed FROM content_progress WHERE kind = 'video'), 0),
    'assigned_quizzes', coalesce((SELECT assigned FROM content_progress WHERE kind = 'quiz'), 0),
    'completed_quizzes', coalesce((SELECT completed FROM content_progress WHERE kind = 'quiz'), 0),
    'correct', summary.correct,
    'wrong', summary.wrong,
    'timeouts', summary.timeouts,
    'daily', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'day', to_char(day, 'YYYY-MM-DD'),
        'video_sessions', video_sessions,
        'quiz_sessions', quiz_sessions,
        'learners', learners
      ) ORDER BY day) FROM daily
    ), '[]'::jsonb),
    'content', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'content_id', content_id,
        'course_id', course_id,
        'course_title', course_title,
        'lesson_number', lesson_number,
        'title', title,
        'kind', kind,
        'sessions', sessions,
        'learners', learners
      ) ORDER BY sessions DESC, title) FROM content
    ), '[]'::jsonb),
    'tracking_since', (SELECT tracking_since FROM public.learning_analytics_settings WHERE singleton)
  ) INTO v_result FROM summary;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_learning_analytics_overview(integer, uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_learning_analytics_overview(integer, uuid, integer) TO authenticated;
