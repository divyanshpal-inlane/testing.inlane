import type { CoverageDetectionSignal } from "./types";

// Thresholds/attribution are computed once by the DB over Phase 0 evidence.
// Both discovery and matching consume the same scoped signal, never an
// untrusted browser-provided count or a log from another learner/trainer.
export const affectedPairSignal = (
  signals: CoverageDetectionSignal[] | undefined,
  instructorId: string,
  learnerId: string,
) =>
  signals?.find(
    (s) =>
      s.is_affected === true &&
      s.instructor_id === instructorId &&
      s.learner_id === learnerId,
  );
