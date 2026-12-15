import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ArrowLeft, Edit2, RefreshCw, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { toast } from "sonner";

import LLApplicationForm from "@/components/ll_flow/LLApplicationForm";
import { Button } from "@/components/ui/button";
import ImagePopup from "@/components/ui/imagePopup";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCurrentFunnelLearnerStatus } from "@/lib/funnelLearnerFlow";
import {
  licenceDocumentName,
  needsLicenceApplication,
} from "@/lib/funnelLicenceStep";
import { FUNNEL_REJECTED_ROUTE } from "@/lib/funnelRejection";
import { clearLicenceResubmission } from "@/lib/licence-resubmission";
import {
  useLearner,
  useLearnerUpdate,
  useUploadLLMutation,
} from "@/queries/learner";

/** The same back-arrow + step-counter header all 3 funnel-onboarding pages use. */
function StepHeader({
  onBack,
  title,
  subtitle,
  standalone = false,
}: {
  onBack?: () => void;
  title: string;
  subtitle: string;
  standalone?: boolean;
}) {
  return (
    <div className="flex flex-col rounded-b-[40px] bg-primary">
      <div className="flex items-center justify-between p-4">
        {onBack && <Button
          variant="ghost"
          size="icon"
          className="text-primary-foreground"
          onClick={onBack}
          aria-label="Go back"
        >
          <ArrowLeft className="h-6 w-6" />
        </Button>}
        {!standalone && <span className="text-lg font-semibold text-primary-foreground">3/3</span>}
      </div>
      <div className="relative z-10 rounded-b-[40px] bg-primary p-6 text-primary-foreground">
        <h1 className="mb-1 text-xl font-semibold">{title}</h1>
        <p className="">{subtitle}</p>
      </div>
    </div>
  );
}

/**
 * Step 3 of 3 for a learner who answered "No, not yet" to "Do you have a
 * 4-wheeler driving licence?" at booking time (has_a_DL === false) — they
 * have neither a DL nor an LL to upload, so this re-uses the EXACT in-app
 * RTO/LL application form prod already uses for anyone self-filling it
 * (LLApplicationForm), completely unmodified in its own logic. Submitting it
 * creates an ll_applications row the same way it does for any other
 * self-fill learner — from then on /home runs the ordinary
 * LLJourney/DLJourney screens, identical to any other RTO customer, with no
 * special-casing.
 *
 * The checklist screen (same copy LLFillForm shows) is reproduced here
 * directly, rather than reusing LLFillForm as a black box, because this
 * step needs a working "back" between its own checklist <-> form views
 * (back from the detailed form must return to the checklist, not skip past
 * this whole step to signature) — LLFillForm's internal toggle has no way
 * to be driven from outside.
 *
 * No payment step exists anywhere in this form (verified by reading it) —
 * the lessons were already charged and recorded on the booking/payment/
 * enrollment rows at Ops approval, same as every other funnel purchase, so
 * there is nothing to remove or re-record here.
 */
