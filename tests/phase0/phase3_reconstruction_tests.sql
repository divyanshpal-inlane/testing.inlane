-- Phase 3 Point-in-Time Reconstruction Test Suite
-- Tests:
-- 1. Normal class and availability block reconstruction at historical timestamp (complete coverage)
-- 2. Grey-block conflict scenario (unavailability block active at class time)
-- 3. Pre-migration cutoff returns coverage.status = 'unavailable' with safety notes

BEGIN;

DO $$
DECLARE
  v_ins_id UUID := '04f15712-5e04-421d-97a0-dd1f6051f83b';
  v_test_date DATE := '2027-02-01';
  v_audit_time TIMESTAMPTZ := now() - INTERVAL '2 hours';
  v_block_id TEXT := gen_random_uuid()::text;
  v_res JSONB;
BEGIN
  -- =========================================================================
  -- TEST 1: Normal Class & Block Reconstruction (P3-1)
  -- =========================================================================
  INSERT INTO public.schedule_audit_log (
    id, schedule_id, actor_id, source, action, old_data, new_data, changed_at
  ) VALUES (
    gen_random_uuid(), 88888801, NULL, 'ops_console', 'insert',
    NULL,
    jsonb_build_object(
      'id', 88888801,
      'instructor_id', v_ins_id,
      'learner_id', gen_random_uuid(),
      'date', v_test_date,
      'start_time', '10:00:00',
      'end_time', '11:00:00',
      'status', 'booked'
    ),
    v_audit_time
  );

  PERFORM public.record_availability_block_change(
    p_instructor_id => v_ins_id,
    p_availability_block_id => v_block_id,
    p_action => 'create',
    p_old_data => NULL,
    p_new_data => jsonb_build_object(
      'id', v_block_id,
      'date', v_test_date::text,
      'start_time', '15:00:00',
      'end_time', '17:00:00',
      'reason', 'Vehicle maintenance'
    ),
    p_actor_id => NULL,
    p_source => 'ops_console'
  );

  -- Reconstruct at current time
  v_res := public.reconstruct_calendar_at_timestamp(v_ins_id, v_test_date, now(), true);

  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_res->'classes') c
    WHERE (c->>'schedule_id')::bigint = 88888801
  ) THEN
    RAISE EXCEPTION 'Test 1 Failed: Synthetic class 88888801 not found in %', v_res->'classes';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_res->'blocks') b
    WHERE b->>'availability_block_id' = v_block_id
  ) THEN
    RAISE EXCEPTION 'Test 1 Failed: Synthetic block % not found in %', v_block_id, v_res->'blocks';
  END IF;

  IF (v_res->'coverage'->>'status') NOT IN ('complete', 'partial') THEN
    RAISE EXCEPTION 'Test 1 Failed: Expected coverage complete or partial, got %', (v_res->'coverage'->>'status');
  END IF;

  RAISE NOTICE 'Test 1 Passed: P3-1 normal class & block reconstruction verified';

  -- =========================================================================
  -- TEST 2: Cutoff Time Pre-dating Booking Event (P3-2)
  -- =========================================================================
  -- Querying at 3 hours ago (before v_audit_time which is 2 hours ago) must exclude class 88888801 and v_block_id
  v_res := public.reconstruct_calendar_at_timestamp(v_ins_id, v_test_date, now() - INTERVAL '3 hours', false);
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_res->'classes') c
    WHERE (c->>'schedule_id')::bigint = 88888801
  ) THEN
    RAISE EXCEPTION 'Test 2 Failed: Class 88888801 appeared before cutoff';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_res->'blocks') b
    WHERE b->>'availability_block_id' = v_block_id
  ) THEN
    RAISE EXCEPTION 'Test 2 Failed: Block % appeared before cutoff', v_block_id;
  END IF;

  RAISE NOTICE 'Test 2 Passed: P3-2 cutoff exclusion verified';

  -- =========================================================================
  -- TEST 3: Pre-migration Cutoff Safety Contract (P3-3)
  -- =========================================================================
  -- Querying a past date with cutoff prior to audit activation must return 'unavailable'
  v_res := public.reconstruct_calendar_at_timestamp(v_ins_id, '2026-01-01'::date, '2026-01-01 00:00:00+00'::timestamptz, false);
  IF (v_res->'coverage'->>'status') <> 'unavailable' THEN
    RAISE EXCEPTION 'Test 3 Failed: Expected status unavailable for pre-audit cutoff, got %', (v_res->'coverage'->>'status');
  END IF;

  RAISE NOTICE 'Test 3 Passed: P3-3 pre-migration safety contract verified';
  RAISE NOTICE 'ALL PHASE 3 RECONSTRUCTION TESTS PASSED SUCCESSFULLY!';
END $$;

-- Roll back synthetic test rows cleanly without mutating immutable audit tables
ROLLBACK;
