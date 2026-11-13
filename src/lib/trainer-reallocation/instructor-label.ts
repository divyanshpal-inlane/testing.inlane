// Display rules for one instructor in the Trainer Reallocation picker. They
// mirror the Reschedule Requests picker: "Name (areas)", the matching badges,
// then the distance. Presentation only: the badges never authorise or block an
// assignment, and the underlying match data stays on the candidate.
import type { ReplacementCandidate } from "./types";

export type MatchBadge = "area" | "radius";

export const MATCH_BADGE_LABEL: Record<MatchBadge, string> = {
  area: "Matching Area",
  radius: "Matching Radius",
};

// Each distinct badge appears at most once, always in the same order (Area, then
// Radius), exactly as in Reschedule Requests where one instructor can carry
// both:
//  - Matching Area: the pickup is inside this instructor's verified service-area
//    polygon.
//  - Matching Radius: the instructor's base is within the 3, 5 or 8 km proximity
//    search. Which stage it was is kept in `radiusKm`; it is not repeated.
// An instructor with neither (outside every polygon and beyond 8 km, or with no
// known location) gets no badge: just the name and the distance.
export function matchBadges(
  candidate: Pick<ReplacementCandidate, "inServiceArea" | "radiusKm">,
): MatchBadge[] {
  return [
    ...(candidate.inServiceArea === true ? (["area"] as const) : []),
    ...(candidate.radiusKm != null ? (["radius"] as const) : []),
  ];
}

const MAX_FALLBACK_LOCATION = 40;
// "Name (area, area)". With no recorded areas the registered address is used
// (shortened) so the location is still shown where one exists.
export function instructorLabel(
  candidate: Pick<ReplacementCandidate, "name" | "areas" | "address">,
): string {
  const areas = [
    ...new Set(
      (candidate.areas ?? []).map((area) => area.trim()).filter(Boolean),
    ),
  ];
  const address = candidate.address?.trim() ?? "";
  const location = areas.length
    ? areas.join(", ")
    : address.length > MAX_FALLBACK_LOCATION
      ? `${address.slice(0, MAX_FALLBACK_LOCATION - 1).trimEnd()}…`
      : address;
  return location ? `${candidate.name} (${location})` : candidate.name;
}

export const distanceLabel = (
  candidate: Pick<ReplacementCandidate, "distanceKm">,
): string =>
  candidate.distanceKm === null || candidate.distanceKm === undefined
    ? "Distance not recorded"
    : `${candidate.distanceKm.toFixed(1)} km`;

// Listed does not mean assignable: a broad search also lists instructors with
// no valid interval right now.
export const canBeAssigned = (candidate: Pick<ReplacementCandidate, "slots">) =>
  candidate.slots.length > 0;
