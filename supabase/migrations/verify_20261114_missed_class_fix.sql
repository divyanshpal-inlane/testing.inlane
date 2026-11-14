-- Verification script for the missed class instructor change fix
-- Run this AFTER applying the migration to verify it was successful

-- Check 1: Verify the function exists and has been updated
SELECT 
  proname as function_name,
  CASE 
    WHEN prosrc LIKE '%''missed''%' THEN '✓ PASS: Function includes ''missed'' status'
    ELSE '✗ FAIL: Function does NOT include ''missed'' status'
  END as status_check,
  CASE
    WHEN prosrc LIKE '%CREATE OR REPLACE%' OR proname = 'ops_apply_schedule_changes' THEN '✓ Function exists'
    ELSE '✗ Function not found'
  END as existence_check
FROM pg_proc 
WHERE proname = 'ops_apply_schedule_changes'
  AND pronamespace = 'public'::regnamespace;

-- Check 2: Show the specific validation line
SELECT 
  '--- Validation Logic ---' as section,
  substring(
    prosrc 
    FROM 'coalesce\(old_row\.status[^;]+RAISE EXCEPTION ''Class has already started'
  ) as validation_line
FROM pg_proc 
WHERE proname = 'ops_apply_schedule_changes'
  AND pronamespace = 'public'::regnamespace;

-- Expected output for validation_line should contain:
-- NOT IN ('booked','reschedule_requested','pending_payment','missed')
