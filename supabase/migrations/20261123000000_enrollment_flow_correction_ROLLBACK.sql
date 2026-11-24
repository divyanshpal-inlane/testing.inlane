-- ROLLBACK for 20261123000000_enrollment_flow_correction.sql
--
-- Removes the function and the history table. It does NOT undo any correction
-- already made: enrollment.case_type stays as last set. To restore an old value,
-- read it from enrollment_flow_changes.before_state BEFORE running this.

DROP FUNCTION IF EXISTS public.change_enrollment_flow(uuid, text, text, text, text, boolean, text, text);
DROP TABLE IF EXISTS public.enrollment_flow_changes;
