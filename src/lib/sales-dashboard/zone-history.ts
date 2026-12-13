import { supabase } from "@/lib/supabaseClient";
import type { Database } from "@/types/database.types";

import type { GeoPoint } from "./kml";
import {
  isZoneEntityType,
  isZoneHistoryAction,
  type ZoneActor,
  type ZoneEntityType,
  type ZoneHistoryAction,
  type ZoneHistoryEntry,
} from "./zone-history-format";

// Re-exported so callers (zones-db, the Zone Map) import the actor/entry types
// from one place. The types themselves live in the pure format module.
export type {
  ZoneActor,
  ZoneEntityType,
  ZoneHistoryAction,
  ZoneHistoryEntry,
} from "./zone-history-format";

type HistoryRow =
  Database["public"]["Tables"]["instructor_service_zone_history"]["Row"];

const TABLE = "instructor_service_zone_history";

const UNKNOWN_ACTOR: ZoneActor = {
  id: null,
  name: "Unknown user",
  role: "unknown",
};

/**
 * Resolve the acting admin/team member from the Supabase session, once per SPA
 * session.
 *
 * This is the fallback for write paths that do not already pass an actor
 * (onboarding, the instructor edit dialog). The Zone Map passes its actor
 * explicitly so its saves never wait on this lookup.
 */
let actorPromise: Promise<ZoneActor> | null = null;

export function clearZoneActorCache(): void {
  actorPromise = null;
}

function phoneVariants(phone: string): string[] {
  const digits = phone.replace(/\D/g, "");
  const ten = digits.replace(/^91/, "");
  return [phone, digits, ten, `+91${ten}`].filter(Boolean);
}

function matchesPhone(
  candidate: string | null | undefined,
  variants: string[],
): boolean {
  if (!candidate) return false;
  const d = candidate.replace(/\D/g, "");
  if (!d) return false;
  return variants.some((v) => {
    const vd = v.replace(/\D/g, "");
    return vd === d || vd.replace(/^91/, "") === d.replace(/^91/, "");
  });
}

async function resolveActor(): Promise<ZoneActor> {
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const phone = session?.user?.phone;
    if (!phone) return UNKNOWN_ACTOR;
    const variants = phoneVariants(phone);

    const { data: admins } = await supabase
      .from("Admin")
      .select("id,name,phone");
    const admin = (admins ?? []).find((a) => matchesPhone(a.phone, variants));
    if (admin) {
      return {
        id: `admin:${admin.id}`,
        name: admin.name || "Admin",
        role: "admin",
      };
    }

    // The `User` table predates the generated types (team members are normally
    // read through the get-current-user edge function), so this one read is a
    // narrow structural cast rather than a loosened client. RLS may reject it;
    // that simply degrades to "Unknown user".
    const userTable = supabase as unknown as {
      from: (table: string) => {
        select: (columns: string) => Promise<{ data: unknown }>;
      };
    };
    const { data: users } = await userTable
      .from("User")
      .select("id,name,phone");
    const rows = Array.isArray(users)
      ? (users as { id?: unknown; name?: unknown; phone?: unknown }[])
      : [];
    const user = rows.find((u) =>
      matchesPhone(typeof u.phone === "string" ? u.phone : null, variants),
    );
    if (user && typeof user.id === "string") {
      return {
        id: `user:${user.id}`,
        name: typeof user.name === "string" ? user.name : "Team member",
        role: "user",
      };
    }

    return UNKNOWN_ACTOR;
  } catch {
    return UNKNOWN_ACTOR;
  }
}

function actorIdentity(): Promise<ZoneActor> {
  if (!actorPromise) actorPromise = resolveActor();
  return actorPromise;
}

function toPoints(value: unknown): GeoPoint[] | null {
  if (!Array.isArray(value)) return null;
  const out: GeoPoint[] = [];
  for (const p of value as { lat?: unknown; lng?: unknown }[]) {
    const lat = Number(p?.lat);
    const lng = Number(p?.lng);
    if (
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      Math.abs(lat) <= 90 &&
      Math.abs(lng) <= 180
    ) {
      out.push({ lat, lng });
    }
  }
  return out.length ? out : null;
}

function toEntry(row: HistoryRow): ZoneHistoryEntry | null {
  if (!isZoneHistoryAction(row.action)) return null;
  return {
    id: row.id,
    zoneId: row.zone_id,
    instructorId: row.instructor_id,
    entityType: isZoneEntityType(row.entity_type)
      ? row.entity_type
      : "instructor_polygon",
    serviceAreaId: row.service_area_id,
    serviceAreaName: row.service_area_name,
    serviceAreaKind: row.service_area_kind,
    action: row.action,
    actorId: row.actor_id,
    actorName: row.actor_name || "Unknown user",
    actorRole: row.actor_role,
    source: row.source,
    note: row.note,
    changedAt: row.changed_at,
    vertexCount: row.vertex_count,
    previousVertexCount: row.previous_vertex_count,
    isRough: row.is_rough,
    previousIsRough: row.previous_is_rough,
    coordinates: toPoints(row.coordinates),
    previousCoordinates: toPoints(row.previous_coordinates),
  };
}

