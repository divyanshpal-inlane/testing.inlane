import { AlertTriangle, ArrowRight, History } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/use-toast";
import {
  FLOW_LABEL,
  FLOW_ROUTE,
  flowChangeWarnings,
  flowLabel,
  isCorrectableFlow,
  LICENCE_REQUIREMENT_OPTIONS,
  otherFlow,
  pickRoutingEnrollment,
  validateFlowChange,
} from "@/lib/onboarding-flow";
import {
  useChangeEnrollmentFlow,
  useEnrollmentFlowHistory,
  useLearnerHasLLApplication,
} from "@/queries/learner";
import { useCurrentUser } from "@/queries/userManagement";

interface FlowEnrollment {
  id: string;
  case_type: string | null;
  status: string;
  payment_status: string | null;
  created_at: string;
  two_wheeler_requirement?: string | null;
  four_wheeler_requirement?: string | null;
  rto_address_change_required?: boolean | null;
  Courses?: { name: string | null } | null;
}

interface OnboardingFlowEditorProps {
  learner: { id: string; name: string | null; phone: string | null };
  enrollments: FlowEnrollment[];
}

const requirementLabel = (value: string | null | undefined) =>
  LICENCE_REQUIREMENT_OPTIONS.find((o) => o.value === value)?.label ?? "—";

/**
 * Learner Issue Fixer -> "Flow" tab. Lets staff correct a wrong Sales choice
 * between Classes Only and RTO + Classes. The learner app routes on the
 * case_type of the latest active/pending enrollment, so this edits exactly that
 * row, through one atomic database function that also writes the history.
 */
