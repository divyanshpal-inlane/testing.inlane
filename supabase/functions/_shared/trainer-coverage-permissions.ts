// Read the existing Admin/admin_permissions (and existing team-member) model.
// No new roles, grants, permission tables, or client-supplied identity.
import type {
  SupabaseClient,
  User,
} from "https://esm.sh/@supabase/supabase-js@2.47.10?target=denonext&bundle";

export const TRAINER_COVERAGE_PERMISSIONS = [
  "trainer_coverage_view",
  "trainer_coverage_reassign",
  "trainer_coverage_escalations",
  "trainer_coverage_config",
] as const;
export type TrainerCoveragePermission =
  (typeof TRAINER_COVERAGE_PERMISSIONS)[number];
const phone10 = (value: unknown) => {
  const digits = typeof value === "string" ? value.replace(/\D/g, "") : "";
  return digits.length >= 10 ? digits.slice(-10) : null;
};

export async function trainerCoveragePermissions(
  service: SupabaseClient,
  user: Pick<User, "id" | "phone">,
): Promise<Set<string>> {
  const { data: rows, error } = await service
    .from("Admin")
    .select("id,phone,is_super_admin");
  if (error) throw error;
  const phone = phone10(user.phone);
  const admins = (rows ?? []).filter(
    (row: { id: string; phone: string | null }) =>
      row.id === user.id || (phone !== null && phone10(row.phone) === phone),
  );
  // Existing super-admin bypass is never overridden by a secondary team row.
  if (
    admins.some(
      (row: { is_super_admin: boolean }) => row.is_super_admin === true,
    )
  )
    return new Set(TRAINER_COVERAGE_PERMISSIONS);
  if (admins.length > 1) throw new Error("Ambiguous permission identity");
  let subject = admins[0]?.id as string | undefined;
  let team = false;
  if (phone) {
    const variants = [
      ...new Set([
        user.phone!,
        user.phone!.replace(/\D/g, ""),
        phone,
        `91${phone}`,
        `+91${phone}`,
      ]),
    ];
    const { data: members, error: memberError } = await service
      .from("User")
      .select("id")
      .in("phone", variants)
      .limit(2);
    if (memberError) throw memberError;
    if ((members?.length ?? 0) > 1)
      throw new Error("Ambiguous permission identity");
    if (members?.[0]) {
      subject = members[0].id;
      team = true;
    }
  }
  if (!subject) return new Set();
  const { data: permissions, error: permissionError } = await service
    .from(team ? "user_permissions" : "admin_permissions")
    .select("permission")
    .eq(team ? "user_id" : "admin_id", subject);
  if (permissionError) throw permissionError;
  return new Set(
    (permissions ?? []).map((row: { permission: string }) => row.permission),
  );
}

export function canUseTrainerCoverage(
  permissions: ReadonlySet<string>,
  action: unknown,
): boolean {
  if (!permissions.has("trainer_coverage_view")) return false;
  if (action === "reschedule")
    return permissions.has("trainer_coverage_reassign");
  if (
    [
      "escalationQueue",
      "escalationCase",
      "overrideSearch",
      "overrideAssign",
      "escalationRescheduleSearch",
      "escalationReschedule",
    ].includes(String(action))
  )
    return permissions.has("trainer_coverage_escalations");
  return true;
}
