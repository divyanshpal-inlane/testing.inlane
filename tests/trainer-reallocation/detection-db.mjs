// Existing installed Phase 0 tracking -> Phase 1 read projection -> existing UI
// classifier/matcher. All writes are synthetic in a network=none schema clone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const { affectedLearners, findReplacements } = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const sandbox = await installedSandbox();
// The sandbox clones schema only (pg_dump --schema-only): if
// 20261021140000_phase1_stuck_and_sla.sql is already installed on the real
// local DB, the clone inherits its functions but not the app_settings row it
// seeds (that is data, not schema). get_trainer_coverage/_context/_progress
// now call trainer_coverage_signals(), which requires this row - seed it
// unconditionally so this pre-existing test is unaffected either way.
sql(
  sandbox.db,
  `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
);
const actor = "00000000-0000-4000-8000-000000000001",
  learner = "00000000-0000-4000-8000-000000000020",
  other = "00000000-0000-4000-8000-000000000021",
  source = "00000000-0000-4000-8000-000000000040",
  replacement = "00000000-0000-4000-8000-000000000041";
const day = (n) =>
  new Date(Date.now() + (n * 24 + 5.5) * 3600000).toISOString().slice(0, 10);
const token = sandbox.token({
    sub: actor,
    phone: "910000000001",
    role: "authenticated",
  }),
  service = sandbox.token({ role: "service_role" });
const request = (name, body, bearer = token) =>
  sandbox.request(`/rest/v1/rpc/${name}`, {
    method: "POST",
    body,
    token: bearer,
  });
const read = (text) =>
  sql(sandbox.db, text, { readOnly: true })
    .split(/\r?\n/)
    .find((s) => !["BEGIN", "COMMIT", "SET", ""].includes(s));
const coverage = (id = source) => {
  const r = request(
    "get_trainer_reallocation_progress",
    { p_instructor_id: id },
    service,
  );
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text).coverage;
};
const affected = (id = source) => affectedLearners(coverage(id));
const context = () => {
  const r = request("get_ops_replacement_context", { p_schedule_id: 100 });
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text).context;
};
const move = (id, instructor, date, start, end, reason = "ops_reschedule") => {
  const expected = JSON.parse(
    read(
      `SELECT jsonb_build_object('instructor_id',instructor_id,'date',date,'start_time',start_time,'end_time',end_time,'status',status) FROM "Schedule" WHERE id=${id};`,
    ),
  );
  return request("ops_apply_schedule_changes", {
    p_changes: [
      {
        id,
        instructor_id: instructor,
        date,
        start_time: start,
        end_time: end,
        expected,
      },
    ],
    p_reason_code: reason,
    p_responsible_party: "operations",
  });
};
const phase0 = readFileSync(
  "supabase/migrations/20261013121000_phase0_scheduling_rpcs.sql",
  "utf8",
);
const original = (name) =>
  phase0
    .match(
      new RegExp(`CREATE FUNCTION public\\.${name}\\([\\s\\S]*?END \\$\\$;`),
    )[0]
    .replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION");
// get_trainer_reallocation_context now calls trainer_available_at_class_time() /
// trainer_status_at(), defined in the SAME migration file just before it. Replay
// those prerequisites too (idempotent CREATE OR REPLACE / CREATE TABLE IF NOT
// EXISTS in the source), or this reset to the pre-Phase-1 boundary leaves them
// undefined in this isolated clone.
const classTimePrereqs = phase0.slice(
  phase0.indexOf("-- BEGIN class-time instructor eligibility"),
  phase0.indexOf("-- END class-time instructor eligibility") +
    "-- END class-time instructor eligibility".length,
);
const progress = readFileSync(
  "supabase/migrations/20261016140000_trainer_reallocation_progress.sql",
  "utf8",
)
  .match(
    /CREATE FUNCTION public\.get_trainer_reallocation_progress[\s\S]*?\$\$;/,
  )[0]
  .replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION");
const migration = readFileSync(
  "supabase/migrations/20261018100000_phase1_trainer_coverage_detection.sql",
  "utf8",
);
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
try {
  // Reproduce the pre-Phase-1 boundary even when the application is upgraded.
  // Only the isolated clone is changed; no historical migration is replayed.
  sql(
    sandbox.db,
    // A newline (not a space) between chunks: classTimePrereqs ends in a `--`
    // line comment, so joining it to the next statement on the same line would
    // silently comment that statement's first line out too.
    `${classTimePrereqs}
${original("get_trainer_coverage")}
${original("get_trainer_reallocation_context")}
${progress}
 DROP FUNCTION IF EXISTS public.trainer_coverage_signals(uuid); DROP FUNCTION IF EXISTS public.trainer_coverage_unavailable(text,boolean);
 DROP INDEX IF EXISTS public.phase1_detection_pair_idx;
 ALTER TABLE "Instructor" DROP CONSTRAINT instructor_status_check;
 ALTER TABLE "Instructor" ADD CONSTRAINT instructor_status_check CHECK(status IN ('active','on_break','inactive'));
 BEGIN; ${migration} COMMIT;
 TRUNCATE "Schedule",schedule_change_event,schedule_no_show CASCADE;
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
 (100,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${day(2)}','09:00','10:00','booked',false);`,
  );
  check("Active alone does not affect a currently assigned learner", () =>
    assert.equal(affected().learners.length, 0),
  );
  for (const status of ["inactive", "on_break", "suspended", "offboarded"]) {
    sql(
      sandbox.db,
      `UPDATE "Instructor" SET status='${status}' WHERE id_instructor='${source}';`,
    );
    check(
      `${status} automatically includes the assigned learner without tracking writes`,
      () => {
        assert.equal(affected().learners.length, 1);
        assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "0");
      },
    );
  }
  sql(
    sandbox.db,
    `UPDATE "Instructor" SET status='active' WHERE id_instructor='${source}';
 INSERT INTO instructor_leave_request(id,instructor_id,leave_type,from_date,to_date,all_day,status)
 VALUES('00000000-0000-4000-8000-000000000060','${source}','planned','${day(2)}','${day(2)}',true,'pending');`,
  );
  check("pending leave remains nonqualifying", () =>
    assert.equal(affected().learners.length, 0),
  );
  sql(sandbox.db, "UPDATE instructor_leave_request SET status='approved';");
  check("existing approved leave remains an independent detection path", () =>
    assert.equal(affected().learners.length, 1),
  );
  sql(sandbox.db, "UPDATE instructor_leave_request SET status='cancelled';");
  check("cancelled leave no longer affects the Active pair", () =>
    assert.equal(affected().learners.length, 0),
  );
  for (const [n, start, end] of [
    [1, "09:30", "10:30"],
    [2, "10:00", "11:00"],
    [3, "10:30", "11:30"],
  ]) {
    const r = move(100, source, day(2), start, end);
    assert.equal(r.status, 200, r.text);
    check(
      `${n} real committed reschedule(s): threshold uses Phase 0 events`,
      () => {
        assert.equal(
          read(
            "SELECT count(*) FROM schedule_change_event WHERE event_kind='reschedule';",
          ),
          String(n),
        );
        assert.equal(affected().learners.length, n === 3 ? 1 : 0);
      },
    );
  }
  check(
    "an Active source with three reschedules can search existing eligible replacements",
    () => {
      const c = context();
      assert.equal(c.detection_signals[0].reschedule_count, 3);
      assert.ok(findReplacements(c).candidates.length);
    },
  );
  check(
    "a no-op scheduling retry does not manufacture another reschedule",
    () => {
      const r = move(100, source, day(2), "10:30", "11:30");
      assert.equal(r.status, 200, r.text);
      assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "3");
    },
  );
  check("polling detection never appends events or duplicate learners", () => {
    for (let i = 0; i < 3; i++) assert.equal(affected().learners.length, 1);
    assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "3");
  });
  sql(
    sandbox.db,
    `INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng) VALUES('${other}','Other synthetic learner','910000000005',true,12.97,77.59);
 INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type) VALUES('00000000-0000-4000-8000-000000000031','${other}','00000000-0000-4000-8000-000000000010','active','half_paid','four_wheeler');
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
 (101,'${other}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000031','${day(3)}','09:00','10:00','booked',false),
 (102,'${learner}','${replacement}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000012','00000000-0000-4000-8000-000000000030','${day(4)}','09:00','10:00','booked',false);`,
  );
  check("counts cannot leak across learners or trainers", () => {
    assert.deepEqual(
      affected().learners.map((r) => r.learner.id),
      [learner],
    );
    assert.equal(affected(replacement).learners.length, 0);
  });
  sql(
    sandbox.db,
    "UPDATE enrollment SET payment_status='unpaid' WHERE id='00000000-0000-4000-8000-000000000030';",
  );
  check("incidents do not bypass existing enrollment/payment gates", () =>
    assert.equal(affected().learners.length, 0),
  );
  sql(
    sandbox.db,
    `UPDATE enrollment SET payment_status='half_paid' WHERE id='00000000-0000-4000-8000-000000000030';
 TRUNCATE schedule_change_event,schedule_no_show CASCADE;
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
 (200,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${day(-1)}','09:00','10:00','booked',false);
 INSERT INTO schedule_no_show(schedule_id,no_show_party,reported_by) VALUES(200,'learner','admin');`,
  );
  check("a learner-caused miss never attributes trainer fault", () =>
    assert.equal(affected().learners.length, 0),
  );
  sql(
    sandbox.db,
    "INSERT INTO schedule_no_show(schedule_id,no_show_party,reported_by) VALUES(100,'instructor','admin');",
  );
  check(
    "a mistaken future no-show report does not count before the class",
    () => assert.equal(affected().learners.length, 0),
  );
  sql(
    sandbox.db,
    "INSERT INTO schedule_no_show(schedule_id,no_show_party,reported_by) VALUES(200,'instructor','admin');",
  );
  check(
    "one explicit trainer no-show uses the existing immutable Phase 0 snapshot",
    () => {
      assert.equal(affected().learners.length, 1);
      assert.equal(coverage().detection_signals[0].trainer_missed_count, 1);
    },
  );
  const transfer = move(
    200,
    replacement,
    day(5),
    "09:00",
    "10:00",
    "trainer_unavailable",
  );
  assert.equal(transfer.status, 200, transfer.text);
  check(
    "later reassignment cannot move historical no-show blame onto the new trainer",
    () => {
      assert.equal(affected().learners.length, 1);
      assert.equal(affected(replacement).learners.length, 0);
    },
  );
  sql(
    sandbox.db,
    "UPDATE schedule_no_show SET status='dismissed' WHERE schedule_id=200 AND no_show_party='instructor';",
  );
  check("dismissed trainer reports are excluded without erasing history", () =>
    assert.equal(affected().learners.length, 0),
  );
  sql(
    sandbox.db,
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
 (300,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${day(-1)}','11:00','12:00','booked',false);
 BEGIN; SELECT set_config('phase0.change_context','{"source":"daily_closeout","initiator":"system","responsible_party":"unknown","reason_code":"stale_unstarted_class"}',true); UPDATE "Schedule" SET status='missed' WHERE id=300; COMMIT;`,
  );
  check(
    "automatic/unknown-cause missed outcome does not imply trainer fault",
    () => assert.equal(affected().learners.length, 0),
  );
  sql(
    sandbox.db,
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
 (301,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${day(-1)}','13:00','14:00','booked',false);
 BEGIN; SELECT set_config('phase0.change_context','{"source":"daily_closeout","initiator":"operations","responsible_party":"instructor","reason_code":"stale_unstarted_class"}',true); UPDATE "Schedule" SET status='missed' WHERE id=301; COMMIT;`,
  );
  check(
    "one explicitly instructor-attributed Phase 0 missed outcome qualifies",
    () => assert.equal(affected().learners.length, 1),
  );
  sql(
    sandbox.db,
    "INSERT INTO schedule_no_show(schedule_id,no_show_party,reported_by) VALUES(301,'instructor','admin');",
  );
  check(
    "the same missed class in both Phase 0 channels is counted once",
    () => {
      assert.equal(coverage().detection_signals[0].trainer_missed_count, 1);
      assert.equal(affected().learners.length, 1);
    },
  );
  check(
    "new helpers stay private to existing manager-checked coverage RPCs",
    () => {
      assert.notEqual(
        request(
          "trainer_coverage_signals",
          { p_instructor_id: source },
          service,
        ).status,
        200,
      );
      assert.notEqual(
        request("trainer_coverage_signals", { p_instructor_id: source }, token)
          .status,
        200,
      );
    },
  );
  console.log(`${checks} installed-schema Phase 1 detection checks passed.`);
} finally {
  await sandbox.cleanup();
}
