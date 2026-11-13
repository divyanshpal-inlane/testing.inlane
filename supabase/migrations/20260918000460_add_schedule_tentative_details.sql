-- Compatibility migration, same category as 20260918000450_add_schedule_is_tentative.sql:
-- found during the Phase 0 / Phase 1 migration-readiness audit (2026-10-21).
-- UNRELATED to trainer reallocation/coverage. "tentative_details" and "leadName"
-- are production Schedule columns (sales-dashboard tentative bookings feature,
-- see AGENTS.md "Tentative Slot Booking Feature") used by later pagination
-- migrations (20260918000500_tentative_schedules_pagination.sql onward), but
-- their original creation was never captured in the repo either.
ALTER TABLE public."Schedule"
  ADD COLUMN IF NOT EXISTS "leadName" text,
  ADD COLUMN IF NOT EXISTS tentative_details jsonb;
