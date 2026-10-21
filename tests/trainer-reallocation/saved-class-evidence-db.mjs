// Installed LOCAL schema -> existing context RPC -> canonical matcher. All
// synthetic writes stay in a schema-only network=none clone; never production.
import assert from "node:assert/strict";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const { findReplacements } = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const sandbox = await installedSandbox();
// See detection-db.mjs: schema-only clone lacks the trainer_coverage
// app_settings row that 20261021140000_phase1_stuck_and_sla.sql seeds; the
// coverage RPCs this test exercises now require it unconditionally.
sql(
  sandbox.db,
  `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
);
const source = "00000000-0000-4000-8000-000000000040";
const replacement = "00000000-0000-4000-8000-000000000041";
const other = "00000000-0000-4000-8000-000000000021";
const day = (n) =>
  new Date(Date.now() + (n * 24 + 5.5) * 3600000).toISOString().slice(0, 10);
const today = day(0),
  future = day(300);
const read = () =>
  JSON.parse(
    sql(
      sandbox.db,
      `SELECT public.get_trainer_reallocation_context(100,'${today}'::date);`,
      { readOnly: true },
    )
      .split(/\r?\n/)
      .find((line) => line.startsWith("{")),
  );
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
try {
  sql(
    sandbox.db,
    `TRUNCATE "Schedule",schedule_change_event CASCADE;
    UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';
    DELETE FROM schedule_preferences;
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
    VALUES(100,'00000000-0000-4000-8000-000000000020','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${future}','07:30','08:30','booked',false);`,
  );
  check(
    "far-future existing appointment is searchable without changing the new-booking horizon",
    () => {
      const c = read().context;
      assert.deepEqual(c.evidence_dates, [future]);
      assert.equal(c.config.booking_days_ahead, 10);
      assert.ok(c.schedules.some((s) => s.id === 100));
      const r = findReplacements(c);
      assert.equal(r.marketSearchComplete, true);
      assert.equal(r.candidates.length, 1);
      assert.equal(r.candidates[0].slots[0].date, future);
      assert.equal(r.candidates[0].slots[0].start_time, "07:30:00");
    },
  );
  const initialFingerprint = read().fingerprint;
  sql(
    sandbox.db,
    `INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng)
    VALUES('${other}','Other synthetic learner','910000000005',true,12.97,77.59);
    INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type)
    VALUES('00000000-0000-4000-8000-000000000031','${other}','00000000-0000-4000-8000-000000000010','active','full_paid','four_wheeler');
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
    SELECT 200,'${other}','${replacement}',course_id,lesson_id,'00000000-0000-4000-8000-000000000031','${future}',start_time,end_time,'booked',false FROM "Schedule" WHERE id=100;`,
  );
  check(
    "all bookings on the exact saved date are loaded, block candidates and change the fingerprint",
    () => {
      const snapshot = read();
      assert.notEqual(snapshot.fingerprint, initialFingerprint);
      assert.ok(snapshot.context.schedules.some((s) => s.id === 200));
      const r = findReplacements(snapshot.context);
      assert.equal(r.marketSearchComplete, true);
      assert.equal(r.candidates.length, 0);
    },
  );
  sql(
    sandbox.db,
    `DELETE FROM "Schedule" WHERE id=200;
    INSERT INTO instructor_leave_request(id,instructor_id,leave_type,from_date,to_date,all_day,status,reason,unavailability_applied)
    VALUES('00000000-0000-4000-8000-000000000060','${replacement}','planned','${future}','${future}',true,'approved','Synthetic future leave',true);`,
  );
  check(
    "approved leave beyond the rolling horizon is loaded and excludes the instructor",
    () => {
      const c = read().context;
      assert.ok(
        c.leaves.some(
          (l) => l.instructor_id === replacement && l.from_date === future,
        ),
      );
      const r = findReplacements(c);
      assert.equal(r.marketSearchComplete, true);
      assert.equal(r.candidates.length, 0);
    },
  );
  sql(
    sandbox.db,
    `DELETE FROM instructor_leave_request;
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
    SELECT 201,'${other}','${replacement}',course_id,lesson_id,'00000000-0000-4000-8000-000000000031','${day(2)}',start_time,end_time,'booked',false FROM "Schedule" WHERE id=100;
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
    SELECT 202,'${other}','${replacement}',course_id,lesson_id,'00000000-0000-4000-8000-000000000031','${day(301)}',start_time,end_time,'booked',false FROM "Schedule" WHERE id=100;`,
  );
  check(
    "normal rolling evidence is retained without expanding into unrelated future dates",
    () => {
      const c = read().context;
      assert.ok(c.schedules.some((s) => s.id === 201));
      assert.ok(!c.schedules.some((s) => s.id === 202));
      assert.equal(findReplacements(c).candidates.length, 1);
    },
  );
  console.log(
    `${checks} saved-class evidence DB checks passed; only isolated synthetic data written.`,
  );
} finally {
  await sandbox.cleanup();
}