function FunnelRtoOnboarding({
  learnerId,
  applicationId,
  onBack,
}: {
  learnerId: string;
  applicationId?: string;
  onBack?: () => void;
}) {
  const updateLearner = useLearnerUpdate();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [continueToForm, setContinueToForm] = useState(false);
  const [isPopupOpen, setIsPopupOpen] = useState(false);

  const handleNotReady = () => {
    // Doing nothing visible here looks like the button is broken. Give
    // clear feedback and stay on this same step instead; there is nowhere
    // else sensible to send them yet (this form is required before lessons
    // can be scheduled).
    toast.info("No problem — come back whenever you're ready", {
      description:
        "You'll need to complete this form before we can schedule your lessons. We'll be right here when you're ready to continue.",
    });
  };

  const handleFormDone = async () => {
    // Only called by LLApplicationForm's onDone, which only fires after a
    // real, successful submission — the application is known to exist now.
    await clearLicenceResubmission({ learnerId });
    await updateLearner.mutateAsync({ onboarding_completed: true });
    await queryClient.invalidateQueries({
      queryKey: ["funnel-learner-flow"],
    });
    navigate("/home", { replace: true });
  };

  if (continueToForm) {
    return (
      <div className="flex h-full w-full flex-col rounded-md">
        <StepHeader
          onBack={() => setContinueToForm(false)}
          standalone={Boolean(applicationId)}
          title="Let's get your Learner's Licence"
          subtitle="A quick form — our RTO team takes it from here"
        />
        <div className="scrollbar-hide flex-1 overflow-y-auto bg-white p-4">
          <LLApplicationForm
            onDone={() => void handleFormDone()}
            onBack={() => setContinueToForm(false)}
            acquiredViaFunnel
            applicationId={applicationId}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col rounded-md">
      <StepHeader
        onBack={onBack}
        standalone={Boolean(applicationId)}
        title="Let's get your Learner's Licence"
        subtitle="A quick form — our RTO team takes it from here"
      />
      <div className="scrollbar-hide flex-1 overflow-y-auto bg-white p-4">
        <div className="container mx-auto p-4 text-center">
          <h1 className="mb-4 text-2xl font-bold">LL Application Form</h1>
          <p className="mb-6">
            Keep your documents ready before proceeding. Fill in your details
            and upload your documents right here — after submitting, you will be
            able to book your appointment for OTP verification.
          </p>
          <Button
            className="mb-4 w-full py-3 text-lg"
            onClick={() => setIsPopupOpen(true)}
          >
            Documents List
          </Button>
          <div className="sticky bottom-0 space-y-3 border-t bg-white py-4">
            <Button
              className="w-full py-3 text-lg"
              onClick={() => setContinueToForm(true)}
            >
              Continue to Form
            </Button>
            <Button className="w-full py-3 text-lg" onClick={handleNotReady}>
              I do not have documents ready
            </Button>
          </div>
          <ImagePopup
            isOpen={isPopupOpen}
            onClose={() => setIsPopupOpen(false)}
            imageUrl="/assets/documents_list.jpg"
            altText="Required Documents"
          />
        </div>
      </div>
    </div>
  );
}

// Step 3 of 3 of the funnel learner's OWN, separate onboarding. Reuses the
// EXACT same upload mechanism as the normal flow's /createSchedule/uploadLL
// (same "LL" storage bucket, same useUploadLLMutation) — this is the licence
// Ops verifies in "Website bookings" before approving the proposed class
// plan (review-booking approve/reject). On reject, review-booking sets a
// reason on the enrollment; this page shows it and lets the learner try
// again, clearing the marker (same as the earlier resubmission mechanism,
// now living only here instead of on the shared learner home).
//
// A learner who answered "No, not yet" to "Do you have a 4-wheeler driving
// licence?" at booking time (has_a_DL === false) has nothing to upload —
// they get the in-app RTO/LL application form instead (FunnelRtoOnboarding,
// above), which prod already offers to anyone self-filling it.
export default function FunnelLicenceUpload() {
  const { data: learner } = useLearner();
  const status = useCurrentFunnelLearnerStatus(learner?.id ?? null);
  const updateLearner = useLearnerUpdate();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [file, setFile] = useState<File | undefined>(undefined);
  const [fileName, setFileName] = useState<string>("");
  const [isEditingName, setIsEditingName] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const { mutate, isPending, error } = useUploadLLMutation();

  useEffect(() => {
    if (file && file.type.startsWith("image/")) {
      const reader = new FileReader();
      reader.onloadend = () => setPreviewUrl(reader.result as string);
      reader.readAsDataURL(file);
    } else {
      setPreviewUrl(null);
    }
  }, [file]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFile = e.target.files?.[0];
    if (selectedFile) {
      setFile(selectedFile);
      setFileName(selectedFile.name);
    }
  };

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!file || isPending) return;
    mutate(
      { file },
      {
        onSuccess: async () => {
          await clearLicenceResubmission({ learnerId: learner?.id ?? null });
          await updateLearner.mutateAsync({ onboarding_completed: true });
          await queryClient.invalidateQueries({
            queryKey: ["funnel-learner-flow"],
          });
          navigate("/home", { replace: true });
        },
      },
    );
  };

  if (!learner) return <Navigate to="/login" replace />;
  if (status.rtoFirst) {
    if (!status.rtoApplicationId) {
      return <section className="mx-auto max-w-md p-6" role="status">We’re preparing your RTO application. Reload shortly to continue, or contact Lane if it still isn’t available.</section>;
    }
    return <FunnelRtoOnboarding learnerId={learner.id} applicationId={status.rtoApplicationId} />;
  }
  if (!learner.driving_motivation) {
    return <Navigate to="/funnel-onboarding/car-commerce" replace />;
  }
  if (!learner.signature_storage_path) {
    return <Navigate to="/funnel-onboarding/signature" replace />;
  }

  // A learner who may be on the LL path (has_a_DL === false) waits for the answer they gave on the website, so an LL
  // holder never sees the application form for a split second.
  if (learner.has_a_DL === false && status.loading) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        Loading...
      </div>
    );
  }

  if (needsLicenceApplication(learner.has_a_DL, status.licenceStatus)) {
    return (
      <FunnelRtoOnboarding
        learnerId={learner.id}
        onBack={() => navigate("/funnel-onboarding/signature")}
      />
    );
  }

  const licenceName = licenceDocumentName(status.licenceStatus);

  return (
    <div className="flex h-full w-full flex-col rounded-md">
      <StepHeader
        onBack={() =>
          // A rejected learner came here from the rejected page: go back to it, not to the signature step.
          navigate(
            status.requestRejected
              ? FUNNEL_REJECTED_ROUTE
              : "/funnel-onboarding/signature",
          )
        }
        title={
          status.resubmissionRequested
            ? `Please re-upload your ${licenceName}`
            : `Upload your ${licenceName}`
        }
        subtitle="Our team verifies this before your classes are confirmed"
      />
      <form onSubmit={handleSubmit} className="flex flex-1 flex-col">
        <div className="scrollbar-hide mx-auto mt-8 flex w-full max-w-96 flex-1 flex-col items-center gap-4 overflow-y-auto bg-white p-4">
          {status.resubmissionRequested && (
            <div className="flex w-full items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <p className="font-medium">Your last upload was not accepted</p>
                {status.resubmissionReason && (
                  <p className="mt-1">Reason: {status.resubmissionReason}</p>
                )}
              </div>
            </div>
          )}
          <div className="w-full space-y-4">
            {file ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border-2 border-gray-300 p-4">
                <div className="relative flex h-full w-full justify-center">
                  {previewUrl ? (
                    <img
                      src={previewUrl}
                      alt="Preview"
                      className="h-40 max-w-full rounded"
                    />
                  ) : (
                    <div className="flex h-40 w-full items-center justify-center rounded bg-gray-200">
                      <span className="text-gray-500">
                        No preview available
                      </span>
                    </div>
                  )}
                </div>
                <div className="flex w-full items-center justify-between">
                  {isEditingName ? (
                    <Input
                      value={fileName}
                      onChange={(e) => setFileName(e.target.value)}
                      onBlur={() => setIsEditingName(false)}
                      className="mr-2 flex-grow"
                    />
                  ) : (
                    <span className="mr-2 flex-grow truncate">{fileName}</span>
                  )}
                  <div className="flex-shrink-0">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => setIsEditingName(!isEditingName)}
                    >
                      <Edit2 className="h-4 w-4" />
                    </Button>
                    <Label htmlFor="replace-file" className="cursor-pointer">
                      <Button type="button" variant="ghost" size="icon" asChild>
                        <span>
                          <RefreshCw className="h-4 w-4" />
                        </span>
                      </Button>
                      <input
                        id="replace-file"
                        type="file"
                        className="sr-only"
                        accept=".jpeg,.jpg,.pdf,.png"
                        onChange={handleFileChange}
                      />
                    </Label>
                  </div>
                </div>
              </div>
            ) : (
              <div
                className="flex cursor-pointer flex-col items-center gap-2 rounded-lg border-2 border-dashed border-gray-300 p-4 hover:bg-gray-100"
                onClick={() => document.getElementById("file-upload")?.click()}
              >
                <Upload className="h-12 w-12 text-gray-400" />
                <span className="text-lg font-medium">Upload your licence</span>
                <input
                  id="file-upload"
                  type="file"
                  className="sr-only"
                  accept=".jpeg,.jpg,.pdf,.png"
                  onChange={handleFileChange}
                />
                <p className="text-xs text-muted-foreground">
                  JPEG, PNG or PDF (4 MB max)
                </p>
              </div>
            )}
          </div>
        </div>
        <div className="sticky bottom-0 border-t bg-white p-4">
          {error && (
            <p role="alert" className="mb-3 text-sm text-red-600">
              {error.message || "Upload failed. Please try again."}
            </p>
          )}
          <Button
            type="submit"
            className="w-full"
            disabled={isPending || !file}
          >
            {isPending ? "Uploading..." : "Submit for review"}
          </Button>
        </div>
      </form>
    </div>
  );
}
