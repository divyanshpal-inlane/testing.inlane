-- Fix admin attribution in admin_audit_log.
--
-- Symptom: new audit rows showed admin_name = 'system' even though admin_phone
-- held a real admin number (e.g. 919591534323). get_current_admin_name()
-- compared auth.jwt()->>'phone' to Admin.phone / User.phone with exact equality,
-- but the JWT carries 91XXXXXXXXXX while those tables store +91... / 10-digit.
--
-- Fix: normalise both sides to the last 10 digits (same rule as
-- is_current_admin()). Also backfill existing 'system' rows using the
-- admin_phone already recorded on each row.
--
-- Applied to production (csnzgfzxnscumvjefpon) on 2026-11-27.
-- No table, column, policy or grant is changed. The backfill only updates rows
-- whose admin_phone matches an Admin or User row; unmatched rows stay 'system'.

CREATE OR REPLACE FUNCTION public.get_current_admin_name()
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH me AS (
    SELECT right(regexp_replace(coalesce(auth.jwt() ->> 'phone', ''), '[^0-9]', '', 'g'), 10) AS p
  )
  SELECT COALESCE(
    nullif(current_setting('audit.admin_name', true), ''),
    (SELECT a.name FROM "Admin" a CROSS JOIN me
      WHERE length(me.p) = 10
        AND right(regexp_replace(coalesce(a.phone, ''), '[^0-9]', '', 'g'), 10) = me.p
      LIMIT 1),
    (SELECT u.name FROM "User" u CROSS JOIN me
      WHERE length(me.p) = 10
        AND right(regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g'), 10) = me.p
      LIMIT 1),
    'system'
  );
$function$;

WITH resolved AS (
  SELECT l.id,
         COALESCE(
           (SELECT a.name FROM "Admin" a
             WHERE right(regexp_replace(coalesce(a.phone, ''), '[^0-9]', '', 'g'), 10)
                 = right(regexp_replace(coalesce(l.admin_phone, ''), '[^0-9]', '', 'g'), 10)
               AND length(right(regexp_replace(coalesce(l.admin_phone, ''), '[^0-9]', '', 'g'), 10)) = 10
             LIMIT 1),
           (SELECT u.name FROM "User" u
             WHERE right(regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g'), 10)
                 = right(regexp_replace(coalesce(l.admin_phone, ''), '[^0-9]', '', 'g'), 10)
               AND length(right(regexp_replace(coalesce(l.admin_phone, ''), '[^0-9]', '', 'g'), 10)) = 10
             LIMIT 1)
         ) AS name
  FROM admin_audit_log l
  WHERE l.admin_name = 'system'
)
UPDATE admin_audit_log l
SET admin_name = r.name
FROM resolved r
WHERE l.id = r.id AND r.name IS NOT NULL;
