import { LL_DOC_TYPES } from "@/constants/llPipeline";
import type { LLDocument } from "@/queries/llApplications";

/**
 * Labels of the required LL-application documents that Ops has NOT yet approved
 * (still `pending`, `rejected`, or absent).
 *
 * Used by the admin "Website bookings" review (Approve gating) — lessons must
 * stay `tentative` until the learner's documents are actually approved, not
 * merely uploaded.
 */
export function unapprovedRequiredLLDocs(
  documents: readonly LLDocument[] | null | undefined,
): string[] {
  const approved = new Set(
    (documents ?? [])
      .filter((doc) => doc.status === "approved")
      .map((doc) => doc.doc_type),
  );

  return LL_DOC_TYPES.filter(
    (def) => def.required && !approved.has(def.key),
  ).map((def) => def.label);
}
