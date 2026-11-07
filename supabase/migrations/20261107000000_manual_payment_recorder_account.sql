-- Reliable "who recorded this manual payment, from which account" trace.
--
-- MANUAL APPLY (SQL editor / psql). Applies AFTER
-- 20261026_100000_manual_payment_proof.sql, which added payment.recorded_by
-- (free-text name, supplied by the browser) and payment.recorded_by_id (the
-- auth user id, set server-side).
--
-- Problem: `recorded_by` was filled from a client-supplied name
-- (`recordedByName`), which could be blank if the browser's "current user"
-- lookup hadn't resolved yet when Save was clicked — leaving some manual
-- payments with no visible "Entered by" line at all, even though
-- `recorded_by_id` (the account's auth id) was always captured. This also
-- never showed which STAFF ACCOUNT (phone) entered it, only a free-text name.
--
-- Fix (code-side, this migration only adds the column): the
-- `record-manual-payment` edge function now resolves the caller's name AND
-- phone from the Admin/User row matched during its own staff check (the
-- authoritative source — not something the browser can send differently),
-- and stores the phone here. `recorded_by` keeps the resolved name. Both are
-- therefore always populated for new manual payments, straight from the
-- account that is actually signed in.
--
-- Fully additive and revertable (ROLLBACK block at the bottom).

ALTER TABLE public.payment
  ADD COLUMN IF NOT EXISTS recorded_by_phone text;

COMMENT ON COLUMN public.payment.recorded_by_phone IS
  'Phone number of the staff Admin/User account that recorded this manual payment (resolved server-side at record-manual-payment time, not client-supplied).';

-- ROLLBACK (manual) -----------------------------------------------------------
-- ALTER TABLE public.payment DROP COLUMN IF EXISTS recorded_by_phone;
