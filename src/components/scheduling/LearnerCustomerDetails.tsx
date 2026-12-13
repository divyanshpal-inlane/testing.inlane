import { useQuery } from "@tanstack/react-query";

import {
  type LearnerInfo,
  LearnerInfoDialog,
} from "@/components/admin/LearnerInfoCard";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { supabase } from "@/lib/supabaseClient";

export const learnerInitials = (name: string) =>
  name
    .split(" ")
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .toUpperCase();

export function LearnerAvatar({
  name,
  className = "h-8 w-8",
}: {
  name: string;
  className?: string;
}) {
  return (
    <Avatar className={className}>
      <AvatarFallback className="bg-primary/10 text-primary">
        {learnerInitials(name)}
      </AvatarFallback>
    </Avatar>
  );
}

// Same Learner read and field mapping as the Reschedule Request screens use
// before opening their "Customer Details" dialog. Read-only.
async function fetchLearnerInfo(
  learnerId: string,
  signal: AbortSignal,
): Promise<LearnerInfo> {
  const { data, error } = await supabase
    .from("Learner")
    .select("*")
    .eq("id", learnerId)
    .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(20000)]))
    .single();
  if (error) throw error;
  if (!data || data.id !== learnerId)
    throw new Error("Customer details are not available for this learner.");
  const text = (value: unknown) =>
    typeof value === "string" ? value : undefined;
  const num = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  return {
    id: data.id,
    name: data.name ?? "",
    phone: data.phone ?? "",
    email: data.email || "",
    area: data.area ?? "",
    pincode: text(data.pincode),
    signed_up: text(data.signed_up),
    created_at: text(data.created_at),
    address_lat: num(data.address_lat),
    address_lng: num(data.address_lng),
    preferred_start_date: text(data.preferred_start_date),
    preferred_completion_days: num(data.preferred_completion_days),
    prefers_two_hour_classes: data.prefers_two_hour_classes ?? undefined,
    preferred_two_hour_days: text(data.two_hour_days),
    pick_up_location: text(data.pick_up_location),
    DL_test_date: text(data.DL_test_date) ?? null,
  };
}

export default function LearnerCustomerDetails({
  learnerId,
  onClose,
}: {
  learnerId: string | null;
  onClose: () => void;
}) {
  const query = useQuery({
    queryKey: ["trainer-reallocation-customer-details", learnerId],
    enabled: !!learnerId,
    queryFn: ({ signal }) => fetchLearnerInfo(learnerId!, signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  if (!learnerId) return null;
  if (query.data && query.data.id === learnerId)
    return <LearnerInfoDialog learner={query.data} open onClose={onClose} />;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Customer Details</DialogTitle>
        </DialogHeader>
        {query.error ? (
          <div role="alert" className="space-y-3 text-sm">
            <p>{query.error.message || "Customer details failed to load."}</p>
            <Button
              type="button"
              variant="outline"
              onClick={() => void query.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : (
          <p role="status" className="text-sm">
            Loading customer details…
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
