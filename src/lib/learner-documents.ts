import { LL_DOC_TYPES } from "@/constants/llPipeline";
import type { LLDocument } from "@/queries/llApplications";

/**
 * Labels of the required LL-application documents that are still missing from
 * (or rejected in) the uploaded set.
 *
 * Mirrors the "required" check in `LLApplicationForm.handleSubmit`, but ignores
 * subtype selection so it works as a coarse "are the docs in?" signal for CTA
 * gating and the ops review warning. Shared by the learner-side upload CTA and
 * the admin Funnel Conversions review so the two can never disagree.
 */
export function missingRequiredLLDocs(
  documents: readonly LLDocument[] | null | undefined,
): string[] {
  const satisfied = new Set(
    (documents ?? [])
      .filter((doc) => doc.status !== "rejected")
      .map((doc) => doc.doc_type),
  );

  return LL_DOC_TYPES.filter(
    (def) => def.required && !satisfied.has(def.key),
  ).map((def) => def.label);
}
