import { format, isValid, parseISO } from "date-fns";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { llStageLabel, llStagePhase } from "@/constants/llPipeline";
import {
  LLApplication,
  useLLPipelineSheetMetadata,
} from "@/queries/llApplications";

const HEADERS = [
  "Customer Name",
  "Phone",
  "Service Type",
  "Web Form Status",
  "Web Form Submitted On",
  "Submission of Docs",
  "Slot Booked On",
  "Google Meet Done (Y/N)",
  "Application Submitted On",
  "Application No.",
  "Scrutiny Status",
  "Approved On",
  "LL Test Date",
  "LL Test Result",
  "Retest Date (if failed)",
  "Retest Result",
  "LL Number",
  "LL Issued On",
  "Lessons Stage (Y/N)",
  "DL Eligible On (LL + 30 days)",
  "Class Completion",
  "DL Slot Date",
  "DL Test Result",
  "DL Approved On",
] as const;

interface LLPipelineRTODataViewProps {
  applications: LLApplication[];
  loading: boolean;
  errorMessage?: string;
  searchTerm: string;
  onSearchChange: (value: string) => void;
  onOpenApplication: (applicationId: string) => void;
  page: number;
  totalPages: number;
  totalRecords: number;
  onPageChange: (page: number) => void;
  pagingDisabled: boolean;
}

function dateValue(value: string | null | undefined): string {
  if (!value) return "";
  const date = parseISO(value);
  return isValid(date) ? format(date, "dd/MM/yyyy") : value;
}

function resultLabel(status: string | null | undefined): string {
  if (status === "ll_test_passed" || status === "dl_test_passed")
    return "Passed";
  if (status === "ll_test_failed" || status === "dl_test_failed")
    return "Failed";
  return "";
}

