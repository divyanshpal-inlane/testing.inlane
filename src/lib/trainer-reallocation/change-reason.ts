// Structured reason for moving an affected class to another instructor. The
// installed assign_trainer_slot stores ONE audit text (3-500 characters), so
// the code, responsible party and optional context travel together in it.
export const RESPONSIBLE_PARTIES = [
  "unknown",
  "instructor",
  "learner",
  "operations",
  "system",
] as const;
export type ReassignmentResponsibleParty = (typeof RESPONSIBLE_PARTIES)[number];
export const AUDIT_REASON_MAX = 500;
export const CHANGE_CONTEXT_MAX = 400;

export type FormattedReassignmentReason =
  | { ok: true; text: string }
  | { ok: false; error: string };

export function formatReassignmentReason(
  input: unknown,
  activeReasonCodes: ReadonlySet<string>,
): FormattedReassignmentReason {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return { ok: false, error: "Select a reason for this change." };
  const { reasonCode, responsibleParty, note } = input as Record<
    string,
    unknown
  >;
  if (typeof reasonCode !== "string" || !activeReasonCodes.has(reasonCode))
    return {
      ok: false,
      error: "Select a valid reassignment reason from the list.",
    };
  if (
    typeof responsibleParty !== "string" ||
    !(RESPONSIBLE_PARTIES as readonly string[]).includes(responsibleParty)
  )
    return { ok: false, error: "Select who is responsible for this change." };
  if (note !== undefined && note !== null && typeof note !== "string")
    return { ok: false, error: "Additional context must be text." };
  const context = typeof note === "string" ? note.trim() : "";
  if (context.length > CHANGE_CONTEXT_MAX)
    return {
      ok: false,
      error: `Additional context can be at most ${CHANGE_CONTEXT_MAX} characters.`,
    };
  const text =
    `${reasonCode}\nResponsible party: ${responsibleParty}` +
    (context ? `\nContext: ${context}` : "");
  if (text.length > AUDIT_REASON_MAX)
    return { ok: false, error: "The reason and context are too long." };
  return { ok: true, text };
}

export interface ReassignmentAuditRow {
  responsible_party?: string | null;
  reason_note?: string | null;
  reason?: { code: string; display_name: string } | null;
}
export interface DescribedReassignment {
  reason_code: string | null;
  reason_label: string | null;
  responsible_party: string;
  context: string | null;
}

// Reads back what formatReassignmentReason wrote (or what older reassignments
// stored). Never invents a value: unknown stays "unknown", missing stays null.
export function describeReassignmentAudit(
  row: ReassignmentAuditRow,
  labels: ReadonlyMap<string, string>,
): DescribedReassignment {
  const note = (row.reason_note ?? "").trim();
  const structured =
    /^([a-z][a-z0-9_]*)\nResponsible party: (unknown|instructor|learner|operations|system)(?:\nContext: ([\s\S]*))?$/.exec(
      note,
    );
  if (structured) {
    const code = structured[1];
    return {
      reason_code: code,
      reason_label: labels.get(code) ?? row.reason?.display_name ?? code,
      responsible_party: structured[2],
      context: structured[3]?.trim() || null,
    };
  }
  // Older free-text form: "<reason code>\n<free text>", or plain free text.
  const lead = /^([a-z][a-z0-9_]*)\n([\s\S]+)$/.exec(note);
  const code =
    lead && labels.has(lead[1]) ? lead[1] : (row.reason?.code ?? null);
  const context = lead && labels.has(lead[1]) ? lead[2].trim() : note;
  return {
    reason_code: code,
    reason_label:
      (code ? labels.get(code) : undefined) ?? row.reason?.display_name ?? code,
    responsible_party: row.responsible_party || "unknown",
    context: context && context !== code ? context : null,
  };
}
