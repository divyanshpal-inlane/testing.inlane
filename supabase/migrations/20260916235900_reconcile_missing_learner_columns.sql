-- Reconciliation migration found during the Phase 0 / Phase 1 migration-readiness
-- audit (2026-10-21). UNRELATED to trainer reallocation/coverage: these 9 Learner
-- columns exist in the current working local database (and are therefore assumed
-- to exist in production, since production is the system this app has been
-- talking to) but have NO creating migration anywhere in repo history -- almost
-- certainly added by hand via the Supabase Studio Table Editor at some point in
-- the LL/DL pipeline work, not through a migration file.
--
-- This was discovered because replaying the full migration history on a fresh
-- database fails at 20260917000000_learner_issue_fixer_pagination.sql with
-- "column l.DL_received does not exist" -- that migration (and the live schema)
-- assume these columns already exist. Types/defaults below are copied verbatim
-- from `pg_dump --schema-only` of the actual working local database.
--
-- IF NOT EXISTS makes this a no-op anywhere the columns already exist (current
-- local DB, and presumably production), and only matters for a from-scratch
-- rebuild (new local DB, or a hypothetical fresh production-like environment).
ALTER TABLE public."Learner"
  ADD COLUMN IF NOT EXISTS "LL_approved_date" date,
  ADD COLUMN IF NOT EXISTS "LL_id" text,
  ADD COLUMN IF NOT EXISTS "DL_application_id" text,
  ADD COLUMN IF NOT EXISTS has_lesson10_booked boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "DL_received" boolean,
  ADD COLUMN IF NOT EXISTS "DL_received_date" date,
  ADD COLUMN IF NOT EXISTS address_change_required boolean,
  ADD COLUMN IF NOT EXISTS "is_LL_form_filled" boolean,
  ADD COLUMN IF NOT EXISTS "has_postLL_done" boolean;
