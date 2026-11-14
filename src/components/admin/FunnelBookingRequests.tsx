import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import {
  CheckCircle2,
  ClipboardList,
  Loader2,
  RotateCw,
  XCircle,
} from "lucide-react";
import { useState } from "react";

import { LearnerLLDisplay } from "@/components/admin/LLDisplay";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import { LL_DOC_TYPE_MAP, llDocSlotLabel } from "@/constants/llPipeline";
import { useLicencePresence } from "@/hooks/useLicencePresence";
import { unapprovedRequiredLLDocs } from "@/lib/learner-documents";
import { supabase } from "@/lib/supabaseClient";
import {
  LLDocument,
  llDocumentUrl,
  useReviewLLDocument,
} from "@/queries/llApplications";
import { useMyLLApplication } from "@/queries/llCustomer";
import { useCurrentUser } from "@/queries/userManagement";

type FunnelSlot = {
  scheduleId: number | string;
  date: string;
  start_time: string;
  end_time: string;
  instructorId: string | null;
  instructorName: string | null;
};

type FunnelRequest = {
  bookingId: string;
  caseType: string;
  totalAmount: number | null;
  installment1Amount: number | null;
  createdAt: string;
  learner: {
    id: string;
    name: string | null;
    phone: string | null;
    email: string | null;
    /** Booking-time "Do you have a 4-wheeler driving licence?" answer —
     * false means they filled the in-app RTO/LL application instead of
     * uploading a file, so licence evidence is an open ll_applications row,
     * not the LL bucket. */
    hasADL: boolean | null;
  } | null;
  course: { id: string; name: string | null } | null;
  slots: FunnelSlot[];
};

const CASE_TYPE_LABEL: Record<string, string> = {
  course_rto: "Course + RTO",
  classes_only: "Classes only",
  rto_only: "RTO only",
};

