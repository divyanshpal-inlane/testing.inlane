-- Quick fix: Restore permissions for ops_apply_schedule_changes
-- Run this if you get "permission denied for function ops_apply_schedule_changes"

-- Remove all permissions first
REVOKE ALL ON FUNCTION public.ops_apply_schedule_changes(jsonb,text,text,text,boolean) 
FROM PUBLIC, anon, authenticated;

-- Grant execute permission to authenticated users (admins/ops)
GRANT EXECUTE ON FUNCTION public.ops_apply_schedule_changes(jsonb,text,text,text,boolean) 
TO authenticated;

-- Verify the permissions were set
SELECT 
  'ops_apply_schedule_changes' as function_name,
  has_function_privilege('authenticated', 'public.ops_apply_schedule_changes(jsonb,text,text,text,boolean)', 'EXECUTE') as authenticated_can_execute,
  has_function_privilege('anon', 'public.ops_apply_schedule_changes(jsonb,text,text,text,boolean)', 'EXECUTE') as anon_can_execute;

-- Expected output:
-- authenticated_can_execute: true
-- anon_can_execute: false
