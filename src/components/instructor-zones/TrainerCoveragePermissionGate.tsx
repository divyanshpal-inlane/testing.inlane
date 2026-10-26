import { Loader2, Shield } from "lucide-react";
import type { ReactNode } from "react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useHasPermission } from "@/queries/adminPermissions";
import { useCurrentUser } from "@/queries/userManagement";

export type TrainerCoveragePermission =
  | "trainer_coverage_view"
  | "trainer_coverage_reassign"
  | "trainer_coverage_escalations"
  | "trainer_coverage_config";

/** Reuses existing Admin/super-admin and team-member permission sources. */
export function useTrainerCoveragePermissions() {
  const view = useHasPermission("trainer_coverage_view");
  const reassign = useHasPermission("trainer_coverage_reassign");
  const escalations = useHasPermission("trainer_coverage_escalations");
  const config = useHasPermission("trainer_coverage_config");
  const { data: member, isLoading: memberLoading } = useCurrentUser();
  const isLoading =
    view.isLoading ||
    reassign.isLoading ||
    escalations.isLoading ||
    config.isLoading ||
    (!view.isSuperAdmin && memberLoading);
  const allowed = (
    permission: TrainerCoveragePermission,
    adminAllowed: boolean,
  ) =>
    !isLoading &&
    (view.isSuperAdmin ||
      (member ? member.permissions.includes(permission) : adminAllowed));
  return {
    isLoading,
    canView: allowed("trainer_coverage_view", view.hasPermission),
    canReassign: allowed("trainer_coverage_reassign", reassign.hasPermission),
    canEscalate: allowed(
      "trainer_coverage_escalations",
      escalations.hasPermission,
    ),
    canConfigure: allowed("trainer_coverage_config", config.hasPermission),
  };
}

/** Access boundary: denied content never mounts or starts its data hooks. */
export default function TrainerCoveragePermissionGate({
  permission,
  children,
}: {
  permission: TrainerCoveragePermission;
  children: ReactNode;
}) {
  const access = useTrainerCoveragePermissions();
  const allowed = {
    trainer_coverage_view: access.canView,
    trainer_coverage_reassign: access.canReassign,
    trainer_coverage_escalations: access.canEscalate,
    trainer_coverage_config: access.canConfigure,
  }[permission];
  if (access.isLoading)
    return (
      <div role="status" className="flex justify-center p-4">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
        <span className="sr-only">Checking permissions…</span>
      </div>
    );
  if (!allowed)
    return (
      <div className="flex justify-center p-3" role="alert">
        <Card className="max-w-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-red-600">
              <Shield className="h-6 w-6" />
              Access Denied
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-muted-foreground">
              Your account does not have the required Trainer Coverage
              permission.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  return <>{children}</>;
}
