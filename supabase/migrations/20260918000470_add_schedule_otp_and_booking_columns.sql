-- Reconciliation migration found during the Phase 0 / Phase 1 migration-readiness
-- audit (2026-10-21). Same category as 20260918000450_add_schedule_is_tentative.sql
-- and 20260918000460_add_schedule_tentative_details.sql: these Schedule columns
-- are live in the working database (OTP class start/end tracking, and the
-- direct-booking/payment linkage used by Phase 0's change_booking_slot and
-- get_trainer_reallocation_context) but were never captured by a migration.
--
-- NOTE: the "booking" table itself (direct-booking feature: booking,
-- booking_addons, Serviceable_Areas, etc.) is ALSO undocumented in migration
-- history -- a separate, larger pre-existing gap found as a side effect of this
-- audit, out of scope here. This migration's booking_id FK will only succeed in
-- an environment where "booking" already exists (current local DB, production).
-- On a from-scratch database it will correctly fail until that subsystem is
-- reconciled with its own migration -- see the Phase 0/1 audit report.
-- enrollment_id is the big one here: phase0_schedule_enrollment(),
-- phase0_payment_eligible(), phase0_require_payment() and the Phase 0 guard
-- trigger all read Schedule.enrollment_id directly, so its absence doesn't fail
-- loudly -- PostgreSQL reports a confusing "missing FROM-clause entry"/"type
-- does not exist" for a nonexistent field on a composite-typed SQL function
-- parameter, not "column does not exist".
ALTER TABLE public."Schedule"
  ADD COLUMN IF NOT EXISTS enrollment_id uuid REFERENCES public.enrollment(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS started_at timestamptz,
  ADD COLUMN IF NOT EXISTS ended_at timestamptz,
  ADD COLUMN IF NOT EXISTS otp_end text,
  ADD COLUMN IF NOT EXISTS booking_id uuid REFERENCES public.booking(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payment_id uuid REFERENCES public.payment(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS schedule_enrollment_id_idx ON public."Schedule" USING btree (enrollment_id);
