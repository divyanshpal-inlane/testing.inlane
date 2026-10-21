// Real installed schema, schema-only clone, network=none, synthetic records.
// No customer records copied or changed; sandbox cleanup verifies local hashes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const sandbox = await installedSandbox();
const source = "00000000-0000-4000-8000-000000000040";
const replacement = "00000000-0000-4000-8000-000000000041";
const learner = "00000000-0000-4000-8000-000000000020";
const enrollment = "00000000-0000-4000-8000-000000000030";
const course = "00000000-0000-4000-8000-000000000010";
const lesson = "00000000-0000-4000-8000-000000000011";
const actor = "00000000-0000-4000-8000-000000000001";
const migration = "supabase/migrations/20261021140000_phase1_stuck_and_sla.sql";
const exec = (text) => sql(sandbox.db, text);
const read = (text) =>
  JSON.parse(
    sql(sandbox.db, text, { readOnly: true })
      .split(/\r?\n/)
      .find((s) => /^[\[{]/.test(s)),
  );
const projection = () =>
  read(`SELECT public.trainer_coverage_stuck('${source}');`);
const conditions = () =>
  projection().learners.flatMap((l) => l.reasons.map((r) => r.condition));
const has = (condition) =>
  assert(
    conditions().includes(condition),
    `Missing condition ${condition}: ${JSON.stringify(projection())}`,
  );
const none = () => assert.equal(projection().learners.length, 0);
let checks = 0;
function check(label, run) {
  run();
  checks++;
  console.log(`PASS ${label}`);
}
const reset = (
  date = "(now() AT TIME ZONE 'Asia/Kolkata')::date+1",
  status = "booked",
) =>
  exec(`
 TRUNCATE "Schedule",trainer_reallocation,trainer_reallocation_event,schedule_change_event,instructor_status_log CASCADE;
 UPDATE "Instructor" SET status='inactive',enabled=false WHERE id_instructor='${source}';
 UPDATE enrollment SET status='active',payment_status='half_paid',unlocked_lessons=ARRAY[1,2] WHERE id='${enrollment}';
 UPDATE app_settings SET value='{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}' WHERE key='trainer_coverage';
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
 VALUES(100,'${learner}','${source}','${course}','${lesson}','${enrollment}',${date},'09:00','10:00','${status}',false);
`);
const makeCase = (status = "pending", age = "25 hours") =>
  exec(`
 INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,schedule_id,status,reason,created_at)
 VALUES('${enrollment}','${learner}','${source}',100,'${status}','Synthetic trainer incident',now()-interval '${age}');
`);
try {
  const installed = read(
    "SELECT jsonb_build_object('ready',to_regprocedure('public.trainer_coverage_reactivated_at(uuid)') IS NOT NULL,'stuck',to_regprocedure('public.trainer_coverage_stuck(uuid)') IS NOT NULL);",
  );
  if (!installed.ready)
    exec(
      readFileSync(
        "supabase/migrations/20261021120000_reconcile_reactivated_trainer_coverage.sql",
        "utf8",
      ),
    );
  // The sandbox clones schema only (pg_dump --schema-only): if this migration's
  // DDL already exists on the real local DB (installed by
  // scripts/apply-local-phase1-stuck-sla.mjs), the clone inherits the
  // functions but NOT the app_settings row the migration seeds - that is data,
  // not schema. Re-running the whole migration would then fail on `CREATE
  // FUNCTION` (no OR REPLACE for the brand-new functions), so only replay it
  // when the DDL itself is actually missing; always (re)seed the settings row.
  if (!installed.stuck)
    exec(`BEGIN; ${readFileSync(migration, "utf8")} COMMIT;`);
  exec(
    `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  );
  check("all six policy values are persisted in existing app_settings", () => {
    const p = read("SELECT public.trainer_coverage_policy();");
    assert.deepEqual(
      [
        p.stuck_risk_window_hours,
        p.stuck_no_class_threshold_days,
        p.reallocation_sla_hours,
        p.reschedule_search_window_days,
        p.repeated_reschedule_trigger,
        p.trainer_caused_miss_trigger,
      ],
      [36, 5, 24, 7, 3, 1],
    );
  });
  for (const status of ["on_break", "inactive", "suspended", "offboarded"]) {
    reset();
    exec(
      `UPDATE "Instructor" SET status='${status}' WHERE id_instructor='${source}';`,
    );
    check(`A: ${status} plus upcoming eligible class is stuck`, () => has("A"));
  }
  reset();
  exec(
    `UPDATE "Instructor" SET status='active',enabled=true WHERE id_instructor='${source}';`,
  );
  check("active trainer does not trigger unavailability conditions", none);
  reset();
  exec(
    "UPDATE app_settings SET value=jsonb_set(value,'{stuck_risk_window_hours}','0.1') WHERE key='trainer_coverage';",
  );
  check("A uses configured risk hours rather than a hardcoded window", none);
  reset();
  exec(
    `BEGIN; SET LOCAL session_replication_role=replica; UPDATE "Schedule" SET date=(now() AT TIME ZONE 'Asia/Kolkata')::date,start_time=(now() AT TIME ZONE 'Asia/Kolkata'-interval '10 minutes')::time,end_time=(now() AT TIME ZONE 'Asia/Kolkata'+interval '50 minutes')::time,started_at=now()-interval '10 minutes' WHERE id=100; COMMIT;`,
  );
  check("A includes an eligible currently ongoing class", () => has("A"));
  reset(undefined, "cancelled");
  exec(`INSERT INTO schedule_change_event(schedule_id,event_kind,initiator,responsible_party,responsible_instructor_id,reason_id,learner_id,enrollment_id,previous_instructor_id,previous_schedule,new_schedule,source)
 SELECT 100,'outcome','operations','instructor','${source}',id,'${learner}','${enrollment}','${source}',jsonb_build_object('id',100,'learner_id','${learner}','instructor_id','${source}','status','booked'),'{"status":"cancelled"}','operations' FROM cancel_reasons WHERE code='trainer_unavailable';`);
  check("B requires explicit trainer-caused cancellation evidence", () =>
    has("B"),
  );
  exec("DELETE FROM schedule_change_event;");
  check("unrelated cancellation cannot satisfy B", () =>
    assert(!conditions().includes("B")),
  );
  reset("(now() AT TIME ZONE 'Asia/Kolkata')::date-2", "completed");
  check(
    "C: remaining lessons, no scheduled class and last trainer unavailable",
    () => {
      has("C");
      assert(!conditions().includes("D"));
    },
  );
  exec(
    `UPDATE "Instructor" SET status='active',enabled=true WHERE id_instructor='${source}';`,
  );
  check("C/D cannot arise from an active last-assigned trainer", none);
  reset("(now() AT TIME ZONE 'Asia/Kolkata')::date-6", "completed");
  check("D: last completed class exceeds configured no-class threshold", () =>
    has("D"),
  );
  exec(
    "UPDATE app_settings SET value=jsonb_set(value,'{stuck_no_class_threshold_days}','20') WHERE key='trainer_coverage';",
  );
  check("D changes immediately when the setting changes", () => {
    has("C");
    assert(!conditions().includes("D"));
  });
  reset(undefined, "paused");
  check("paused class is not a stuck trigger", none);
  reset();
  exec("UPDATE enrollment SET payment_status='unpaid';");
  check("unpaid enrollment does not create stuck/SLA", none);
  reset();
  exec("UPDATE enrollment SET unlocked_lessons=ARRAY[2];");
  check("lesson-level payment lock does not create stuck", none);
  reset();
  exec(
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES(101,'${learner}','${source}','${course}','00000000-0000-4000-8000-000000000012','${enrollment}',(now() AT TIME ZONE 'Asia/Kolkata')::date+1,'12:00','13:00','paused',false);`,
  );
  check(
    "mixed eligible/paused classes only attribute the eligible class",
    () => {
      const p = projection();
      assert.equal(p.learners.length, 1);
      assert.deepEqual(
        p.learners[0].reasons.map((r) => r.schedule.id),
        [100],
      );
    },
  );
  reset("(now() AT TIME ZONE 'Asia/Kolkata')::date+10");
  makeCase("pending", "2 hours");
  check("open case inside SLA is not breached or condition E", () => {
    assert.equal(projection().cases[0].sla_breached, false);
    none();
  });
  exec("UPDATE trainer_reallocation SET created_at=now()-interval '25 hours';");
  check("E: open case past SLA is stuck and breached", () => {
    has("E");
    const c = projection().cases[0];
    assert.equal(c.sla_breached, true);
    assert(c.overdue_seconds >= 3600);
    assert(c.open_seconds >= 90000);
  });
  exec("UPDATE trainer_reallocation SET updated_at=now();");
  check("polling/case updates cannot reset the original SLA clock", () =>
    assert(projection().cases[0].overdue_seconds >= 3600),
  );
  exec(
    "UPDATE app_settings SET value=jsonb_set(value,'{reallocation_sla_hours}','48') WHERE key='trainer_coverage';",
  );
  check("SLA is controlled by app_settings", () => {
    assert.equal(projection().cases[0].sla_breached, false);
    none();
  });
  reset("(now() AT TIME ZONE 'Asia/Kolkata')::date+10");
  makeCase("rejected", "2 hours");
  check(
    "F: rejected replacement with no confirmed replacement stays stuck within SLA",
    () => {
      has("F");
      assert.equal(projection().cases[0].sla_breached, false);
    },
  );
  for (const status of ["resolved", "reallocated"]) {
    exec(`UPDATE trainer_reallocation SET status='${status}';`);
    check(`${status} closes E/F and removes breached case`, () => {
      none();
      assert.deepEqual(projection().cases, []);
    });
  }
  reset("(now() AT TIME ZONE 'Asia/Kolkata')::date+10");
  makeCase("no_replacement");
  exec(
    `UPDATE "Instructor" SET status='active',enabled=true WHERE id_instructor='${source}';`,
  );
  check(
    "reactivation removes stale stuck/breached without deleting case/audit",
    () => {
      none();
      assert.deepEqual(projection().cases, []);
      assert.equal(
        read(
          "SELECT jsonb_build_object('n',count(*)) FROM trainer_reallocation;",
        ).n,
        1,
      );
    },
  );
  reset();
  exec(
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES(101,'${learner}','${replacement}','${course}','00000000-0000-4000-8000-000000000012','${enrollment}',(now() AT TIME ZONE 'Asia/Kolkata')::date+1,'12:00','13:00','booked',false);`,
  );
  check(
    "multiple trainers are evaluated per class, learners remain unique",
    () => {
      assert.equal(projection().learners.length, 1);
      assert.deepEqual(
        projection().learners[0].reasons.map((r) => r.schedule.id),
        [100],
      );
    },
  );
  reset("(now() AT TIME ZONE 'Asia/Kolkata')::date-6", "completed");
  exec(
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",created_at) VALUES(101,'${learner}','${replacement}','${course}','00000000-0000-4000-8000-000000000012','${enrollment}',(now() AT TIME ZONE 'Asia/Kolkata')::date-1,'12:00','13:00','cancelled',false,now()+interval '1 second');`,
  );
  check("latest assignment is selected before availability filtering", none);
  reset("(now() AT TIME ZONE 'Asia/Kolkata')::date-6", "completed");
  exec(
    `INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,schedule_id,status,reason,created_at) VALUES('${enrollment}','${learner}','${source}',NULL,'pending','Synthetic unscheduled incident',now()-interval '25 hours');`,
  );
  check(
    "legacy unscheduled open cases reuse the valid last trainer link for SLA",
    () => {
      has("E");
      assert.equal(projection().cases[0].schedule_id, null);
      assert.equal(projection().cases[0].sla_breached, true);
    },
  );
  reset();
  check("existing progress RPC carries the canonical stuck projection", () => {
    const p = read(
      `SELECT public.get_trainer_reallocation_progress('${source}');`,
    );
    assert.deepEqual(p.coverage.stuck.learners, projection().learners);
  });
  check(
    "private projection and settings helpers cannot be called by anonymous/authenticated clients",
    () => {
      const p = read(
        "SELECT jsonb_build_object('anon',has_function_privilege('anon','public.trainer_coverage_stuck(uuid)','EXECUTE'),'auth',has_function_privilege('authenticated','public.trainer_coverage_policy()','EXECUTE')); ",
      );
      assert.deepEqual(p, { anon: false, auth: false });
    },
  );
  exec(
    "UPDATE app_settings SET value=value-'stuck_risk_window_hours' WHERE key='trainer_coverage';",
  );
  check(
    "missing configuration fails visibly instead of guessing runtime defaults",
    () => assert.throws(projection, /missing or invalid/),
  );
  console.log(`${checks} stuck/SLA installed-schema checks passed.`);
} finally {
  await sandbox.cleanup();
}
