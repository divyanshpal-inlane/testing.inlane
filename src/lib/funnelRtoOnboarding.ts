/** Paid website course + 4W learner's licence, regardless of the 2W answer. */
export function isPaidFunnelRtoCourse(row: {
  acquired_via_funnel?: boolean;
  case_type?: string;
  payment_status?: string;
  funnel_licence_status?: string;
  four_wheeler_requirement?: string;
} | null | undefined): boolean {
  return row?.acquired_via_funnel === true && row.case_type === "lessons_with_rto" &&
    (row.payment_status === "full_paid" || row.payment_status === "half_paid") &&
    row.funnel_licence_status === "none" &&
    (row.four_wheeler_requirement === "ll" || row.four_wheeler_requirement === "ll_and_dl");
}

type PipelineApplication = { id: string; status: string; services?: unknown; form_submitted_at?: string | null };

export function matchingRtoApplication(rows: readonly PipelineApplication[]) {
  const current = rows.find((row) => row.status !== "closed" && row.status !== "dl_delivered" &&
    Array.isArray(row.services) && row.services.some((code) =>
      ["rto_4w_ll", "rto_4w_ll_dl", "ll_4w"].includes(code)));
  return current ?? rows.find((row) => row.status === "dl_delivered" && Array.isArray(row.services) &&
    row.services.some((code) => ["rto_4w_ll", "rto_4w_ll_dl", "ll_4w"].includes(code))) ?? null;
}

export function hasSubmittedRtoApplication(row: PipelineApplication | null): boolean {
  return Boolean(row?.form_submitted_at && !["payment_received", "docs_link_sent"].includes(row.status));
}