export function OnboardingFlowEditor({
  learner,
  enrollments,
}: OnboardingFlowEditorProps) {
  const { toast } = useToast();
  const { data: currentUser } = useCurrentUser();
  const editor = currentUser as
    { id?: string; name?: string; phone?: string } | null | undefined;
  const changeFlow = useChangeEnrollmentFlow();
  const history = useEnrollmentFlowHistory(learner.id);
  const hasLLApplication = useLearnerHasLLApplication(learner.id);

  const enrollment = useMemo(
    () => pickRoutingEnrollment(enrollments),
    [enrollments],
  );
  const current = enrollment?.case_type ?? null;
  const correctable = isCorrectableFlow(current);
  const target = correctable ? otherFlow(current) : null;

  const [twoWheeler, setTwoWheeler] = useState("not_required");
  const [fourWheeler, setFourWheeler] = useState("ll_and_dl");
  const [addressChange, setAddressChange] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);

  // Start from what the enrollment already holds (a flow that was switched back
  // keeps its licence choices), else a sensible default.
  useEffect(() => {
    setTwoWheeler(enrollment?.two_wheeler_requirement || "not_required");
    setFourWheeler(enrollment?.four_wheeler_requirement || "ll_and_dl");
    setAddressChange(Boolean(enrollment?.rto_address_change_required));
    setReason("");
    // Re-seed only when the target enrollment (or its flow) changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enrollment?.id, enrollment?.case_type]);

  if (!enrollment) {
    return (
      <div className="rounded-lg border p-4 text-sm text-muted-foreground">
        This learner has no active or pending enrollment with a flow set, so
        there is no onboarding flow to correct. (Older enrollments created
        before flows existed follow the legacy rules.)
      </div>
    );
  }

  const needsRequirements = target === "lessons_with_rto";
  const validationError =
    correctable && target
      ? validateFlowChange({
          from: current,
          to: target,
          twoWheeler: needsRequirements ? twoWheeler : null,
          fourWheeler: needsRequirements ? fourWheeler : null,
        })
      : null;

  const hasPayment =
    enrollment.payment_status === "full_paid" ||
    enrollment.payment_status === "half_paid" ||
    enrollment.payment_status === "completed";

  const handleConfirm = async () => {
    if (!correctable || !target || validationError) return;
    try {
      const result = await changeFlow.mutateAsync({
        enrollmentId: enrollment.id,
        expectedCaseType: current,
        newCaseType: target,
        twoWheelerRequirement: needsRequirements ? twoWheeler : null,
        fourWheelerRequirement: needsRequirements ? fourWheeler : null,
        rtoAddressChange: needsRequirements ? addressChange : null,
        reason: reason.trim() || null,
        changedByName: editor?.name || editor?.phone || null,
      });
      setConfirmOpen(false);
      toast({
        title: result.already_applied
          ? "Already up to date"
          : "Onboarding flow corrected",
        description: result.already_applied
          ? `${learner.name || "This learner"} is already on ${flowLabel(result.case_type)}.`
          : `${learner.name || "This learner"} is now on ${flowLabel(result.case_type)}.`,
      });
    } catch (err) {
      toast({
        title: "Could not change the flow",
        description:
          (err as { message?: string } | null)?.message ||
          "Nothing was changed.",
        variant: "destructive",
      });
    }
  };

  return (
    <div className="space-y-4">
      {/* Who and what */}
      <div className="rounded-lg border p-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="font-medium">{learner.name || "Unnamed learner"}</p>
            <p className="text-xs text-muted-foreground">
              {learner.phone || "No phone"}
            </p>
          </div>
          <Badge variant="outline">{flowLabel(current)}</Badge>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Enrollment: {enrollment.Courses?.name || "No course"} ·{" "}
          {enrollment.status} · payment {enrollment.payment_status || "—"} ·{" "}
          <span className="font-mono">{enrollment.id.slice(0, 8)}</span>
        </p>
      </div>

      {!correctable || !target ? (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          This learner&apos;s flow is <strong>{flowLabel(current)}</strong>.
          Only Classes Only and RTO + Classes can be corrected here.
        </div>
      ) : (
        <>
          {/* Current -> new */}
          <div className="rounded-lg border p-3">
            <p className="text-xs font-medium text-gray-700">
              Correct the flow
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              <Badge variant="outline">{FLOW_LABEL[current]}</Badge>
              <ArrowRight className="h-4 w-4 text-muted-foreground" />
              <Badge>{FLOW_LABEL[target]}</Badge>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Lands on: {FLOW_ROUTE[target]}
            </p>

            {needsRequirements && (
              <div className="mt-3 space-y-3 border-t pt-3">
                <p className="text-xs text-muted-foreground">
                  RTO + Classes needs the licence work the customer wants done.
                </p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label
                      htmlFor="flow-two-wheeler"
                      className="text-xs font-medium"
                    >
                      2-wheeler licence
                    </Label>
                    <Select value={twoWheeler} onValueChange={setTwoWheeler}>
                      <SelectTrigger
                        id="flow-two-wheeler"
                        className="h-8 text-xs"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {LICENCE_REQUIREMENT_OPTIONS.map((o) => (
                          <SelectItem key={o.value} value={o.value}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label
                      htmlFor="flow-four-wheeler"
                      className="text-xs font-medium"
                    >
                      4-wheeler licence
                    </Label>
                    <Select value={fourWheeler} onValueChange={setFourWheeler}>
                      <SelectTrigger
                        id="flow-four-wheeler"
                        className="h-8 text-xs"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {LICENCE_REQUIREMENT_OPTIONS.map((o) => (
                          <SelectItem key={o.value} value={o.value}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <Checkbox
                    id="flow-address-change"
                    checked={addressChange}
                    onCheckedChange={(v) => setAddressChange(v === true)}
                  />
                  <Label
                    htmlFor="flow-address-change"
                    className="text-xs font-normal"
                  >
                    Address change needed at the RTO
                  </Label>
                </div>
              </div>
            )}

            <div className="mt-3 space-y-1">
              <Label htmlFor="flow-reason" className="text-xs font-medium">
                Reason (kept in the history)
              </Label>
              <Textarea
                id="flow-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                maxLength={300}
                placeholder="e.g. Sales picked RTO + Classes by mistake"
                className="text-xs"
              />
            </div>

            {validationError && needsRequirements && (
              <p className="mt-2 text-xs text-red-600">{validationError}</p>
            )}

            <Button
              className="mt-3"
              size="sm"
              disabled={Boolean(validationError) || changeFlow.isPending}
              onClick={() => setConfirmOpen(true)}
            >
              Change to {FLOW_LABEL[target]}
            </Button>
          </div>

          {/* Confirm */}
          <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Confirm flow correction</DialogTitle>
                <DialogDescription>
                  Check the learner and the change before saving.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2 text-sm">
                <div className="rounded border p-2">
                  <p className="font-medium">
                    {learner.name || "Unnamed learner"}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {learner.phone || "No phone"}
                  </p>
                </div>
                <div className="flex items-center justify-between rounded border p-2">
                  <span className="text-muted-foreground">Flow</span>
                  <span>
                    <span className="text-red-600 line-through">
                      {FLOW_LABEL[current]}
                    </span>{" "}
                    →{" "}
                    <span className="font-medium text-green-700">
                      {FLOW_LABEL[target]}
                    </span>
                  </span>
                </div>
                {needsRequirements && (
                  <div className="rounded border p-2 text-xs">
                    2-wheeler: {requirementLabel(twoWheeler)} · 4-wheeler:{" "}
                    {requirementLabel(fourWheeler)}
                    {addressChange ? " · address change" : ""}
                  </div>
                )}
                {reason.trim() && (
                  <p className="text-xs text-muted-foreground">
                    Reason: {reason.trim()}
                  </p>
                )}
                <ul className="space-y-1 rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                  {flowChangeWarnings({
                    to: target,
                    hasLLApplication: Boolean(hasLLApplication.data),
                    hasPayment,
                  }).map((note) => (
                    <li key={note} className="flex gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                      <span>{note}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setConfirmOpen(false)}
                  disabled={changeFlow.isPending}
                >
                  Cancel
                </Button>
                <Button
                  onClick={() => void handleConfirm()}
                  disabled={changeFlow.isPending}
                >
                  {changeFlow.isPending ? "Saving…" : "Confirm change"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}

      {/* History */}
      <div className="rounded-lg border">
        <div className="flex items-center gap-2 border-b p-3 text-sm font-medium">
          <History className="h-4 w-4" /> Flow history (
          {history.data?.length ?? 0})
        </div>
        <div className="space-y-2 p-3">
          {history.isLoading ? (
            <p className="text-xs text-muted-foreground">Loading…</p>
          ) : (history.data?.length ?? 0) === 0 ? (
            <p className="text-xs text-muted-foreground">
              No corrections recorded yet.
            </p>
          ) : (
            history.data!.map((h) => (
              <div key={h.id} className="rounded border p-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium">
                    {h.changed_by_name || h.changed_by_phone || "Unknown"}
                  </span>
                  <span className="text-muted-foreground">
                    {new Date(h.created_at).toLocaleString()}
                  </span>
                </div>
                <p className="mt-1">
                  <span className="text-red-600 line-through">
                    {flowLabel(h.from_case_type)}
                  </span>
                  {" → "}
                  <span className="text-green-700">
                    {flowLabel(h.to_case_type)}
                  </span>
                </p>
                {h.reason && (
                  <p className="mt-1 italic text-muted-foreground">
                    &quot;{h.reason}&quot;
                  </p>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
