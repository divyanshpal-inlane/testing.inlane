import { useQuery } from "@tanstack/react-query";

import {
  type InstructorStatus,
  resolveInstructorStatus,
} from "@/constants/instructorStatus";
import { isCompanyInstructor } from "@/lib/sales-dashboard/company-instructors";
import { supabase } from "@/lib/supabaseClient";

import type { ZoneCoordinate } from "./types";

/**
 * Coerces a legacy `Instructor.latitude/longitude` pair into a coordinate.
 *
 * Returns null unless BOTH values are finite numbers inside valid lat/lng
 * ranges. These columns predate validation, so a single bad row would
 * otherwise throw inside the Maps API rather than being skipped.
 */
export function toZoneCoordinate(
  lat: unknown,
  lng: unknown,
): ZoneCoordinate | null {
  if (typeof lat !== "number" || typeof lng !== "number") return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

interface RosterRow {
  id_instructor: string;
  name: string;
  latitude: unknown;
  longitude: unknown;
  status: unknown;
  enabled: unknown;
}

export interface InstructorRosterEntry {
  id: string;
  name: string;
  company: boolean;
  status: InstructorStatus;
  lat: number | null;
  lng: number | null;
}

/**
 * The instructor roster shared by the Instructor Zone Map and Schedule
 * Management's Trainer Reallocation tab.
 *
 * Every instructor is listed whatever their status. The canonical status comes
 * from `resolveInstructorStatus` (`status`, falling back to the legacy
 * `enabled` flag for rows written before the status column existed), so every
 * screen groups instructors the same way.
 *
 * Deliberately not selecting `is_company_instructor`: until its migration is
 * applied PostgREST rejects the whole select. The name list in
 * company-instructors.ts covers the pre-migration case.
 *
 * latitude/longitude are the instructor's RESIDENCE, a marker only. They are
 * never used to derive a service area or decide serviceability.
 */
export function useInstructorRoster() {
  return useQuery({
    queryKey: ["instructor-zone-roster"],
    refetchInterval: 20000,
    queryFn: async (): Promise<InstructorRosterEntry[]> => {
      const { data, error } = await supabase
        .from("Instructor")
        .select("id_instructor, name, latitude, longitude, status, enabled");
      if (error) throw error;
      return (data ?? [])
        .map((r) => r as unknown as RosterRow)
        .filter((r) => typeof r.id_instructor === "string")
        .map((r) => ({
          r,
          status: resolveInstructorStatus({
            status: typeof r.status === "string" ? r.status : null,
            enabled: typeof r.enabled === "boolean" ? r.enabled : null,
          }),
          point: toZoneCoordinate(r.latitude, r.longitude),
        }))
        .map(({ r, status, point }) => ({
          id: r.id_instructor,
          name: (r.name ?? "").trim() || "Unnamed",
          company: isCompanyInstructor(r.name),
          status,
          lat: point?.lat ?? null,
          lng: point?.lng ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
  });
}
