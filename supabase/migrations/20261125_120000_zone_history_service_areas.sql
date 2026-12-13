-- Extend the service-zone audit trail to cover COMPANY SERVICE AREAS
-- (service_area_zones — the white/grey layer edited by "Edit service area"),
-- not just instructor polygons.
--
-- One shared history table, distinguished by `entity_type`:
--   * instructor_polygon — instructor_service_zones  (instructor_id set)
--   * service_area       — service_area_zones        (service_area_id/name/kind)
--
-- `instructor_id` becomes nullable because a service area is not owned by an
-- instructor. Existing rows keep their value and default to instructor_polygon.
-- `service_area_id` deliberately has no FK so deleting an area keeps its audit
-- rows (same reason zone_id has none).

ALTER TABLE public.instructor_service_zone_history
  ADD COLUMN IF NOT EXISTS entity_type text NOT NULL DEFAULT 'instructor_polygon';

ALTER TABLE public.instructor_service_zone_history
  ADD COLUMN IF NOT EXISTS service_area_id uuid;

ALTER TABLE public.instructor_service_zone_history
  ADD COLUMN IF NOT EXISTS service_area_name text;

ALTER TABLE public.instructor_service_zone_history
  ADD COLUMN IF NOT EXISTS service_area_kind text;

ALTER TABLE public.instructor_service_zone_history
  ALTER COLUMN instructor_id DROP NOT NULL;

ALTER TABLE public.instructor_service_zone_history
  DROP CONSTRAINT IF EXISTS instructor_service_zone_history_entity_type_check;
ALTER TABLE public.instructor_service_zone_history
  ADD CONSTRAINT instructor_service_zone_history_entity_type_check
  CHECK (entity_type IN ('instructor_polygon', 'service_area'));

ALTER TABLE public.instructor_service_zone_history
  DROP CONSTRAINT IF EXISTS instructor_service_zone_history_service_area_kind_check;
ALTER TABLE public.instructor_service_zone_history
  ADD CONSTRAINT instructor_service_zone_history_service_area_kind_check
  CHECK (
    service_area_kind IS NULL
    OR service_area_kind IN ('serviceable', 'excluded')
  );

CREATE INDEX IF NOT EXISTS idx_instructor_zone_history_entity
  ON public.instructor_service_zone_history (entity_type, changed_at DESC);

COMMENT ON COLUMN public.instructor_service_zone_history.entity_type IS
  'instructor_polygon = instructor_service_zones; service_area = service_area_zones';
