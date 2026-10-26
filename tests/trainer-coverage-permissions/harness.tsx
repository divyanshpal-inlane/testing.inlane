import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";

import TrainerCoveragePermissionGate, {
  type TrainerCoveragePermission,
} from "@/components/instructor-zones/TrainerCoveragePermissionGate";
import {
  ADMIN_PERMISSIONS,
  useHasPermission,
} from "@/queries/adminPermissions";
import AdminManagement from "@/routes/admin/AdminManagement";

declare global {
  interface Window {
    __permissions: {
      mode?: "management";
      permission: TrainerCoveragePermission;
      permissions: string[];
      targetPermissions: string[];
      superAdmin: boolean;
      member?: { id: string; permissions: string[] } | null;
      hold?: boolean;
      error?: boolean;
      calls: unknown[];
      mounted: number;
    };
    __permissionDefinitions: typeof ADMIN_PERMISSIONS;
  }
}
window.__permissionDefinitions = ADMIN_PERMISSIONS;
function ProtectedChild() {
  useEffect(() => {
    window.__permissions.mounted++;
  }, []);
  return <p>Protected coverage content</p>;
}
function Screen() {
  const unrelated = useHasPermission("schedule_management");
  return (
    <>
      <output aria-label="Unrelated schedule access">
        {unrelated.hasPermission ? "allowed" : "denied"}
      </output>
      <TrainerCoveragePermissionGate
        permission={window.__permissions.permission}
      >
        <ProtectedChild />
      </TrainerCoveragePermissionGate>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    {window.__permissions.mode === "management" ? (
      <AdminManagement />
    ) : (
      <Screen />
    )}
  </QueryClientProvider>,
);
