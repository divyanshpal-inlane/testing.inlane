import { AlertCircle, FileUp } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";

import LLFlow from "@/components/ll_flow";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useLicencePresence } from "@/hooks/useLicencePresence";
import { missingRequiredLLDocs } from "@/lib/learner-documents";
import { learnerHomeExperience } from "@/lib/learner-service";
import type { MyLLApplication } from "@/queries/llCustomer";

interface DocumentUploadCtaProps {
  learnerPhone?: string | null;
  caseType: string | null | undefined;
  fromFunnel: boolean;
  myLLApplication?: MyLLApplication;
  className?: string;
}

/**
 * Nudge for a booked learner who still owes documents.
 *
 * Only learners whose enrollment came through the direct-booking funnel
 * (`enrollment.acquired_via_funnel`) are nudged — pre-existing/admin-created
 * learners are handled by the existing onboarding flows and must never be
 * nagged here. Funnel bookings are paid + tentatively scheduled, but a learner
 * who paid before signing in on the app may never have uploaded a licence
 * (Classes-only) or the RTO document set. This block surfaces the gap on the
 * normal home — deliberately additive, with no new early return, so it cannot
 * change the existing routing. It renders nothing once the documents are in.
 */
export default function DocumentUploadCta({
  learnerPhone,
  caseType,
  fromFunnel,
  myLLApplication,
  className,
}: DocumentUploadCtaProps) {
  const experience = learnerHomeExperience(caseType);
  const { hasLicence, isLoading: checkingLicence } =
    useLicencePresence(learnerPhone);
  const [showRtoFlow, setShowRtoFlow] = useState(false);

  if (!fromFunnel) return null;
  if (experience === "legacy") return null;

  if (experience === "classes") {
    if (checkingLicence || hasLicence !== false) return null;
    return (
      <Card className={className}>
        <CardContent className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
            <div>
              <p className="font-semibold">Upload your driving licence</p>
              <p className="text-sm text-gray-600">
                It&apos;s needed for government compliance before your lessons
                go live. Keep it handy — JPEG, PNG or PDF (4 MB max).
              </p>
            </div>
          </div>
          <Button asChild className="shrink-0">
            <Link to="/createSchedule/uploadLL">Upload licence</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  // RTO branches: the missing-document set drives the nudge.
  const missing = missingRequiredLLDocs(myLLApplication?.documents);
  const needsUpload = !myLLApplication?.application || missing.length > 0;
  if (!needsUpload) return null;

  return (
    <Card className={className}>
      <CardContent className="flex flex-col gap-4 p-5">
        <div className="flex items-start gap-3">
          <FileUp className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
          <div>
            <p className="font-semibold">
              {myLLApplication?.application
                ? "Some documents are still pending"
                : "Upload your documents to start your RTO application"}
            </p>
            {myLLApplication?.application && missing.length > 0 ? (
              <p className="text-sm text-gray-600">
                Still needed: {missing.join(", ")}.
              </p>
            ) : (
              <p className="text-sm text-gray-600">
                Your RTO application can&apos;t begin until your details and
                documents are submitted.
              </p>
            )}
          </div>
        </div>

        {showRtoFlow ? (
          <LLFlow />
        ) : (
          <Button
            type="button"
            onClick={() => setShowRtoFlow(true)}
            className="self-start"
          >
            {myLLApplication?.application
              ? "Complete document upload"
              : "Start document upload"}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
