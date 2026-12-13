import { format } from "date-fns";
import {
  CheckCircle2,
  Clock,
  Headphones,
  MessageCircle,
  Phone,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { telHref, whatsappHref } from "@/constants/support";
import type { FunnelRequestStatus } from "@/lib/funnelRequestPhase";

/** "Mon, 8 Dec at 12:00 PM" from a lesson date (yyyy-mm-dd) and time (hh:mm[:ss]). */
export function describeFirstClass(
  first: FunnelRequestStatus["firstLesson"],
): string | null {
  if (!first?.date) return null;
  const d = new Date(`${first.date}T${first.startTime || "00:00:00"}`);
  if (Number.isNaN(d.getTime())) return null;
  return first.startTime
    ? `${format(d, "EEE, d MMM")} at ${format(d, "h:mm a")}`
    : format(d, "EEE, d MMM");
}

/** Talk to the support team: call, WhatsApp or the Help page. Shown wherever a funnel learner may need help. */
export function FunnelSupportCard({ context }: { context: string }) {
  return (
    <Card data-testid="funnel-support">
      <CardContent className="space-y-3 p-4">
        <div className="flex items-center gap-2">
          <Headphones className="h-5 w-5 text-primary" aria-hidden="true" />
          <h2 className="text-base font-semibold">Talk to our support team</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          Questions about your classes or documents? We are happy to help.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <Button asChild variant="outline" data-testid="funnel-support-call">
            <a href={telHref()}>
              <Phone className="mr-2 h-4 w-4" aria-hidden="true" /> Call us
            </a>
          </Button>
          <Button
            asChild
            variant="outline"
            data-testid="funnel-support-whatsapp"
          >
            <a
              href={whatsappHref(
                `Hi, I need help with my Lane classes (${context}).`,
              )}
              target="_blank"
              rel="noopener noreferrer"
            >
              <MessageCircle className="mr-2 h-4 w-4" aria-hidden="true" />{" "}
              WhatsApp
            </a>
          </Button>
        </div>
        <Button
          asChild
          variant="ghost"
          className="w-full"
          data-testid="funnel-support-help"
        >
          <Link to="/help">Open the Help page</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

/** The whole home for a funnel learner whose paid request is waiting for Ops to approve. */
export function FunnelAwaitingApproval({
  status,
}: {
  status: FunnelRequestStatus;
}) {
  const first = describeFirstClass(status.firstLesson);
  return (
    <div
      className="flex flex-col gap-4 p-4"
      data-testid="funnel-awaiting-approval"
    >
      <Card className="border-amber-300 bg-amber-50">
        <CardContent className="flex flex-col items-center gap-3 p-6 text-center">
          <div className="rounded-full bg-amber-100 p-3">
            <Clock className="h-8 w-8 text-amber-600" aria-hidden="true" />
          </div>
          <h2 className="text-lg font-semibold text-amber-900">
            Your classes are waiting for approval
          </h2>
          <p className="text-sm text-amber-800">
            Thank you for booking with Lane. Our team is checking your details
            and your licence. We will confirm your classes shortly, and you will
            see it here.
          </p>
          {first ? (
            <p
              className="text-sm font-medium text-amber-900"
              data-testid="funnel-pending-first-class"
            >
              Proposed first class: {first} ({status.lessonCount}{" "}
              {status.lessonCount === 1 ? "class" : "classes"} held for you)
            </p>
          ) : null}
        </CardContent>
      </Card>
      <FunnelSupportCard context="waiting for approval" />
    </div>
  );
}

/** The confirmation banner on the normal home once Ops approved the request. */
export function FunnelApprovedBanner({
  status,
}: {
  status: FunnelRequestStatus;
}) {
  const first = describeFirstClass(status.firstLesson);
  return (
    <Card
      className="mb-4 border-green-300 bg-green-50"
      data-testid="funnel-approved-banner"
    >
      <CardContent className="flex items-start gap-3 p-4">
        <CheckCircle2
          className="mt-0.5 h-6 w-6 shrink-0 text-green-600"
          aria-hidden="true"
        />
        <div className="min-w-0">
          <p className="font-semibold text-green-900">
            Your class has been approved and booked
          </p>
          <p className="mt-1 text-sm text-green-800">
            {first ? `Your first class is on ${first}. ` : ""}
            You can see all your classes below.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
