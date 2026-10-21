// Synthetic, network-isolated PostgreSQL only. Reproduces the real mixed-owner
// permission error using the actual payment and decision-selector definitions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";

import { assertLocalDocker, docker, sql } from "../../scripts/phase0-local.mjs";

const container = `phase0-test-${Date.now()}-${process.pid}`;
const source = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";
const learner = "20000000-0000-4000-8000-000000000001";
const course = "30000000-0000-4000-8000-000000000001";
const enrollment = (n) =>
  `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function definition(file, name) {
  const text = readFileSync(file, "utf8");
  const match = text.match(
    new RegExp(
      `CREATE(?: OR REPLACE)? FUNCTION public\\.${name}\\([\\s\\S]*?\\$\\$;`,
    ),
  );
  assert(match, `Missing source definition: ${name}`);
  return match[0];
}
const patch = readFileSync(
  "supabase/migrations/20261016120000_fix_trainer_decision_payment_helper_acl.sql",
  "utf8",
);
const read = (text) => sql(container, text, { readOnly: true });
const result = (text) =>
  read(text)
    .split(/\r?\n/)
    .filter((s) => s && !["BEGIN", "COMMIT", "SET"].includes(s));
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
assertLocalDocker();
docker([
  "run",
  "-d",
  "--pull=never",
  "--name",
  container,
  "--label",
  "inlane.phase0=isolated",
  "--network",
  "none",
  "-e",
  "POSTGRES_HOST_AUTH_METHOD=trust",
  "public.ecr.aws/supabase/postgres:15.8.1.020",
  "postgres",
]);
try {
  let ready = false;
  for (let i = 0; i < 120; i++) {
    if (
      docker(["logs", container]).includes("PostgreSQL init process complete")
    ) {
      try {
        sql(container, "SELECT 1;");
        ready = true;
        break;
      } catch {
        /* Initializing. */
      }
    }
    await wait(500);
  }
  assert(ready, "Isolated database did not initialize");
  sql(
    container,
    `
    DO $$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['postgres','anon','authenticated','service_role'] LOOP
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('CREATE ROLE %I',r); END IF;
    END LOOP; END $$;
    ALTER ROLE postgres NOSUPERUSER NOBYPASSRLS NOINHERIT;
    GRANT USAGE ON SCHEMA public TO postgres,anon,authenticated,service_role;
    CREATE TABLE public."Instructor"(id_instructor uuid PRIMARY KEY,status text,enabled boolean);
    CREATE TABLE public."Learner"(id uuid PRIMARY KEY,enabled boolean);
    CREATE TABLE public.enrollment(id uuid PRIMARY KEY,learner_id uuid,course_id uuid,status text,payment_status text);
    CREATE TABLE public."Schedule"(id bigint PRIMARY KEY,learner_id uuid,instructor_id uuid,course_id uuid,enrollment_id uuid,date date,start_time time,end_time time,status text,"isTentative" boolean DEFAULT false,started_at timestamptz);
    CREATE TABLE public.trainer_reallocation(schedule_id bigint,status text);
    CREATE TABLE public.instructor_leave_request(instructor_id uuid,status text,from_date date,to_date date,all_day boolean,start_time time,end_time time);
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO postgres;
    ${definition("supabase/migrations/20261013120000_phase0_schedule_integrity.sql", "phase0_schedule_enrollment")}
    ${definition("supabase/migrations/20261013120000_phase0_schedule_integrity.sql", "phase0_payment_eligible")}
    ${definition("supabase/migrations/20261013121000_phase0_scheduling_rpcs.sql", "trainer_decision_affected_schedules")}
    ALTER FUNCTION public.trainer_decision_affected_schedules(uuid,uuid) OWNER TO postgres;
    REVOKE ALL ON FUNCTION public.phase0_payment_eligible(public."Schedule"),public.phase0_schedule_enrollment(public."Schedule"),public.trainer_decision_affected_schedules(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
    REVOKE ALL ON FUNCTION public.phase0_payment_eligible(public."Schedule"),public.phase0_schedule_enrollment(public."Schedule") FROM postgres;
    GRANT EXECUTE ON FUNCTION public.trainer_decision_affected_schedules(uuid,uuid) TO service_role;
    INSERT INTO "Instructor" VALUES('${source}','inactive',false),('${other}','active',true);
    INSERT INTO "Learner" VALUES('${learner}',true);
    INSERT INTO enrollment VALUES
      ('${enrollment(1)}','${learner}','${course}','active','full_paid'),
      ('${enrollment(2)}','${learner}','${course}','active','half_paid'),
      ('${enrollment(3)}','${learner}','${course}','active','unpaid'),
      ('${enrollment(4)}','${learner}','${course}','active','payment_incomplete'),
      ('${enrollment(5)}','${learner}','${course}','inactive','full_paid');
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,enrollment_id,date,start_time,end_time,status)
      SELECT n,'${learner}'::uuid,CASE WHEN n=8 THEN '${other}'::uuid ELSE '${source}'::uuid END,'${course}'::uuid,
        CASE WHEN n<=5 THEN ('40000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid ELSE '${enrollment(1)}'::uuid END,
        CASE WHEN n=6 THEN current_date-1 ELSE current_date+1 END,'10:00','11:00','booked' FROM generate_series(1,8) n;
    UPDATE "Schedule" SET "isTentative"=true WHERE id=7;
  `,
  );
  const digest = () =>
    result(`SELECT md5(string_agg(t::text,'' ORDER BY t::text)) FROM (
    SELECT to_jsonb(s) t FROM "Schedule" s UNION ALL SELECT to_jsonb(e) FROM enrollment e
    UNION ALL SELECT to_jsonb(i) FROM "Instructor" i UNION ALL SELECT to_jsonb(l) FROM "Learner" l) rows;`)[0];
  const before = digest();
  const definitionHash = result(
    `SELECT md5(pg_get_functiondef('public.trainer_decision_affected_schedules(uuid,uuid)'::regprocedure));`,
  )[0];
  check(
    "mixed-owner selector reproduces the screenshot's private-helper permission error",
    () => {
      assert.throws(
        () =>
          read(
            `SET LOCAL ROLE service_role; SELECT * FROM trainer_decision_affected_schedules('${source}','${learner}');`,
          ),
        /permission denied for function phase0_payment_eligible/,
      );
    },
  );
  sql(container, `BEGIN; ${patch} COMMIT;`);
  check(
    "service boundary now returns only paid, genuine affected future classes",
    () => {
      assert.deepEqual(
        result(
          `SET LOCAL ROLE service_role; SELECT * FROM trainer_decision_affected_schedules('${source}','${learner}');`,
        ),
        ["1", "2"],
      );
    },
  );
  check("payment checks and selector definitions are unchanged", () => {
    assert.equal(
      result(
        `SELECT md5(pg_get_functiondef('public.trainer_decision_affected_schedules(uuid,uuid)'::regprocedure));`,
      )[0],
      definitionHash,
    );
  });
  for (const role of ["anon", "authenticated", "service_role"])
    check(`private helper remains inaccessible directly to ${role}`, () => {
      assert.equal(
        result(
          `SELECT has_function_privilege('${role}','public.phase0_payment_eligible(public."Schedule")','EXECUTE');`,
        )[0],
        "f",
      );
      assert.throws(
        () =>
          read(
            `SET LOCAL ROLE ${role}; SELECT public.phase0_payment_eligible(NULL::public."Schedule");`,
          ),
        /permission denied for function phase0_payment_eligible/,
      );
    });
  check(
    "only the trusted definer owner gains the missing dependency permission",
    () => {
      assert.equal(
        result(
          `SELECT has_function_privilege('postgres','public.phase0_payment_eligible(public."Schedule")','EXECUTE');`,
        )[0],
        "t",
      );
      assert.equal(
        result(
          `SELECT has_function_privilege('postgres','public.phase0_schedule_enrollment(public."Schedule")','EXECUTE');`,
        )[0],
        "f",
      );
    },
  );
  check("reapplying the patch is idempotent", () => {
    const acl = result(
      `SELECT proacl::text FROM pg_proc WHERE oid='public.phase0_payment_eligible(public."Schedule")'::regprocedure;`,
    )[0];
    sql(container, `BEGIN; ${patch} COMMIT;`);
    assert.equal(
      result(
        `SELECT proacl::text FROM pg_proc WHERE oid='public.phase0_payment_eligible(public."Schedule")'::regprocedure;`,
      )[0],
      acl,
    );
  });
  check(
    "unexpected browser-owned caller is rejected instead of widening helper access",
    () => {
      assert.throws(
        () =>
          sql(
            container,
            `BEGIN; ALTER FUNCTION public.trainer_decision_affected_schedules(uuid,uuid) OWNER TO authenticated; ${patch} COMMIT;`,
          ),
        /Unexpected trainer decision\/payment security boundary/,
      );
      assert.equal(
        result(
          `SELECT has_function_privilege('authenticated','public.phase0_payment_eligible(public."Schedule")','EXECUTE');`,
        )[0],
        "f",
      );
    },
  );
  check(
    "an invoker-mode caller is rejected instead of bypassing the definer boundary",
    () => {
      assert.throws(
        () =>
          sql(
            container,
            `BEGIN; ALTER FUNCTION public.trainer_decision_affected_schedules(uuid,uuid) SECURITY INVOKER; ${patch} COMMIT;`,
          ),
        /Unexpected trainer decision\/payment security boundary/,
      );
    },
  );
  check("no learner, instructor, enrollment or schedule data changed", () =>
    assert.equal(digest(), before),
  );
  console.log(
    `${checks} isolated PostgreSQL permission-regression checks passed.`,
  );
} finally {
  assertLocalDocker();
  docker(["rm", "-f", container]);
}
