-- Schedule Management: fix the existing paginated learner RPC, not its data.
-- RETURNS TABLE fields are PL/pgSQL variables: unqualified phone,
-- instructor_ids, completed_count and total_lessons were ambiguous (42702).
-- Quote the case-sensitive Learner."DL_test_date" source column, retaining
-- the existing lowercase RPC output name. Coordinate transport declares float8.
-- Preserve the signature, admin-only authorization, grants and enrollment /
-- completion rules. CREATE OR REPLACE also preserves existing function ACLs.

BEGIN;

CREATE OR REPLACE FUNCTION public.get_active_learners_paginated(
  page_offset INT DEFAULT 0,
  page_size INT DEFAULT 20,
  search_term TEXT DEFAULT NULL,
  instructor_filter UUID DEFAULT NULL,
  tab_filter TEXT DEFAULT 'active'
)
RETURNS TABLE (
  id UUID,
  name TEXT,
  email TEXT,
  phone TEXT,
  created_at TIMESTAMPTZ,
  area TEXT,
  pick_up_location TEXT,
  address_lat DOUBLE PRECISION,
  address_lng DOUBLE PRECISION,
  preferred_start_date DATE,
  preferred_completion_days INT,
  prefers_two_hour_classes BOOLEAN,
  two_hour_days TEXT,
  DL_test_date DATE,
  is_demo BOOLEAN,
  total_lessons INT,
  completed_count INT,
  has_topup_pending BOOLEAN,
  instructor_ids UUID[],
  total_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public."Admin" AS a
    WHERE a.phone = auth.jwt() ->> 'phone'
  ) THEN
    RAISE EXCEPTION 'Access denied: admin role required'
      USING ERRCODE = '42501';
  END IF;

  IF page_offset IS NULL OR page_offset < 0 THEN
    RAISE EXCEPTION 'page_offset must be >= 0, got %', page_offset;
  END IF;
  IF page_size IS NULL OR page_size < 1 OR page_size > 100 THEN
    RAISE EXCEPTION 'page_size must be between 1 and 100, got %', page_size;
  END IF;

  RETURN QUERY
  WITH enrollment_stats AS (
    SELECT e.learner_id,
      BOOL_OR((e.progress->>'type') = 'demo') AS is_demo,
      MAX(COALESCE(c.total_lessons, c.duration,
        (e.progress->>'total_hours')::INT, 10))::INT AS total_lessons
    FROM public.enrollment AS e
    LEFT JOIN public."Courses" AS c ON c.id = e.course_id
    WHERE e.status = 'active'
    GROUP BY e.learner_id
  ),
  schedule_stats AS (
    SELECT s.learner_id,
      COUNT(*) FILTER (WHERE s.status = 'completed')::INT AS completed_count,
      BOOL_OR(s.status = 'pending_payment') AS has_topup_pending,
      ARRAY_AGG(DISTINCT s.instructor_id)
        FILTER (WHERE s.instructor_id IS NOT NULL) AS instructor_ids
    FROM public."Schedule" AS s
    GROUP BY s.learner_id
  ),
  learner_stats AS (
    SELECT l.id, l.name, l.email, l.phone, l.created_at, l.area,
      l.pick_up_location,
      l.address_lat::DOUBLE PRECISION AS address_lat,
      l.address_lng::DOUBLE PRECISION AS address_lng,
      l.preferred_start_date, l.preferred_completion_days,
      l.prefers_two_hour_classes, l.two_hour_days, l."DL_test_date" AS dl_test_date,
      e.is_demo, e.total_lessons,
      COALESCE(s.completed_count, 0) AS completed_count,
      COALESCE(s.has_topup_pending, false) AS has_topup_pending,
      COALESCE(s.instructor_ids, ARRAY[]::UUID[]) AS instructor_ids
    FROM public."Learner" AS l
    INNER JOIN enrollment_stats AS e ON e.learner_id = l.id
    LEFT JOIN schedule_stats AS s ON s.learner_id = l.id
    WHERE search_term IS NULL
      OR l.name ILIKE '%' || search_term || '%'
      OR l.email ILIKE '%' || search_term || '%'
      OR l.phone LIKE '%' || search_term || '%'
  ),
  filtered_learners AS (
    SELECT ls.* FROM learner_stats AS ls
    WHERE (instructor_filter IS NULL OR instructor_filter = ANY(ls.instructor_ids))
      AND (tab_filter = 'all'
        OR (tab_filter = 'active' AND ls.completed_count < ls.total_lessons)
        OR (tab_filter = 'completed' AND ls.completed_count >= ls.total_lessons))
  )
  SELECT fl.id, fl.name, fl.email, fl.phone, fl.created_at, fl.area,
    fl.pick_up_location, fl.address_lat, fl.address_lng,
    fl.preferred_start_date, fl.preferred_completion_days,
    fl.prefers_two_hour_classes, fl.two_hour_days, fl.DL_test_date,
    fl.is_demo, fl.total_lessons, fl.completed_count, fl.has_topup_pending,
    fl.instructor_ids,
    (SELECT COUNT(*) FROM filtered_learners) AS total_count
  FROM filtered_learners AS fl
  ORDER BY fl.created_at DESC, fl.id DESC
  LIMIT page_size OFFSET page_offset;
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
