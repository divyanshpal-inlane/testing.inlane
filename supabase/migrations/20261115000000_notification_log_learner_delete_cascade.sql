-- Fix: deleting a learner failed with
--   update or delete on table "Learner" violates foreign key constraint
--   "notification_log_learner_id_fkey" on table "notification_log"
--
-- notification_log (20261022140000) referenced Learner / Schedule with no
-- ON DELETE action, and the table is service-role-only with no DELETE grant,
-- so the admin "delete learner" flows (Learner Issue Fixer, Learner
-- Management, Sales Dashboard) can never clear those rows themselves.
--
-- * learner_id -> ON DELETE CASCADE. SET NULL is not possible: the
--   notification_log_one_recipient CHECK requires exactly one recipient.
--   The log payload holds customer data, so it should go with the learner.
--   FK actions run as the table owner, so no new grants are needed.
-- * related_schedule_id -> ON DELETE SET NULL, so deleting a learner's
--   Schedule rows (done first by the issue fixer) is not blocked either.
--   The log row itself is kept.
BEGIN;

ALTER TABLE public.notification_log
  DROP CONSTRAINT IF EXISTS notification_log_learner_id_fkey,
  ADD CONSTRAINT notification_log_learner_id_fkey
    FOREIGN KEY (learner_id) REFERENCES public."Learner"(id)
    ON DELETE CASCADE;

ALTER TABLE public.notification_log
  DROP CONSTRAINT IF EXISTS notification_log_related_schedule_id_fkey,
  ADD CONSTRAINT notification_log_related_schedule_id_fkey
    FOREIGN KEY (related_schedule_id) REFERENCES public."Schedule"(id)
    ON DELETE SET NULL;

COMMIT;

NOTIFY pgrst, 'reload schema';
