// Verified existing LOCAL application DB. All test data changes are rolled back.
// Reuses existing local profiles/classes; no seeds, remote calls or messages.
import { execFileSync, spawnSync } from "node:child_process";

execFileSync(process.execPath, ["scripts/apply-local-trainer-decisions.mjs"], {
  stdio: "inherit",
});
const sql = `BEGIN;
DO $$
DECLARE manager_id uuid; manager_phone text; learner_user uuid; learner_phone text;
  target "Schedule"; decision jsonb; again jsonb; before_class jsonb;
BEGIN
  SELECT u.id,a.phone INTO manager_id,manager_phone FROM auth.users u JOIN "Admin" a
    ON a.id=u.id OR right(regexp_replace(a.phone,'[^0-9]','','g'),10)=right(regexp_replace(u.phone,'[^0-9]','','g'),10)
    WHERE a.is_super_admin LIMIT 1;
  IF manager_id IS NULL THEN RAISE EXCEPTION 'No local manager fixture'; END IF;
  SELECT s.* INTO target FROM "Schedule" s JOIN "Learner" l ON l.id=s.learner_id
    WHERE s.status='booked' AND s.date>current_date AND s."isTentative" IS DISTINCT FROM true AND s.started_at IS NULL
      AND l.enabled IS DISTINCT FROM false AND EXISTS(SELECT 1 FROM enrollment e WHERE e.learner_id=l.id AND e.status='active')
      AND EXISTS(SELECT 1 FROM auth.users u WHERE right(regexp_replace(l.phone,'[^0-9]','','g'),10)=right(regexp_replace(u.phone,'[^0-9]','','g'),10)) LIMIT 1;
  IF target.id IS NULL THEN RAISE EXCEPTION 'No local upcoming class fixture'; END IF;
  before_class:=to_jsonb(target);
  SELECT u.id,l.phone INTO learner_user,learner_phone FROM auth.users u JOIN "Learner" l
    ON right(regexp_replace(l.phone,'[^0-9]','','g'),10)=right(regexp_replace(u.phone,'[^0-9]','','g'),10)
    WHERE l.id=target.learner_id LIMIT 1;
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',manager_id,'phone',manager_phone,'role','authenticated')::text,true);
  IF NOT public.can_reallocate_trainers() THEN RAISE EXCEPTION 'Local manager authorization failed'; END IF;
  UPDATE "Instructor" SET status='active' WHERE id_instructor=target.instructor_id;
  UPDATE "Instructor" SET status='on_break' WHERE id_instructor=target.instructor_id;
  decision:=public.prepare_trainer_decision(target.instructor_id,target.learner_id);
  IF decision->>'state'<>'PENDING_RESPONSE' OR (decision->>'response_deadline')::timestamptz-(decision->>'requested_at')::timestamptz<>interval '48 hours' THEN RAISE EXCEPTION 'Invalid pending request'; END IF;
  IF public.get_trainer_decision_search_permission(target.id) IS NOT NULL THEN RAISE EXCEPTION 'Pending search permitted'; END IF;
  again:=public.prepare_trainer_decision(target.instructor_id,target.learner_id);
  IF again->>'id'<>decision->>'id' OR again->>'requested_at'<>decision->>'requested_at' THEN RAISE EXCEPTION 'Duplicate decision request'; END IF;
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',learner_user,'phone',learner_phone,'role','authenticated')::text,true);
  IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(public.get_my_trainer_decisions()) x WHERE x->>'id'=decision->>'id') THEN RAISE EXCEPTION 'Owned decision not visible'; END IF;
  decision:=public.respond_trainer_decision((decision->>'id')::uuid,'SAME_INSTRUCTOR');
  IF decision->>'state'<>'SAME_INSTRUCTOR' OR public.get_trainer_decision_search_permission(target.id) IS NOT NULL THEN RAISE EXCEPTION 'Keep-same searched'; END IF;
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',manager_id,'phone',manager_phone,'role','authenticated')::text,true);
  UPDATE "Instructor" SET status='inactive' WHERE id_instructor=target.instructor_id;
  decision:=public.prepare_trainer_decision(target.instructor_id,target.learner_id);
  IF decision->>'state'<>'NEW_INSTRUCTOR' OR decision->>'response_deadline' IS NOT NULL OR public.get_trainer_decision_search_permission(target.id) IS NULL THEN RAISE EXCEPTION 'Permanent flow failed'; END IF;
  IF (SELECT to_jsonb(s) FROM "Schedule" s WHERE id=target.id) IS DISTINCT FROM before_class THEN RAISE EXCEPTION 'Appointment modified'; END IF;
  RAISE NOTICE 'PASS real local schema: authorization, pending gate, 48h deadline, dedupe, learner ownership/keep-same, permanent override, no class modifications';
END $$;
ROLLBACK;`;
const r = spawnSync(
  "docker",
  [
    "exec",
    "-i",
    "supabase_db_csnzgfzxnscumvjefpon",
    "psql",
    "-U",
    "postgres",
    "-d",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
  ],
  { input: sql, encoding: "utf8" },
);
if (r.status !== 0) throw Error(r.stderr);
console.log(r.stderr.trim());
console.log(
  "PASS local application test rolled back all business-data changes.",
);
