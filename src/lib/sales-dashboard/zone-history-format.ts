import type { GeoPoint } from "./kml";

/**
 * Pure types + presentation helpers for the service-zone audit trail.
 *
 * Deliberately free of Supabase imports so the logic can be unit-tested with
 * `node --test` (see tests/zone-history.test.mjs). The DB access lives in
 * ./zone-history.ts.
 */

export type ZoneHistoryAction =
  | "created"
  | "updated"
  | "promoted"
  | "demoted"
  | "deleted";

export const HISTORY_ACTIONS: readonly ZoneHistoryAction[] = [
  "created",
  "updated",
  "promoted",
  "demoted",
  "deleted",
];

export type ZoneActorRole = "admin" | "user" | "system" | "unknown";

/**
 * What the audit row is about:
 *  - instructor_polygon: `instructor_service_zones` (per-instructor coverage)
 *  - service_area: `service_area_zones` (the company white/grey layer)
 */
export type ZoneEntityType = "instructor_polygon" | "service_area";

export const ZONE_ENTITY_TYPES: readonly ZoneEntityType[] = [
  "instructor_polygon",
  "service_area",
];

export const ZONE_ENTITY_LABEL: Record<ZoneEntityType, string> = {
  instructor_polygon: "Instructor area",
  service_area: "Service area",
};

export function isZoneEntityType(value: unknown): value is ZoneEntityType {
  return (
    typeof value === "string" &&
    (ZONE_ENTITY_TYPES as readonly string[]).includes(value)
  );
}

/** Never trust the column when rendering an older row. */
export function entityTypeLabel(value: string): string {
  return value === "service_area" ? "Service area" : "Instructor area";
}

export interface ZoneActor {
  /** `admin:<uuid>` / `user:<uuid>` / null when it could not be resolved. */
  id: string | null;
  name: string;
  role: ZoneActorRole;
}

export interface ZoneHistoryEntry {
  id: string;
  zoneId: string | null;
  instructorId: string | null;
  entityType: ZoneEntityType;
  serviceAreaId: string | null;
  serviceAreaName: string | null;
  serviceAreaKind: string | null;
  action: ZoneHistoryAction;
  actorId: string | null;
  actorName: string;
  actorRole: string;
  source: string;
  note: string | null;
  changedAt: string;
  vertexCount: number | null;
  previousVertexCount: number | null;
  isRough: boolean | null;
  previousIsRough: boolean | null;
  coordinates: GeoPoint[] | null;
  previousCoordinates: GeoPoint[] | null;
}

export const HISTORY_ACTION_LABEL: Record<ZoneHistoryAction, string> = {
  created: "Created",
  updated: "Reshaped",
  promoted: "Promoted",
  demoted: "Demoted",
  deleted: "Deleted",
};

/** Tailwind classes for the action chip, shared by both history views. */
export const HISTORY_ACTION_BADGE: Record<ZoneHistoryAction, string> = {
  created: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700",
  updated: "border-sky-500/40 bg-sky-500/10 text-sky-700",
  promoted: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700",
  demoted: "border-amber-500/40 bg-amber-500/10 text-amber-700",
  deleted: "border-rose-500/40 bg-rose-500/10 text-rose-700",
};

export function isZoneHistoryAction(
  value: unknown,
): value is ZoneHistoryAction {
  return (
    typeof value === "string" &&
    (HISTORY_ACTIONS as readonly string[]).includes(value)
  );
}

export function actorRoleLabel(role: string): string {
  switch (role) {
    case "admin":
      return "Admin";
    case "user":
      return "Team member";
    case "system":
      return "System";
    default:
      return "Unknown";
  }
}

/**
 * "6 -> 8 vertices" / "8 vertices" / "8 vertices deleted" / "—".
 *
 * Created rows have no previous count, deleted rows no new count, and a pure
 * flag flip (promote/demote) leaves both counts equal.
 */
export function formatVertexChange(entry: {
  previousVertexCount: number | null;
  vertexCount: number | null;
}): string {
  const prev = entry.previousVertexCount;
  const next = entry.vertexCount;
  if (prev == null && next == null) return "—";
  if (prev == null) return next == null ? "—" : `${next} vertices`;
  if (next == null) return `${prev} vertices deleted`;
  if (prev === next) return `${prev} vertices`;
  return `${prev} → ${next} vertices`;
}

/** "Rough" / "Verified" / "Rough -> Verified" (empty when unknown). */
export function formatRoughChange(entry: {
  previousIsRough: boolean | null;
  isRough: boolean | null;
}): string {
  const prev = entry.previousIsRough;
  const next = entry.isRough;
  const label = (v: boolean) => (v ? "Rough" : "Verified");
  if (prev == null && next == null) return "";
  if (prev == null) return next == null ? "" : label(next);
  if (next == null) return label(prev);
  if (prev === next) return label(next);
  return `${label(prev)} → ${label(next)}`;
}

/** One-line audit sentence used by the combined table and the compact list. */
export function describeHistoryEntry(entry: ZoneHistoryEntry): string {
  const parts: string[] = [];
  const vertex = formatVertexChange(entry);
  if (vertex !== "—") parts.push(vertex);
  const rough = formatRoughChange(entry);
  if (rough) parts.push(rough);
  parts.push(entityTypeLabel(entry.entityType));
  return parts.length ? parts.join(" · ") : "—";
}

/** `12.9716, 77.5946` with a sensible precision for audit tooltips. */
export function formatPoint(point: GeoPoint | null | undefined): string {
  if (!point) return "";
  return `${point.lat.toFixed(4)}, ${point.lng.toFixed(4)}`;
}
