import { LearnerAvatar } from "@/components/scheduling/LearnerCustomerDetails";

type Chip = { label: string; className: string };
const PENDING: Chip["className"] =
  "border-amber-200 bg-amber-50 text-amber-800";
const NONE: Chip["className"] = "border-red-200 bg-red-50 text-red-700";
const DONE: Chip["className"] = "border-green-200 bg-green-50 text-green-700";
const UNKNOWN: Chip["className"] = "border-gray-200 bg-gray-50 text-gray-700";

// Read-only overview card. It deliberately has no button that opens the
// instructor selection, a schedule or a reallocation: Operations works the
// learner from Reallocation Pending / No Replacement Found.
export default function AffectedOverviewRow({
  learnerId,
  name,
  area,
  trainerName,
  instructorId,
  classCount,
  nextClass,
  pendingCount,
  noReplacementCount,
  unverifiedCount,
  checking,
  reallocated,
  onOpenProfile,
}: {
  learnerId: string;
  name: string;
  area: string | null;
  trainerName: string;
  instructorId: string;
  classCount: number;
  nextClass: string | null;
  pendingCount: number;
  noReplacementCount: number;
  unverifiedCount: number;
  checking: boolean;
  reallocated: boolean;
  onOpenProfile: (learnerId: string) => void;
}) {
  const chips: (Chip & { id: string })[] = [];
  if (reallocated)
    chips.push({ id: "reallocated", label: "Reallocated", className: DONE });
  else {
    if (pendingCount > 0)
      chips.push({
        id: "pending",
        label: `Reallocation Pending (${pendingCount})`,
        className: PENDING,
      });
    if (noReplacementCount > 0)
      chips.push({
        id: "no_replacement",
        label: `No Replacement Found (${noReplacementCount})`,
        className: NONE,
      });
    if (unverifiedCount > 0)
      chips.push({
        id: "unverified",
        label: checking
          ? `Checking replacement options (${unverifiedCount})`
          : `Not verified (${unverifiedCount})`,
        className: UNKNOWN,
      });
  }
  return (
    <div
      data-testid="trainer-learner-row"
      data-instructor-id={instructorId}
      data-learner-id={learnerId}
      title={`Current trainer: ${trainerName}`}
      className="mb-2 rounded-lg border px-3 py-2"
    >
      <div className="flex items-start gap-3">
        <button
          type="button"
          data-testid="trainer-learner-profile"
          aria-label={`View customer details for ${name}`}
          title="View customer details"
          className="mt-0.5 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          onClick={() => onOpenProfile(learnerId)}
        >
          <LearnerAvatar name={name} />
        </button>
        <div className="min-w-0 flex-1 space-y-1">
          <p
            data-testid="trainer-learner-name"
            className="truncate font-medium"
          >
            {name}
          </p>
          <p
            data-testid="trainer-learner-area"
            className="truncate text-sm text-muted-foreground"
          >
            {area}
          </p>
          <dl className="grid gap-x-4 gap-y-0.5 text-xs text-muted-foreground sm:grid-cols-2">
            <div className="flex gap-1">
              <dt>Current trainer:</dt>
              <dd
                data-testid="trainer-current-name"
                className="truncate font-medium text-foreground"
              >
                {trainerName}
              </dd>
            </div>
            <div className="flex gap-1">
              <dt>Affected classes:</dt>
              <dd
                data-testid="trainer-class-count"
                className="font-medium text-foreground"
              >
                {classCount}
              </dd>
            </div>
            {nextClass && (
              <div className="flex gap-1 sm:col-span-2">
                <dt>Next class:</dt>
                <dd className="font-medium text-foreground">{nextClass}</dd>
              </div>
            )}
          </dl>
          {chips.length > 0 && (
            <div
              data-testid="trainer-learner-classification"
              className="flex flex-wrap gap-1.5 pt-1"
            >
              {chips.map((chip) => (
                <span
                  key={chip.id}
                  data-testid={`classification-${chip.id}`}
                  className={`rounded-full border px-2 py-0.5 text-xs font-medium ${chip.className}`}
                >
                  {chip.label}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
