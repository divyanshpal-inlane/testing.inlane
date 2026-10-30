CREATE FUNCTION public.get_game_analytics_overview(
  p_days integer DEFAULT 30,
  p_game_id text DEFAULT ''
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_result jsonb;
  v_start date;
BEGIN
  IF NOT public.game_analytics_has_permission('game_analytics') THEN
    RAISE EXCEPTION 'Game Analytics permission required' USING ERRCODE = '42501';
  END IF;
  IF p_days IS NULL OR p_days NOT IN (0, 7, 30, 90)
    OR p_game_id IS NULL OR p_game_id NOT IN ('', 'master-the-roads', 'crush-it', 'hazard-hero', 'speed-test') THEN
    RAISE EXCEPTION 'Invalid overview filters';
  END IF;

  v_start := CASE WHEN p_days = 0 THEN NULL ELSE current_date - (p_days - 1) END;
  WITH filtered AS MATERIALIZED (
    SELECT learner_id, game_id, opened_at, opened_at::date AS day
    FROM public.game_launch_events
    WHERE (v_start IS NULL OR opened_at >= v_start::timestamptz)
      AND opened_at < (current_date + 1)::timestamptz
      AND (p_game_id = '' OR game_id = p_game_id)
  ), by_game AS (
    SELECT game_id, count(*) AS launches, count(DISTINCT learner_id) AS learners
    FROM filtered GROUP BY game_id
  ), by_day AS (
    SELECT day, count(*) AS launches, count(DISTINCT learner_id) AS learners
    FROM filtered GROUP BY day
  ), repeat_visitors AS (
    SELECT count(*) AS learners FROM (
      SELECT learner_id FROM filtered GROUP BY learner_id HAVING count(DISTINCT day) > 1
    ) r
  ), day_series AS (
    SELECT (current_date - day_offset)::date AS day
    FROM generate_series(0, CASE WHEN p_days = 0 THEN 29 ELSE least(p_days, 90) - 1 END) AS days(day_offset)
  )
  SELECT jsonb_build_object(
    'total_launches', (SELECT count(*) FROM filtered),
    'unique_learners', (SELECT count(DISTINCT learner_id) FROM filtered),
    'returning_learners', (SELECT learners FROM repeat_visitors),
    'games', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'game_id', g.game_id, 'launches', coalesce(b.launches, 0), 'learners', coalesce(b.learners, 0)
    ) ORDER BY coalesce(b.launches, 0) DESC, g.game_id)
      FROM (VALUES ('master-the-roads'), ('crush-it'), ('hazard-hero'), ('speed-test')) g(game_id)
      LEFT JOIN by_game b USING (game_id)), '[]'::jsonb),
    'daily', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'day', d.day, 'launches', coalesce(b.launches, 0), 'learners', coalesce(b.learners, 0)
    ) ORDER BY d.day) FROM day_series d LEFT JOIN by_day b USING (day)), '[]'::jsonb),
    'tracking_since', (SELECT tracking_since FROM public.game_analytics_settings WHERE singleton)
  ) INTO v_result;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.get_game_analytics_overview(integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_game_analytics_overview(integer, text) TO authenticated;
