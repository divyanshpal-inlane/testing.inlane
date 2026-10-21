// Actual installed context RPC -> canonical matcher -> existing atomic commit.
// Schema-only, network-isolated synthetic clone. No application/customer writes.
import assert from "node:assert/strict";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const { findReplacements } = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const sandbox = await installedSandbox();
// See detection-db.mjs: schema-only clone lacks the trainer_coverage
// app_settings row that 20261021140000_phase1_stuck_and_sla.sql seeds;
// get_ops_replacement_context -> get_trainer_reallocation_context now
// requires it unconditionally.
sql(
  sandbox.db,
  `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
);
const source = "00000000-0000-4000-8000-000000000040",
  replacement = "00000000-0000-4000-8000-000000000041",
  learner = "00000000-0000-4000-8000-000000000020";
const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10),
  date = new Date(Date.now() + (48 + 5.5) * 3600000).toISOString().slice(0, 10);
const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
const token = sandbox.token({
  sub: "00000000-0000-4000-8000-000000000001",
  phone: "910000000001",
  role: "authenticated",
});
const request = (rpc, body) =>
  sandbox.request(`/rest/v1/rpc/${rpc}`, { method: "POST", token, body });
const read = (text) =>
  sql(sandbox.db, text, { readOnly: true })
    .split(/\r?\n/)
    .find((s) => !["BEGIN", "COMMIT", "SET", ""].includes(s));
const context = () => {
  const r = request("get_ops_replacement_context", { p_schedule_id: 100 });
  assert.equal(r.status, 200, r.text);
  const c = JSON.parse(r.text).context;
  c.coverage_config = { ...c.coverage_config, search_days: 2 };
  return c;
};
const search = () => findReplacements(context());
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
try {
  sql(
    sandbox.db,
    `TRUNCATE "Schedule",schedule_change_event,schedule_preferences CASCADE;
    UPDATE app_settings SET value=jsonb_set(value,'{instructor_gap_minutes}','0') WHERE key='booking_flow';
    UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';
    UPDATE "Instructor" SET languages=ARRAY['Kannada'],max_daily_classes=3,
      unavailability='[{"booked_date":"${date}","booked_start_time":"06:00","booked_end_time":"07:00"}]' WHERE id_instructor='${replacement}';
    UPDATE "Learner" SET coverage_preferences='{"languages":["Kannada"],"transmission":"manual"}' WHERE id='${learner}';
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
      VALUES(100,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${date}','09:00','10:00','booked',false);
    INSERT INTO schedule_preferences(learner_id,day_of_week,time_slot) VALUES('${learner}',${weekday},'6-9');
    INSERT INTO "Instructor Unavailability"(instructor_id,booked_date,booked_start_time,booked_end_time) VALUES('${replacement}','${date}','08:00','20:00');`,
  );
  check(
    "installed RPC supplies saved selections and both instructor unavailability sources",
    () => {
      const c = context();
      assert.ok(
        c.preferences.some(
          (p) => p.day_of_week === weekday && p.time_slot === "6-9",
        ),
      );
      assert.ok(
        c.instructors.find((i) => i.id_instructor === replacement)
          .unavailability.length >= 2,
      );
    },
  );
  check("only the actual common 07:00–08:00 slot survives all settings", () => {
    const r = search();
    assert.equal(r.candidates.length, 1);
    assert.deepEqual(r.candidates[0].slots, [
      { date, start_time: "07:00", end_time: "08:00", preferred: true },
    ]);
  });
  sql(
    sandbox.db,
    `UPDATE "Instructor Unavailability" SET booked_start_time='06:00' WHERE instructor_id='${replacement}';`,
  );
  check(
    "availability on other days/times does not rescue a selected-slot mismatch",
    () => assert.equal(search().candidates.length, 0),
  );
  sql(
    sandbox.db,
    `UPDATE "Instructor Unavailability" SET booked_start_time='08:00' WHERE instructor_id='${replacement}'; UPDATE "Instructor" SET languages=ARRAY['English'] WHERE id_instructor='${replacement}';`,
  );
  check(
    "saved instructor language compatibility is required in addition to timing",
    () => assert.equal(search().candidates.length, 0),
  );
  sql(
    sandbox.db,
    `UPDATE "Instructor" SET languages=ARRAY['Kannada'],max_daily_classes=0 WHERE id_instructor='${replacement}';`,
  );
  check("saved instructor capacity is required in addition to timing", () =>
    assert.equal(search().candidates.length, 0),
  );
  sql(
    sandbox.db,
    `UPDATE "Instructor" SET max_daily_classes=3 WHERE id_instructor='${replacement}';
    INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng) VALUES('00000000-0000-4000-8000-000000000021','Other synthetic learner','910000000005',true,12.97,77.59);
    INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type) VALUES('00000000-0000-4000-8000-000000000031','00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000010','active','full_paid','four_wheeler');
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
      (200,'00000000-0000-4000-8000-000000000021','${replacement}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000031','${date}','07:00','08:00','booked',false);`,
  );
  check(
    "an actual booking removes the instructor even though other free slots exist",
    () => assert.equal(search().candidates.length, 0),
  );
  check(
    "existing Phase 0 commit also rejects the occupied selected slot atomically",
    () => {
      const r = request("ops_apply_schedule_changes", {
        p_changes: [
          {
            id: 100,
            instructor_id: replacement,
            date,
            start_time: "07:00",
            end_time: "08:00",
            expected: {
              instructor_id: source,
              date,
              start_time: "09:00:00",
              end_time: "10:00:00",
              status: "booked",
            },
          },
        ],
        p_reason_code: "trainer_unavailable",
        p_responsible_party: "operations",
      });
      assert.notEqual(r.status, 200);
      assert.equal(
        read(
          `SELECT instructor_id='${source}'::uuid FROM "Schedule" WHERE id=100;`,
        ),
        "t",
      );
      assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "0");
    },
  );
  sql(
    sandbox.db,
    `DELETE FROM schedule_preferences WHERE learner_id='${learner}';`,
  );
  check(
    "missing choices cannot bypass a conflict at the DB-saved class time",
    () => {
      const r = search();
      assert.equal(r.availabilitySource, "scheduled_class");
      assert.equal(r.candidates.length, 0); // Saved 09–10 is blocked by instructor settings.
      assert.match(JSON.stringify(r.reasons), /No available slot/);
    },
  );
  sql(
    sandbox.db,
    `UPDATE "Instructor Unavailability" SET booked_start_time='10:00' WHERE instructor_id='${replacement}';`,
  );
  check(
    "the exact persisted class supplies missing timing without writing guessed preferences",
    () => {
      const r = search();
      assert.equal(r.availabilitySource, "scheduled_class");
      assert.equal(r.candidates.length, 1);
      assert.deepEqual(r.candidates[0].slots, [
        {
          date,
          start_time: "09:00:00",
          end_time: "10:00:00",
          preferred: false,
        },
      ]);
      assert.equal(
        read(
          `SELECT count(*) FROM schedule_preferences WHERE learner_id='${learner}';`,
        ),
        "0",
      );
      assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "0");
    },
  );
  console.log(
    `${checks} installed-schema selected-availability checks passed (${today}); synthetic data only.`,
  );
} finally {
  await sandbox.cleanup();
}
