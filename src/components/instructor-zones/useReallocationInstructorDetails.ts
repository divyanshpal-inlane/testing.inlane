import { useQuery } from "@tanstack/react-query";

import { isActiveInstructor } from "@/lib/sales-dashboard/instructorStatus";
import { supabase } from "@/lib/supabaseClient";

export interface ReallocationInstructorDetails {
  id_instructor: string;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  radius: number | null;
  areas: string[];
  status: string | null;
  enabled: boolean | null;
  car_make: string | null;
  car_mode: string | null;
  unavailability: unknown;
}

export const isCurrentReplacementActive = (
  profile: ReallocationInstructorDetails | undefined,
) =>
  !!profile &&
  isActiveInstructor({
    status: profile.status?.trim().toLowerCase() ?? null,
    enabled: profile.enabled,
  });

// Display lookup for ONE ID already returned by the canonical matcher. This
// cannot add/reorder instructors or turn the legacy radius into eligibility.
export function useReallocationInstructorDetails(
  accountId: string | undefined,
  instructorId: string | undefined,
  enabled: boolean,
) {
  return useQuery({
    queryKey: [
      "trainer-reallocation-instructor-details",
      accountId,
      instructorId,
    ],
    enabled: enabled && !!accountId && !!instructorId,
    queryFn: async ({ signal }) => {
      const { data, error } = await supabase
        .from("Instructor")
        .select(
          "id_instructor,address,latitude,longitude,radius,areas,status,enabled,car_make,car_mode,unavailability",
        )
        .eq("id_instructor", instructorId!)
        .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(20000)]))
        .maybeSingle();
      if (error) throw error;
      if (!data || data.id_instructor !== instructorId)
        throw new Error(
          "Instructor details are no longer available. Refresh replacement options.",
        );
      const profile = data as unknown as ReallocationInstructorDetails;
      const numberOrNull = (value: unknown) =>
        value === null ||
        value === undefined ||
        value === "" ||
        !Number.isFinite(Number(value))
          ? null
          : Number(value);
      return {
        ...profile,
        latitude: numberOrNull(profile.latitude),
        longitude: numberOrNull(profile.longitude),
        radius: numberOrNull(profile.radius),
        areas: Array.isArray(profile.areas)
          ? profile.areas.filter(
              (area): area is string => typeof area === "string",
            )
          : [],
      };
    },
    staleTime: 0,
    placeholderData: undefined,
    retry: false,
    refetchInterval: 30000,
  });
}