export interface ZoneHistoryWrite {
  zoneId?: string | null;
  entityType?: ZoneEntityType;
  instructorId?: string | null;
  serviceAreaId?: string | null;
  serviceAreaName?: string | null;
  serviceAreaKind?: string | null;
  action: ZoneHistoryAction;
  source?: string;
  actor?: ZoneActor;
  note?: string | null;
  coordinates?: GeoPoint[] | null;
  previousCoordinates?: GeoPoint[] | null;
  isRough?: boolean | null;
  previousIsRough?: boolean | null;
}

/**
 * Best-effort audit write.
 *
 * NEVER throws: the history table is a manual migration, so the frontend must
 * keep working (and the polygon save must succeed) when it has not been applied
 * yet. A failure is only surfaced as a developer warning.
 */
export async function recordZoneHistory(
  write: ZoneHistoryWrite,
): Promise<void> {
  try {
    const actor =
      write.actor && write.actor.name ? write.actor : await actorIdentity();
    const { error } = await supabase.from(TABLE).insert({
      zone_id: write.zoneId ?? null,
      entity_type: write.entityType ?? "instructor_polygon",
      instructor_id: write.instructorId ?? null,
      service_area_id: write.serviceAreaId ?? null,
      service_area_name: write.serviceAreaName ?? null,
      service_area_kind: write.serviceAreaKind ?? null,
      action: write.action,
      actor_id: actor.id,
      actor_name: actor.name || "Unknown user",
      actor_role: actor.role,
      source: write.source || "Zone Map",
      note: write.note ?? null,
      coordinates: (write.coordinates ?? null) as unknown as never,
      previous_coordinates: (write.previousCoordinates ??
        null) as unknown as never,
      vertex_count: write.coordinates ? write.coordinates.length : null,
      previous_vertex_count: write.previousCoordinates
        ? write.previousCoordinates.length
        : null,
      is_rough: write.isRough ?? null,
      previous_is_rough: write.previousIsRough ?? null,
    });
    if (error && import.meta.env.DEV) {
      console.warn(
        `[zone-history] could not record history (apply ` +
          `supabase/migrations/20261125_100000_create_instructor_service_zone_history.sql):`,
        error,
      );
    }
  } catch (err) {
    if (import.meta.env.DEV) {
      console.warn("[zone-history] history write skipped:", err);
    }
  }
}

export interface ZoneHistoryResult {
  entries: ZoneHistoryEntry[];
  available: boolean;
}

/** Latest N changes for one instructor, newest first. */
export async function fetchZoneHistory(
  instructorId: string,
  limit = 50,
): Promise<ZoneHistoryResult> {
  const { data, error } = await supabase
    .from(TABLE)
    .select("*")
    .eq("entity_type", "instructor_polygon")
    .eq("instructor_id", instructorId)
    .order("changed_at", { ascending: false })
    .limit(limit);
  if (error) {
    console.warn("[zone-history] history unavailable:", error.message);
    return { entries: [], available: false };
  }
  const entries = ((data ?? []) as HistoryRow[])
    .map(toEntry)
    .filter((e): e is ZoneHistoryEntry => e !== null);
  return { entries, available: true };
}

export interface ZoneHistoryFilters {
  instructorId?: string | null;
  entityType?: ZoneEntityType | null;
  action?: ZoneHistoryAction | null;
  /** ISO timestamp lower bound (inclusive). */
  from?: string | null;
  /** ISO timestamp upper bound (inclusive). */
  to?: string | null;
}

export interface ZoneHistoryPage extends ZoneHistoryResult {
  total: number;
  page: number;
  pageSize: number;
}

/** One page of the combined, all-instructor audit log, newest first. */
export async function fetchZoneHistoryPage(
  filters: ZoneHistoryFilters,
  page: number,
  pageSize = 20,
): Promise<ZoneHistoryPage> {
  const safePage = Math.max(0, page);
  let query = supabase.from(TABLE).select("*", { count: "exact" });

  if (filters.instructorId)
    query = query.eq("instructor_id", filters.instructorId);
  if (filters.entityType) query = query.eq("entity_type", filters.entityType);
  if (filters.action) query = query.eq("action", filters.action);
  if (filters.from) query = query.gte("changed_at", filters.from);
  if (filters.to) query = query.lte("changed_at", filters.to);

  const start = safePage * pageSize;
  const { data, error, count } = await query
    .order("changed_at", { ascending: false })
    .range(start, start + pageSize - 1);

  if (error) {
    console.warn("[zone-history] history unavailable:", error.message);
    return {
      entries: [],
      available: false,
      total: 0,
      page: safePage,
      pageSize,
    };
  }

  const entries = ((data ?? []) as HistoryRow[])
    .map(toEntry)
    .filter((e): e is ZoneHistoryEntry => e !== null);
  return {
    entries,
    available: true,
    total: count ?? entries.length,
    page: safePage,
    pageSize,
  };
}
