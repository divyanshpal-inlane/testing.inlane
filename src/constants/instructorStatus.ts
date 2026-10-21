// Canonical instructor statuses. Preserve the existing On Break booking
// semantics; coverage detection independently treats every non-active status
// as unavailable. Inactive/Suspended/Offboarded leave scheduling pickers.
export type InstructorStatus =
  | "active"
  | "on_break"
  | "inactive"
  | "suspended"
  | "offboarded";

export const INSTRUCTOR_STATUSES: {
  value: InstructorStatus;
  label: string;
  badgeClass: string;
  dotClass: string;
}[] = [
  {
    value: "active",
    label: "Active",
    badgeClass: "bg-green-100 text-green-700",
    dotClass: "bg-green-500",
  },
  {
    value: "on_break",
    label: "On Break",
    badgeClass: "bg-yellow-100 text-yellow-700",
    dotClass: "bg-yellow-400",
  },
  {
    value: "inactive",
    label: "Inactive",
    badgeClass: "bg-red-100 text-red-700",
    dotClass: "bg-red-500",
  },
  {
    value: "suspended",
    label: "Suspended",
    badgeClass: "bg-orange-100 text-orange-700",
    dotClass: "bg-orange-500",
  },
  {
    value: "offboarded",
    label: "Offboarded",
    badgeClass: "bg-slate-200 text-slate-700",
    dotClass: "bg-slate-500",
  },
];

export const instructorStatusMeta = (status: InstructorStatus) =>
  INSTRUCTOR_STATUSES.find((s) => s.value === status) ?? INSTRUCTOR_STATUSES[0];

// Resolve a status from an Instructor record, tolerating rows created before
// the status column existed (fall back to the enabled boolean).
export const resolveInstructorStatus = (record: {
  status?: string | null;
  enabled?: boolean | null;
}): InstructorStatus => {
  if (
    record.status === "active" ||
    record.status === "on_break" ||
    record.status === "inactive" ||
    record.status === "suspended" ||
    record.status === "offboarded"
  ) {
    return record.status;
  }
  return record.enabled === false ? "inactive" : "active";
};

export const instructorStatusToEnabled = (status: InstructorStatus) =>
  status === "active" || status === "on_break";

// Shared by detection and replacement search; never infer unavailability from
// an Active status alone. The enabled fallback supports pre-status records.
export const isInstructorUnavailableForCoverage = (
  record: Parameters<typeof resolveInstructorStatus>[0],
) => resolveInstructorStatus(record) !== "active";
