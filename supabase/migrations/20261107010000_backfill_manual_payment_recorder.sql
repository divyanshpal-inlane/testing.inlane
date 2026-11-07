-- One-off backfill: manual payments recorded BEFORE the
-- record-manual-payment function started resolving recorded_by /
-- recorded_by_phone server-side (see
-- 20261107000000_manual_payment_recorder_account.sql) have
-- recorded_by_id set but recorded_by / recorded_by_phone NULL, so the
-- "Entered by ..." line on Customer Details showed nothing for them.
--
-- This recovers the name/phone for those rows from the SAME account that
-- recorded_by_id already points at (an Admin or User row with that phone),
-- same join the edge function itself uses. Idempotent: only touches rows
-- that are still missing either field, and never overwrites an existing
-- value with COALESCE.
--
-- Already run manually against production (csnzgfzxnscumvjefpon) via the
-- Management API SQL endpoint on 2026-11-07. Kept here so the fix is in the
-- migration history and can be re-applied on any other environment.

WITH acct AS (
  SELECT
    au.id AS auth_id,
    COALESCE(a.name, u.name) AS name,
    COALESCE(a.phone, u.phone) AS phone
  FROM auth.users au
  LEFT JOIN "Admin" a ON a.phone = au.phone
  LEFT JOIN "User" u ON u.phone = au.phone
  WHERE au.id IN (
    SELECT DISTINCT recorded_by_id FROM public.payment
    WHERE source = 'manual' AND recorded_by_id IS NOT NULL
      AND (recorded_by IS NULL OR recorded_by_phone IS NULL)
  )
)
UPDATE public.payment p
SET
  recorded_by = COALESCE(p.recorded_by, acct.name),
  recorded_by_phone = COALESCE(p.recorded_by_phone, acct.phone)
FROM acct
WHERE p.recorded_by_id = acct.auth_id
  AND p.source = 'manual'
  AND (p.recorded_by IS NULL OR p.recorded_by_phone IS NULL);

-- No rollback: this only fills previously-NULL columns, nothing to undo.
