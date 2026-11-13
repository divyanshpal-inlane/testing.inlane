import { Badge } from "@/components/ui/badge";
import {
  MATCH_BADGE_LABEL,
  type MatchBadge,
  matchBadges,
} from "@/lib/trainer-reallocation/instructor-label";
import type { ReplacementCandidate } from "@/lib/trainer-reallocation/types";

// Same look as the Reschedule Requests picker: green "Matching Radius", blue
// "Matching Area". Each badge appears at most once; see matchBadges().
const STYLE: Record<MatchBadge, string> = {
  area: "border-blue-200 bg-blue-50 text-blue-700",
  radius: "border-green-200 bg-green-50 text-green-700",
};

export default function InstructorMatchBadges({
  candidate,
}: {
  candidate: Pick<ReplacementCandidate, "inServiceArea" | "radiusKm">;
}) {
  return (
    <>
      {matchBadges(candidate).map((badge) => (
        <Badge
          key={badge}
          variant="outline"
          data-testid={`match-badge-${badge}`}
          className={`whitespace-nowrap ${STYLE[badge]}`}
        >
          {MATCH_BADGE_LABEL[badge]}
        </Badge>
      ))}
    </>
  );
}