export default function LLPipelineRTODataView({
  applications,
  loading,
  errorMessage,
  searchTerm,
  onSearchChange,
  onOpenApplication,
  page,
  totalPages,
  totalRecords,
  onPageChange,
  pagingDisabled,
}: LLPipelineRTODataViewProps) {
  const {
    data: metadata = {},
    isError: metadataIsError,
    isLoading: metadataLoading,
    error: metadataError,
  } = useLLPipelineSheetMetadata(applications, true);
  const tableErrorMessage =
    errorMessage ??
    (metadataIsError
      ? metadataError instanceof Error
        ? metadataError.message
        : "Could not load related RTO details."
      : undefined);

  const valuesFor = (application: LLApplication): string[] => {
    const details = metadata[application.id];
    const events = details?.events ?? [];
    const eventFor = (status: string) =>
      events.filter((event) => event.to_status === status);
    const llOutcomes = events.filter((event) =>
      ["ll_test_passed", "ll_test_failed"].includes(event.to_status ?? ""),
    );
    const dlOutcomes = events.filter((event) =>
      ["dl_test_passed", "dl_test_failed"].includes(event.to_status ?? ""),
    );
    const scrutinyStatuses = [
      "application_ready",
      "in_scrutiny_queue",
      "assigned_to_runner",
      "submitted_at_rto",
      "waiting_rto_verification",
      "scrutiny_rejected",
    ];
    let scrutinyStatus = "";
    if (application.scrutiny_approved_date) {
      scrutinyStatus = "Approved";
    } else if (application.status === "scrutiny_rejected") {
      scrutinyStatus = "Rejected";
    } else if (
      scrutinyStatuses.includes(application.status) ||
      llStagePhase(application.status) === "rto_submission"
    ) {
      scrutinyStatus = llStageLabel(application.status);
    }

    const firstLLResult = llOutcomes[0];
    const retestResult = llOutcomes.length > 1 ? llOutcomes.at(-1) : null;
    const lastDLResult = dlOutcomes.at(-1);
    const meetDone =
      eventFor("rto_application_generated").length > 0 ||
      ["rto_submission", "ll_test", "post_ll", "dl_test"].includes(
        llStagePhase(application.status),
      );
    const lessonsStage =
      application.ll_type === "with_classes"
        ? "Y"
        : application.ll_type === "direct_dl"
          ? "N"
          : "";

    return [
      application.Learner?.name ?? "",
      application.Learner?.phone ?? "",
      application.services?.join(", ") ?? "",
      application.form_submitted_at ? "Submitted" : "",
      dateValue(application.form_submitted_at),
      dateValue(details?.documentsSubmittedAt),
      dateValue(eventFor("appointment_booked").at(-1)?.created_at),
      meetDone ? "Y" : "N",
      dateValue(eventFor("submitted_at_rto").at(-1)?.created_at),
      application.application_number ?? "",
      scrutinyStatus,
      dateValue(application.scrutiny_approved_date),
      // No separate LL test appointment date is stored by the current app.
      "",
      resultLabel(firstLLResult?.to_status) ||
        (application.status === "ll_test_failed" ? "Failed" : "") ||
        (application.ll_test_passed_achieved ? "Passed" : ""),
      // Retest appointment dates are not stored separately.
      "",
      resultLabel(retestResult?.to_status),
      application.ll_number ?? "",
      dateValue(application.ll_issue_date),
      lessonsStage,
      dateValue(application.ll_matures_at),
      details?.classCompletion ?? "",
      dateValue(application.dl_test_date),
      resultLabel(lastDLResult?.to_status) ||
        (application.status === "dl_test_failed" ? "Failed" : "") ||
        (application.dl_test_passed_achieved ? "Passed" : ""),
      dateValue(eventFor("dl_test_passed").at(-1)?.created_at),
    ];
  };

  return (
    <section className="min-h-0 flex-1 rounded-md border bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b p-3">
        <div>
          <h2 className="text-sm font-semibold">RTO Data</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Showing the sheet’s 24 columns. Blank cells mean the app has no
            matching value recorded. Stage history dates show when a stage was
            recorded, not the underlying appointment date.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Input
            className="h-8 w-64 text-sm"
            placeholder="Search name, phone, LL/DL no., stage…"
            value={searchTerm}
            onChange={(event) => onSearchChange(event.target.value)}
          />
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {totalRecords} records
          </span>
        </div>
      </div>
      <div className="max-h-[calc(100vh-360px)] min-h-72 overflow-auto">
        <table className="min-w-[2900px] border-separate border-spacing-0 text-left text-xs">
          <thead className="sticky top-0 z-10 bg-slate-100">
            <tr>
              {HEADERS.map((header, index) => (
                <th
                  key={header}
                  scope="col"
                  title={
                    header === "DL Eligible On (LL + 30 days)"
                      ? "Uses the app's LL Matures On value when available; current direct-DL logic calculates one calendar month."
                      : header === "LL Test Date" ||
                          header === "Retest Date (if failed)"
                        ? "This date is not stored separately in the current pipeline."
                        : undefined
                  }
                  className={`sticky top-0 border-b border-r bg-slate-100 px-3 py-2 font-semibold ${
                    index === 0 ? "left-0 z-20 min-w-48" : "min-w-32"
                  }`}
                >
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading || metadataLoading ? (
              <tr>
                <td
                  colSpan={HEADERS.length}
                  className="p-8 text-center text-muted-foreground"
                >
                  Loading RTO records…
                </td>
              </tr>
            ) : tableErrorMessage ? (
              <tr>
                <td
                  colSpan={HEADERS.length}
                  className="p-8 text-center text-red-600"
                >
                  {tableErrorMessage}
                </td>
              </tr>
            ) : applications.length === 0 ? (
              <tr>
                <td
                  colSpan={HEADERS.length}
                  className="p-8 text-center text-muted-foreground"
                >
                  No applications match these filters.
                </td>
              </tr>
            ) : (
              applications.map((application) => {
                const values = valuesFor(application);
                return (
                  <tr key={application.id} className="hover:bg-slate-50">
                    {values.map((value, index) => (
                      <td
                        key={`${application.id}-${HEADERS[index]}`}
                        className={`border-b border-r px-3 py-2 align-top ${
                          index === 0
                            ? "sticky left-0 z-[1] min-w-48 bg-white font-medium hover:bg-slate-50"
                            : "min-w-32"
                        }`}
                      >
                        {index === 0 ? (
                          <button
                            type="button"
                            className="text-left text-primary underline-offset-2 hover:underline"
                            onClick={() => onOpenApplication(application.id)}
                          >
                            {value || "Unknown learner"}
                          </button>
                        ) : (
                          value || <span className="text-slate-300">—</span>
                        )}
                      </td>
                    ))}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      <div className="flex items-center justify-between border-t p-3">
        <Button
          size="sm"
          variant="outline"
          onClick={() => onPageChange(page - 1)}
          disabled={pagingDisabled || page <= 1}
        >
          Previous
        </Button>
        <span className="text-xs text-muted-foreground">
          Page {page} of {totalPages}
        </span>
        <Button
          size="sm"
          variant="outline"
          onClick={() => onPageChange(page + 1)}
          disabled={pagingDisabled || page >= totalPages}
        >
          Next
        </Button>
      </div>
    </section>
  );
}
