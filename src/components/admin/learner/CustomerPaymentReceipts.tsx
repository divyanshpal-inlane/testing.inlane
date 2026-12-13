import type { IssueReceipt } from "@/queries/learner";

const money = (value: number | null) =>
  value === null
    ? "Not recorded"
    : new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: "INR",
        maximumFractionDigits: 2,
      }).format(value);

export function ReceiptCustomerDetails({
  customer,
}: {
  customer: {
    name: string | null;
    phone: string | null;
    email: string | null;
    area: string | null;
  };
}) {
  return (
    <div className="space-y-3 text-sm">
      <h3 className="font-medium">Personal details</h3>
      <p>
        <strong>Name:</strong> {customer.name || "—"}
      </p>
      <p>
        <strong>Phone:</strong> {customer.phone || "—"}
      </p>
      <p>
        <strong>Email:</strong> {customer.email || "—"}
      </p>
      <p>
        <strong>Location:</strong> {customer.area || "—"}
      </p>
      <p className="text-muted-foreground">
        Course enrollment and scheduling are pending with Ops/Sales.
      </p>
    </div>
  );
}

export function CustomerPaymentReceipts({
  receipts,
}: {
  receipts: IssueReceipt[];
}) {
  return (
    <div className="space-y-4">
      {receipts.map((receipt) => (
        <div key={receipt.id} className="mb-4 space-y-3">
          <div className="rounded-lg border border-yellow-300 bg-yellow-50 p-3">
            <p className="text-sm font-medium">
              Payment Status:{" "}
              {receipt.status === "refunded"
                ? "REFUND RECORDED"
                : receipt.balance === 0
                  ? "FULLY PAID"
                  : "PARTIALLY PAID"}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Amount: {money(receipt.amount)} | Ref: {receipt.payment_id}
            </p>
          </div>
          <div className="space-y-1 rounded-lg bg-gray-50 p-3 text-xs">
            <p>
              <strong>Course:</strong> {receipt.course_name || "Not recorded"}
            </p>
            <p>
              <strong>Payment ID:</strong> {receipt.id}
            </p>
            <p>
              <strong>Created:</strong>{" "}
              {receipt.paid_at
                ? new Date(receipt.paid_at).toLocaleString("en-IN", {
                    timeZone: "Asia/Kolkata",
                  })
                : "—"}{" "}
              IST
            </p>
            <p>
              <strong>Amount Paid:</strong> {money(receipt.amount_paid)}
            </p>
            <p>
              <strong>Total Amount:</strong> {money(receipt.course_total)}
            </p>
            <p>
              <strong>Remaining Amount:</strong> {money(receipt.balance)}
            </p>
            <p>
              <strong>Reference:</strong> {receipt.payment_id}
            </p>
            <p>
              <strong>Order Reference:</strong> {receipt.order_id || "—"}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}
