import { type ReactNode, useEffect } from "react";
import { createPortal } from "react-dom";

export function ReallocationLearnerSummary({
  compact,
  children,
}: {
  compact: boolean;
  children: ReactNode;
}) {
  return compact ? (
    <details className="space-y-2 rounded border p-3 text-sm">
      <summary className="cursor-pointer font-medium">
        Learner and affected class details
      </summary>
      {children}
    </details>
  ) : (
    children
  );
}

export interface ReallocationDetailHostProps {
  detailTarget?: HTMLElement | null;
  onDetailOpenChange?: (open: boolean) => void;
  detailResetKey?: number;
}

// Keeps the existing panel/query/mutation owner mounted in the sidebar while
// presenting its selected learner in Schedule Management's detail column.
export function ReallocationDetailOutlet({
  target,
  onOpenChange,
  children,
}: {
  target?: HTMLElement | null;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  useEffect(() => {
    onOpenChange?.(!!target);
    return () => onOpenChange?.(false);
  }, [target, onOpenChange]);
  return target ? createPortal(children, target) : children;
}
