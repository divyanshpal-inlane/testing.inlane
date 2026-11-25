-- Instructor service-zone change history (audit trail)
--
-- Why: every admin/ops user can edit any instructor's service-area polygon from
-- the Instructor Service Zones map (and from onboarding / the instructor edit
-- dialog). Ops asked to know WHEN and BY WHOM a polygon was created, reshaped,
-- promoted, demoted or deleted, both per instructor and across everyone.
--
-- Design notes:
--   * This is an APPEND-ONLY audit log. It is written by the browser (same anon
--     client + RLS model as instructor_service_zones), never updated or deleted
--     by the app. There are deliberately no UPDATE/DELETE policies.
--   * `zone_id` has NO foreign key: a deleted polygon must keep its history. The
--     column is informational only.
--   * `instructor_id` DOES reference Instructor ON DELETE CASCADE, because a
--     history row for a removed instructor has no meaning and would leak ids.
--   * Both the new and previous geometry are stored so an entry can be audited
--     ("6 -> 8 vertices") without replaying earlier rows. ~200 vertices max, so
--     a row is a few KB.
--   * Manual apply only (DDL). The frontend degrades gracefully when this table
--     is missing: writes still succeed and the UI shows "history not enabled".

DO $$
BEGIN
  IF to_regprocedure('public.is_admin_or_team_member()') IS NULL THEN
    RAISE EXCEPTION
      'Required helper public.is_admin_or_team_member() is missing. Apply 20260809_fix_kam_rls_policies.sql before this migration.';
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS public.instructor_service_zone_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Row id of instructor_service_zones at the time of the change. No FK on
  -- purpose: deleting a zone must not erase who changed it.
  zone_id uuid,

  instructor_id uuid NOT NULL
    REFERENCES public."Instructor"(id_instructor) ON DELETE CASCADE,

  action text NOT NULL
    CHECK (action IN ('created', 'updated', 'promoted', 'demoted', 'deleted')),

  -- Identity is app-resolved (Supabase auth phone -> Admin/User row). Kept as
  -- text because both admins ("admin:<uuid>") and team members ("user:<uuid>")
  -- can edit zones.
  actor_id text,
  actor_name text NOT NULL DEFAULT 'Unknown user',
  actor_role text NOT NULL DEFAULT 'unknown'
    CHECK (actor_role IN ('admin', 'user', 'system', 'unknown')),

  -- Which screen performed the write: "Zone Map", "Onboarding",
  -- "Instructor edit dialog", ...
  source text NOT NULL DEFAULT 'Zone Map',
  note text,

  -- Geometry snapshots. Stored closed (KML convention) like the source table.
  coordinates jsonb,
  previous_coordinates jsonb,
  vertex_count integer,
  previous_vertex_count integer,

  is_rough boolean,
  previous_is_rough boolean,

  changed_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.instructor_service_zone_history IS
  'Append-only audit trail for instructor service-area polygon changes.';

CREATE INDEX IF NOT EXISTS idx_instructor_zone_history_instructor
  ON public.instructor_service_zone_history (instructor_id, changed_at DESC);

CREATE INDEX IF NOT EXISTS idx_instructor_zone_history_changed_at
  ON public.instructor_service_zone_history (changed_at DESC);

-- RLS ---------------------------------------------------------------------
ALTER TABLE public.instructor_service_zone_history ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.instructor_service_zone_history FROM anon;
GRANT SELECT, INSERT ON public.instructor_service_zone_history TO authenticated;
GRANT ALL ON public.instructor_service_zone_history TO service_role;

DROP POLICY IF EXISTS "Admins and team members can view zone history"
  ON public.instructor_service_zone_history;
CREATE POLICY "Admins and team members can view zone history"
  ON public.instructor_service_zone_history
  FOR SELECT
  USING (public.is_admin_or_team_member());

DROP POLICY IF EXISTS "Admins and team members can record zone history"
  ON public.instructor_service_zone_history;
CREATE POLICY "Admins and team members can record zone history"
  ON public.instructor_service_zone_history
  FOR INSERT
  WITH CHECK (public.is_admin_or_team_member());
