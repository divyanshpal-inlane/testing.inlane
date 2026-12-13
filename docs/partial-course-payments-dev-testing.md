# Partial course payments: development deployment and testing

This change uses the normal learner, enrollment, payment and scheduling-request
records for a captured website down payment. It does not add an admin tab or
assign an instructor. Operations continues using Schedule Management.

For a saved ₹10,000 course:

| Total received | Outstanding | Next installment | Unlocked lessons |
| --- | --- | --- | --- |
| ₹1,000 | ₹9,000 | ₹4,000 | 0 |
| ₹5,000 | ₹5,000 | ₹5,000 | 1 |
| ₹10,000 | ₹0 | None | All |

The payment page also permits settling the full outstanding balance before 50%.
The course's saved price is retained when catalogue prices change.

## Apply to development

Target project: `ynetfcftahpwfjkisvoa`. Do not use the company production project.
No remote SQL, deployment, refund, or message sending was performed by the agent.

Prerequisites: the existing website gateway/DP tables, the app's payment
traceability migration (`payment.enrollment_id`), receipt reporting and unified
Learner Issue Fixer migrations must already be installed. Schedule Management
must already support its normal `reschedule_requests.enrollment_id` workflow.
These migrations do not install or replace the scheduling engine.

1. In the development project's SQL Editor, run the complete files in this order:
   - `supabase/migrations/20261213090000_partial_course_payments.sql`
   - `supabase/migrations/20261213091000_partial_course_reporting.sql`
   - `supabase/migrations/20261213092000_fix_partial_course_learner_column.sql`
   - `supabase/migrations/20261213110000_partial_course_existing_enrollment.sql`
   - `supabase/migrations/20261213120000_funnel_review_approved_at.sql`

   Each file includes `BEGIN` and `COMMIT`; do not wrap it again. The first file
   also attempts to convert existing captured receipts. An unresolvable receipt
   remains visible in the existing reports, with a server-side explanation.

   The fourth file lets a receipt use the course enrollment that Operations (or
   the older DP handoff) created before the receipt was converted. It adopts
   that enrollment only when the enrollment has no completed payment. It then
   records the down payment, makes the plan half paid and adds the pending
   scheduling request, so the customer appears in Schedule Management, Payment
   Tracker, Learner Issue Fixer, Sales Dashboard and Instructor Management like
   every other half-paid learner. An enrollment that already holds money is
   never changed; its receipt keeps the review message.

   The fifth file adds `enrollment.funnel_review_approved_at`. A down payment
   learner has no booking row and no lesson slots (the website takes the part
   payment when no instructor can be assigned), so they cannot enter the
   "Website bookings" queue like a paid booking. This column records Ops's
   approval there. It is empty until Ops reviews the learner.

   If the first two migrations are already installed and receipts report
   `column "has_a_dl" of relation "Learner" does not exist`, run only the third
   file. It corrects the quoted `"has_a_DL"` identifier and automatically retries
   only the affected receipts. No Edge Function redeployment is needed for this
   SQL-only correction. Already converted receipts are left alone.

