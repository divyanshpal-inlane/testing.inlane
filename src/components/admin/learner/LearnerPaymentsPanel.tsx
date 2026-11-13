import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { supabase } from "@/lib/supabaseClient";

import { proofSignedUrl } from "./manualPayment";
import {
  CopyableId,
  displayPaymentId,
  isMissingTraceSchema,
  PaymentTraceRow,
} from "./paymentTrace";

export interface PaymentRow extends PaymentTraceRow {
  payment_type?: string | null;
  enrollment_id?: string | null;
  // Manual payments (migration 20261026_100000_manual_payment_proof.sql).
  source?: string | null;
  method?: string | null;
  utr?: string | null;
  paid_on?: string | null;
  proof_path?: string | null;
  recorded_by?: string | null;
  // Phone of the staff Admin/User account that recorded it, resolved
  // server-side (migration 20261107000000_manual_payment_recorder_account.sql).
  // Absent on payments recorded before that migration.
  recorded_by_phone?: string | null;
  manual_note?: string | null;
}

export interface LinkRow {
  id: string;
  link_code: string | null;
  enrollment_id: string | null;
  service_label: string | null;
  amount: number | null;
  url: string;
  created_at: string;
  sent_by: string | null;
  channel?: string | null;
}

// A payment row is the gateway's record (or a manual entry with its proof) plus
// the Payment ID and the service it paid for. Reads degrade step by step so the
// frontend can deploy before the migrations.
const MANUAL_COLUMNS =
  "id, reference_id, status, amount, created_at, payment_type, enrollment_id, source, method, utr, paid_on, proof_path, recorded_by, recorded_by_phone, manual_note";
const FULL_COLUMNS =
  "id, reference_id, status, amount, created_at, payment_type, enrollment_id";
const BASIC_COLUMNS = "id, status, amount, created_at, payment_type";

export const paymentsKey = (learnerId: string) =>
  ["learner-payments-trace", learnerId] as const;
export const linksKey = (learnerId: string) =>
  ["learner-payment-links", learnerId] as const;

/** All payments of one customer (reads degrade before the migration). */
export function useLearnerPayments(learnerId: string | undefined) {
  return useQuery<PaymentRow[]>({
    queryKey: paymentsKey(learnerId ?? ""),
    enabled: !!learnerId,
    staleTime: 0,
    queryFn: async () => {
      const run = (cols: string) =>
        supabase
          .from("payment" as never)
          .select(cols)
          .eq("learner_id", learnerId!)
          .order("created_at", { ascending: false }) as unknown as Promise<{
          data: PaymentRow[] | null;
          error: { code?: string; message?: string } | null;
        }>;
      let res = await run(MANUAL_COLUMNS);
      if (res.error && isMissingTraceSchema(res.error)) {
        res = await run(FULL_COLUMNS);
      }
      if (res.error && isMissingTraceSchema(res.error)) {
        res = await run(BASIC_COLUMNS);
      }
      if (res.error) throw res.error;
      return res.data ?? [];
    },
  });
}

/** Payment links logged for one customer, newest first. */
export function useLearnerLinks(learnerId: string | undefined) {
  return useQuery<LinkRow[]>({
    queryKey: linksKey(learnerId ?? ""),
    enabled: !!learnerId,
    staleTime: 0,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("payment_link_log" as never)
        .select(
          "id, link_code, enrollment_id, service_label, amount, url, created_at, sent_by, channel",
        )
        .eq("learner_id", learnerId!)
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) {
        if (isMissingTraceSchema(error)) return [];
        throw error;
      }
      return (data ?? []) as unknown as LinkRow[];
    },
  });
}

const fmtDate = (iso: string | null | undefined) =>
  iso
    ? new Intl.DateTimeFormat("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
      }).format(new Date(iso))
    : "";

const METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  upi: "UPI",
  bank_transfer: "Bank transfer",
  card: "Card",
  other: "Other",
};

/** Last 10 digits, spaced as "98765 43210" so a staff phone reads easily. */
const fmtPhone = (raw: string | null | undefined) => {
  const digits = (raw ?? "").replace(/\D/g, "").slice(-10);
  return digits.length === 10
    ? `${digits.slice(0, 5)} ${digits.slice(5)}`
    : raw || "";
};

/** Colour for a payment's status chip — display only, mirrors the order chip. */
const statusChipClass = (status: string | null | undefined) => {
  if (status === "completed" || status === "upgraded")
    return "bg-green-100 text-green-800";
  if (status === "pending") return "bg-amber-100 text-amber-800";
  if (status === "failed" || status === "cancelled")
    return "bg-red-50 text-red-700";
  return "bg-muted text-foreground";
};

/** How a manually recorded payment was received, who entered it, and its proof. */
function ManualPaymentDetails({ payment: p }: { payment: PaymentRow }) {
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const open = async () => {
    if (!p.proof_path) return;
    setOpening(true);
    setFailed(false);
    try {
      window.open(await proofSignedUrl(p.proof_path), "_blank", "noopener");
    } catch {
      setFailed(true);
    } finally {
      setOpening(false);
    }
  };
  return (
    <div className="space-y-0.5 text-muted-foreground">
      <div>
        <span className="rounded bg-amber-100 px-1.5 text-amber-800">
          Manual
        </span>{" "}
        {METHOD_LABELS[p.method ?? ""] ?? p.method}
        {p.utr ? ` · UTR ${p.utr}` : ""}
        {p.paid_on ? ` · received ${fmtDate(p.paid_on)}` : ""}
      </div>
      {(p.recorded_by || p.recorded_by_phone) && (
        <div>
          Entered by{" "}
          {p.recorded_by ? (
            <span className="font-medium text-foreground">{p.recorded_by}</span>
          ) : (
            "an unnamed staff account"
          )}
          {p.recorded_by_phone ? ` · ${fmtPhone(p.recorded_by_phone)}` : ""}
        </div>
      )}
      {p.manual_note && <div>Note: {p.manual_note}</div>}
      {p.proof_path && (
        <button
          type="button"
          onClick={() => void open()}
          disabled={opening}
          className="text-primary underline"
        >
          {opening ? "Opening..." : "View proof"}
        </button>
      )}
      {failed && <div className="text-red-600">Could not open the proof.</div>}
    </div>
  );
}

/**
 * One payment: Payment ID / amount / status / date up top (the fields
 * someone scans first), then course + manual-entry detail (method, who
 * recorded it, proof) below a subtle divider — secondary, not equally
 * prominent with the metadata row above it.
 */
export function PaymentItem({ payment: p }: { payment: PaymentRow }) {
  const hasExtra = Boolean(p.payment_type) || p.source === "manual";
  return (
    <li className="rounded-lg border bg-muted/20 p-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <CopyableId value={displayPaymentId(p)} />
        <span className="font-semibold text-foreground">
          ₹{Number(p.amount ?? 0).toLocaleString("en-IN")}
        </span>
        <span
          className={`rounded px-1.5 py-0.5 font-medium ${statusChipClass(p.status)}`}
        >
          {p.status}
        </span>
        <span className="ml-auto text-muted-foreground">
          {fmtDate(p.created_at)}
        </span>
      </div>
      {hasExtra && (
        <div className="mt-1.5 space-y-1 border-t border-dashed pt-1.5">
          {p.payment_type && (
            <div className="text-muted-foreground">{p.payment_type}</div>
          )}
          {p.source === "manual" && <ManualPaymentDetails payment={p} />}
        </div>
      )}
    </li>
  );
}

export { fmtDate };