function formatDate(date: string): string {
  const parts = date.split("-");
  if (parts.length === 3) {
    const iso = `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
    const parsed = new Date(`${iso}T00:00:00`);
    if (!Number.isNaN(parsed.getTime())) return format(parsed, "dd MMM yyyy");
  }
  return date;
}

function trimTime(value: string): string {
  return value.slice(0, 5);
}

function docLabel(doc: LLDocument): string {
  const def = LL_DOC_TYPE_MAP[doc.doc_type];
  const subtype = def?.subtypes.find((s) => s.key === doc.doc_subtype)?.label;
  const slot = llDocSlotLabel(def, doc.doc_slot || "primary", doc.doc_subtype);
  const parts = [def?.label ?? doc.doc_type];
  if (subtype) parts.push(subtype);
  if (slot) parts.push(slot);
  return parts.join(" · ");
}

function RequestDocuments({
  learnerId,
  learnerPhone,
  actorName,
}: {
  learnerId: string | null;
  learnerPhone: string | null;
  actorName: string | null;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading, isError } = useMyLLApplication(learnerId ?? null);
  const review = useReviewLLDocument();
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [reason, setReason] = useState("");

  const documents: LLDocument[] = data?.documents ?? [];

  const verdict = (
    doc: LLDocument,
    status: "approved" | "rejected",
    rejectionReason?: string,
  ) =>
    review.mutate(
      { doc, status, rejectionReason, actorName, docLabel: docLabel(doc) },
      {
        onSuccess: () => {
          setRejectingId(null);
          setReason("");
          queryClient.invalidateQueries({
            queryKey: ["my-ll-application", learnerId],
          });
        },
        onError: (e: Error) =>
          toast({
            title: "Error",
            description: e.message,
            variant: "destructive",
          }),
      },
    );

  if (!learnerId) {
    return (
      <div className="mt-4 rounded-lg border bg-gray-50 p-3">
        <h4 className="mb-2 text-sm font-semibold text-gray-700">
          Learner documents
        </h4>
        <p className="text-sm text-gray-500">
          No linked learner for this booking.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-4 rounded-lg border bg-gray-50 p-3">
      <h4 className="mb-2 text-sm font-semibold text-gray-700">
        Learner documents
      </h4>

      {isLoading ? (
        <div className="flex items-center gap-2 text-sm text-gray-500">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading documents…
        </div>
      ) : null}

      {isError || (!isLoading && data && !data.application) ? (
        <p className="text-sm text-gray-500">
          No active LL application found for this learner.
        </p>
      ) : null}

      {!isLoading && data?.application ? (
        <div className="mb-2 text-sm text-gray-600">
          <span className="font-medium">Application:</span>{" "}
          {data.application.status}
          {data.application.application_number
            ? ` · ${data.application.application_number}`
            : ""}
        </div>
      ) : null}

      {documents.length > 0 ? (
        <ul className="space-y-1">
          {documents.map((doc) => (
            <li
              key={doc.id}
              className="rounded-md border border-transparent px-1 py-0.5"
            >
              <div className="flex items-center justify-between gap-2">
                <a
                  className="truncate text-sm text-gray-700 hover:underline"
                  href={llDocumentUrl(doc)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {docLabel(doc)}
                </a>
                <div className="flex shrink-0 items-center gap-2">
                  <Badge
                    variant="outline"
                    className={
                      doc.status === "approved"
                        ? "bg-green-50 text-green-700"
                        : doc.status === "rejected"
                          ? "bg-red-50 text-red-700"
                          : "bg-amber-50 text-amber-700"
                    }
                  >
                    {doc.status}
                  </Badge>
                  {doc.status !== "approved" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 border-green-400 px-2 text-green-700 hover:bg-green-50"
                      disabled={review.isPending}
                      onClick={() => verdict(doc, "approved")}
                    >
                      <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Approve
                    </Button>
                  ) : null}
                  {doc.status !== "rejected" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 border-red-300 px-2 text-red-600 hover:bg-red-50"
                      disabled={review.isPending}
                      onClick={() =>
                        setRejectingId(rejectingId === doc.id ? null : doc.id)
                      }
                    >
                      <XCircle className="mr-1 h-3.5 w-3.5" /> Reject
                    </Button>
                  ) : null}
                </div>
              </div>
              {doc.status === "rejected" && doc.rejection_reason ? (
                <p className="mt-0.5 text-xs text-red-600">
                  Reason: {doc.rejection_reason}
                </p>
              ) : null}
              {rejectingId === doc.id ? (
                <div className="mt-2 flex gap-2">
                  <Input
                    className="h-8 text-sm"
                    placeholder="Rejection reason (shown to the customer)"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                  <Button
                    size="sm"
                    variant="destructive"
                    className="h-8"
                    disabled={review.isPending || !reason.trim()}
                    onClick={() => verdict(doc, "rejected", reason.trim())}
                  >
                    Confirm
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : !isLoading && !isError ? (
        <p className="text-sm text-gray-500">No documents uploaded yet.</p>
      ) : null}

      {learnerPhone ? (
        <div className="mt-3">
          <LearnerLLDisplay learnerPhone={learnerPhone} />
        </div>
      ) : null}
    </div>
  );
}

function RequestCard({
  request,
  actorName,
  onAction,
}: {
  request: FunnelRequest;
  actorName: string | null;
  onAction: (
    bookingId: string,
    action: "approve" | "reject",
    licenceMissing: boolean,
  ) => void;
}) {
  const [docsOpen, setDocsOpen] = useState(false);
  const amount =
    numberOrNull(request.totalAmount) ??
    numberOrNull(request.installment1Amount);

  // This queue approves the class/slot, so the evidence it needs is the
  // learner's licence: the image the learner app writes to the legacy `LL`
  // bucket, or (for learners who came through the LL/DL pipeline) a fully
  // approved document set. Gating on `ll_documents` alone used to block every
  // funnel booking whose learner had uploaded only the licence. Only a
  // positive "no licence anywhere" blocks — an unloaded or errored query never.
  const { data: llData } = useMyLLApplication(request.learner?.id ?? null);
  const { hasLicence, refetch: refetchLicence } = useLicencePresence(
    request.learner?.phone ?? null,
  );
  const docsApproved =
    !!llData &&
    !!llData.application &&
    unapprovedRequiredLLDocs(llData.documents).length === 0;
  // A learner who answered "No" to "Do you have a 4-wheeler driving licence?"
  // at booking time has nothing to upload to the LL bucket — they fill the
  // in-app RTO/LL application instead. For them, simply having an open
  // application is the licence evidence; full per-document Ops approval is a
  // separate, later step on the LL Pipeline board, not a gate on this
  // booking's approval.
  const hasOpenLLApplication = !!llData?.application;
  const licenceMissing = (fresh: boolean | null = hasLicence) =>
    request.learner?.hasADL === false
      ? !hasOpenLLApplication
      : fresh === false && !!llData && !docsApproved;

  // The background check above only runs once per card mount, so a learner
  // who uploads AFTER the card was already on screen would otherwise still
  // show "not uploaded" here even though Review Documents (which checks
  // fresh on open) already shows the file. Re-check right before acting so
  // the approve/reject decision is never based on a stale snapshot.
  const handleAction = async (action: "approve" | "reject") => {
    const fresh = await refetchLicence();
    onAction(request.bookingId, action, licenceMissing(fresh));
  };

  const openDocs = async () => {
    await refetchLicence();
    setDocsOpen(true);
  };

  return (
    <Card className="bg-white">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between gap-2 text-base">
          <span className="truncate">
            {request.learner?.name || "Unnamed learner"}
          </span>
          <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100">
            Tentative
          </Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="grid grid-cols-1 gap-2 text-gray-700 sm:grid-cols-2">
          <div>
            <span className="font-medium">Phone:</span>{" "}
            {request.learner?.phone || "—"}
          </div>
          <div>
            <span className="font-medium">Email:</span>{" "}
            {request.learner?.email || "—"}
          </div>
          <div>
            <span className="font-medium">Case:</span>{" "}
            {CASE_TYPE_LABEL[request.caseType] ?? request.caseType}
          </div>
          <div>
            <span className="font-medium">Amount:</span>{" "}
            {amount != null ? formatINR(amount) : "—"}
          </div>
          <div>
            <span className="font-medium">Course:</span>{" "}
            {request.course?.name || "—"}
          </div>
          <div>
            <span className="font-medium">Booked:</span>{" "}
            {format(new Date(request.createdAt), "dd MMM yyyy, HH:mm")}
          </div>
        </div>

        {request.slots.length > 0 ? (
          <div className="rounded-lg border bg-gray-50 p-3">
            <h4 className="mb-2 text-sm font-semibold text-gray-700">
              Lesson slots ({request.slots.length})
            </h4>
            <ul className="max-h-40 space-y-1 overflow-y-auto pr-1">
              {request.slots.map((slot) => (
                <li
                  key={slot.scheduleId}
                  className="flex items-center justify-between gap-2 text-sm text-gray-700"
                >
                  <span>
                    {formatDate(slot.date)} · {trimTime(slot.start_time)}–
                    {trimTime(slot.end_time)}
                  </span>
                  <span className="truncate text-gray-500">
                    {slot.instructorName || "No instructor"}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-gray-500">
            No slots held for this booking.
          </p>
        )}

        <Button
          variant="outline"
          size="sm"
          className="w-full"
          onClick={() => void openDocs()}
        >
          <ClipboardList className="mr-1 h-4 w-4" /> Review documents
        </Button>

        <div className="grid grid-cols-2 gap-2">
          <Button
            variant="default"
            onClick={() => void handleAction("approve")}
          >
            <CheckCircle2 className="mr-1 h-4 w-4" /> Approve
          </Button>
          <Button
            variant="outline"
            className="text-red-600 hover:text-red-700"
            onClick={() => void handleAction("reject")}
          >
            <XCircle className="mr-1 h-4 w-4" /> Reject
          </Button>
        </div>

        <Dialog open={docsOpen} onOpenChange={setDocsOpen}>
          <DialogContent className="max-h-[85vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                Documents — {request.learner?.name || "Learner"}
              </DialogTitle>
              <DialogDescription>
                Phone: {request.learner?.phone || "—"}
              </DialogDescription>
            </DialogHeader>
            <RequestDocuments
              learnerId={request.learner?.id ?? null}
              learnerPhone={request.learner?.phone ?? null}
              actorName={actorName}
            />
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function formatINR(amount: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount);
}

/**
 * Shared with the "Website bookings" tab label in schedules.tsx (same
 * queryKey, so this is one network call, not two) so the tab can show a
 * count like every other tab there ("Reschedule Requests 1",
 * "Active Learners 1", ...).
 */
export function useFunnelBookingRequestsList() {
  return useQuery({
    queryKey: ["funnel-booking-requests"],
    queryFn: async (): Promise<FunnelRequest[]> => {
      const { data: result, error } = await supabase.functions.invoke(
        "review-booking",
        { body: { action: "list" } },
      );
      if (error) throw error;
      return (result?.requests ?? []) as FunnelRequest[];
    },
  });
}

export function FunnelBookingRequests() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: currentUser } = useCurrentUser();
  const actorName = currentUser?.name ?? null;
  const [confirming, setConfirming] = useState<{
    bookingId: string;
    action: "approve" | "reject";
    learnerName: string | null;
    licenceMissing: boolean;
  } | null>(null);
  const [confirmReason, setConfirmReason] = useState("");

  const { data, isLoading, isError, refetch, isFetching } =
    useFunnelBookingRequestsList();

  const actionMutation = useMutation({
    mutationFn: async ({
      bookingId,
      action,
      reason,
    }: {
      bookingId: string;
      action: "approve" | "reject";
      reason?: string;
    }) => {
      const { data: result, error } = await supabase.functions.invoke(
        "review-booking",
        { body: { action, bookingId, reason } },
      );
      if (error) throw error;
      return result as {
        ok?: boolean;
        alreadyApplied?: boolean;
        flipped?: number;
        emailSent?: boolean;
      };
    },
    onSuccess: async (result, variables) => {
      if (variables.action === "reject") {
        // A reject does NOT cancel: the lessons stay tentative (slot held) and
        // the learner is emailed to resubmit their LL/DL documents.
        toast({
          title: "Resubmission requested",
          description: result?.emailSent
            ? "The lessons stay Tentative (slot not released). The learner has been emailed to resubmit their LL/DL documents."
            : "The lessons stay Tentative (slot not released). The learner could not be emailed — please contact them to resubmit their LL/DL documents.",
        });
      } else {
        const flipped = result?.flipped ?? 0;
        toast({
          title: result?.alreadyApplied
            ? "Already approved"
            : "Booking approved",
          description:
            flipped > 0
              ? `${flipped} lesson${flipped === 1 ? "" : "s"} updated.`
              : "Nothing to update.",
        });
      }
      await queryClient.invalidateQueries({
        queryKey: ["funnel-booking-requests"],
      });
    },
    onError: (err) => {
      toast({
        title: "Action failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
    onSettled: () => {
      setConfirming(null);
      setConfirmReason("");
    },
  });

  return (
    <Card className="border-amber-200 bg-white">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between gap-2 text-base">
          <span className="flex items-center gap-2">
            <span>Learner Requests from Funnel</span>
            {data && data.length > 0 ? (
              <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100">
                {data.length}
              </Badge>
            ) : null}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={isFetching}
            onClick={() => refetch()}
          >
            <RotateCw
              className={`mr-1 h-4 w-4 ${isFetching ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
        </CardTitle>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="flex items-center gap-2 py-8 text-sm text-gray-500">
            <Loader2 className="h-5 w-5 animate-spin" /> Loading requests…
          </div>
        ) : isError ? (
          <p className="py-6 text-sm text-red-600">
            Could not load funnel requests. Check that review-booking is
            deployed and try again.
          </p>
        ) : !data || data.length === 0 ? (
          <p className="py-6 text-sm text-gray-500">
            No funnel bookings awaiting approval right now.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
            {data.map((request) => (
              <RequestCard
                key={request.bookingId}
                request={request}
                actorName={actorName}
                onAction={(bookingId, action, licenceMissing) =>
                  setConfirming({
                    bookingId,
                    action,
                    learnerName: request.learner?.name ?? null,
                    licenceMissing,
                  })
                }
              />
            ))}
          </div>
        )}
      </CardContent>

      <Dialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) {
            setConfirming(null);
            setConfirmReason("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {confirming?.action === "approve"
                ? "Approve these lessons?"
                : "Request LL/DL resubmission?"}
            </DialogTitle>
            <DialogDescription>
              {confirming?.learnerName
                ? `Learner: ${confirming.learnerName}. `
                : ""}
              {confirming?.action === "approve"
                ? "The tentative lessons will be moved to Booked and go live on the roster."
                : "The lessons stay Tentative (the slot is not released) and the learner is emailed to resubmit their LL/DL documents. The booking and payment are untouched."}
            </DialogDescription>
            {confirming?.action === "approve" && confirming.licenceMissing ? (
              <p className="mt-2 rounded-md border border-red-300 bg-red-50 p-2 text-sm text-red-700">
                The learner has not uploaded their licence yet. Lessons cannot
                go live without it — ask the learner to upload their licence, or
                reject this booking.
              </p>
            ) : null}
            {confirming?.action === "reject" ? (
              <div className="mt-2 space-y-1">
                <label
                  htmlFor="funnel-reject-reason"
                  className="text-sm font-medium text-gray-700"
                >
                  What should the learner resubmit?{" "}
                  <span className="text-red-600">*</span>
                </label>
                <Input
                  id="funnel-reject-reason"
                  className="h-9 text-sm"
                  placeholder="e.g. LL/DL photo is unclear — please resubmit (emailed to the learner)"
                  value={confirmReason}
                  onChange={(e) => setConfirmReason(e.target.value)}
                />
              </div>
            ) : null}
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setConfirming(null);
                setConfirmReason("");
              }}
            >
              Cancel
            </Button>
            <Button
              variant={
                confirming?.action === "approve" ? "default" : "destructive"
              }
              disabled={
                actionMutation.isPending ||
                (confirming?.action === "approve" &&
                  confirming.licenceMissing) ||
                (confirming?.action === "reject" && !confirmReason.trim())
              }
              onClick={() =>
                confirming &&
                actionMutation.mutate({
                  bookingId: confirming.bookingId,
                  action: confirming.action,
                  reason:
                    confirming.action === "reject"
                      ? confirmReason.trim()
                      : undefined,
                })
              }
            >
              {actionMutation.isPending
                ? "Working…"
                : confirming?.action === "approve"
                  ? "Approve"
                  : "Reject"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