2. Deploy the review queue function from `inlane-web` (it serves the admin
   panel's "Website bookings" tab) so down payment learners appear there:

   ```powershell
   npx supabase functions deploy review-booking --remote=$devProjectRef
   ```

   Until this function is deployed with the down payment cards, those learners
   appear only in New Schedules and skip the document check.

3. Check conversion results in the same development SQL Editor:

   ```sql
   select id, enrollment_id, enrollment_sync_error
   from public.funnel_dp_payments
   where status = 'captured'
   order by created_at desc;
   ```

   A converted receipt has an `enrollment_id` and a null error. Missing saved
   prices/lessons, ambiguous phones, existing courses, and previously credited
   handoff records require review. Do not delete existing payments or repeat the
   customer charge to resolve them. After repairing the underlying data, retry:

   **The following is a template. Replace `RECEIPT_UUID` with the actual `id`
   from the query above—not the enrollment ID, `pay_…`, or `order_…` reference.**
   Do not run it unchanged. A non-null enrollment ID with a null error already
   indicates success and needs no manual retry.

   ```sql
   select public.materialize_partial_course_payment('RECEIPT_UUID'::uuid);
   ```

   This RPC is restricted to service role / database administration. It is
   idempotent for a receipt already converted.

4. From `inlane-web-app`, deploy the functions below. The four completion callers
   bundle the changed shared completion helper; deploy all four.

   ```powershell
   $devProjectRef = "ynetfcftahpwfjkisvoa"
   npx supabase functions deploy create-razorpay-order --remote=$devProjectRef
   npx supabase functions deploy process-payment --remote=$devProjectRef
   npx supabase functions deploy verify-razorpay-payment --remote=$devProjectRef
   npx supabase functions deploy razorpay-webhook --remote=$devProjectRef
   npx supabase functions deploy recover-razorpay-payment --remote=$devProjectRef
   npx supabase functions deploy record-manual-payment --remote=$devProjectRef
   npx supabase functions deploy payment-callback --remote=$devProjectRef
   ```

   Keep Razorpay **test** credentials and the existing development webhook
   configuration. This increment changes no website gateway function behavior;
   the website's existing DP completion invokes the new database trigger.

5. After the SQL files have succeeded, record their history if you ran them
   manually rather than through the migration CLI:

   ```powershell
   npx supabase migration repair 20261213090000 --status applied --remote=$devProjectRef
   npx supabase migration repair 20261213091000 --status applied --remote=$devProjectRef
   npx supabase migration repair 20261213092000 --status applied --remote=$devProjectRef
   ```

   `migration repair` only records history; it does not execute the SQL.

6. Restart the app development server and refresh the admin/learner pages. Both
   local frontends must point to this same development project. Check generated
   payment links: existing admin links may use the hosted app domain; for local
   testing change only the origin to your local app port and retain the encoded
   phone and enrollment query parameters.

## Manual test sequence

1. Use a fresh test phone and select an outside-polygon course with a known
   saved price. Pay the ₹1,000 through the existing Razorpay test checkout.
2. Schedule Management → Website bookings: the down payment learner appears as
   a card with no lesson slots, ₹1,000 paid and ₹9,000 remaining. Review
   documents, then Approve (the documents are verified and the card leaves the
   queue) or Reject with a reason (the learner is emailed to resubmit and the
   card returns after the upload).
3. Payment Tracker → Half Paid: one customer/course row, ₹1,000 paid, correct
   balance, zero unlocked lessons. Learner Issue Fixer and Sales should show the
   ordinary learner account. No separate Down payments tab or link/create step.
4. Schedule Management → New Schedules: find the pending course request. Select
   an instructor, create and confirm slots through the existing flow. Pickup
   and preferred start date are preserved. Saved availability can highlight the
   existing grid; precise windows are retained in enrollment progress. Website
   preferences do not mark learner onboarding complete.
5. Before further payment, verify the learner sees locked classes. Attempting to
   start or complete a class must fail, even though Ops can schedule it.
6. Open the normal enrollment payment link. For a ₹10,000 course it should show
   ₹1,000 received, ₹9,000 balance, and ₹4,000 due to reach 50%. Close checkout
   once and retry: the captured ₹1,000 and existing scheduling request remain.
7. Pay ₹4,000. Tracker should show ₹5,000 paid / ₹5,000 balance. Only class 1
   unlocks. Class 2 remains blocked. A two-hour first session cannot start at
   this stage: only one hour is unlocked.
8. Pay the final ₹5,000 using the same enrollment link. Check Full Paid and all
   course lessons unlocked. Each receipt retains its own Razorpay payment ID.
9. Repeat with a different saved course price and with an existing learner who
   has no enrollment for that course. Confirm identity is reused across 10-digit
   and `+91` phone formats. Existing enrollment agreements are not re-priced.
10. Regression-check ordinary full and 50% website payments, scheduling approval,
   and existing admin payment links. Their original plan rules remain unchanged.

The old “Update paid info” installment overwrite action is blocked for these
cumulative-payment courses to prevent re-crediting money already received. Use
the existing **Record payment** action with its proof/amount checks when Ops
records a manual receipt, or use the payment link.

Refunds remain manual in Razorpay. This change does not initiate refunds or add
refund webhook reconciliation. Any refund must also be reconciled with the
application's payment ledger by the existing operational process.

## Validation and limits

The isolated SQL and handler tests cover creation, retries, reporting without
double-counting, staged balances, cancellation, lesson start locks, existing
identities, missing historical data, ordinary-flow preservation and migration
replay. They do not connect to either Supabase project. The Vite build passes;
the repository still has its existing TypeScript and lint failures.

Manual development testing above is required before PR approval or production
deployment. The 36-hour cancellation policy, CRM delivery, instructor assignment
automation and licence service pricing changes are outside this change.
