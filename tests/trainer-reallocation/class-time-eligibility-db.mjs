// node tests/trainer-reallocation/class-time-eligibility-db.mjs
// Installed-schema clone (real RPCs, network=none, synthetic rows only). The class-time
// eligibility SQL is applied to the clone FROM THE SHIPPED MIGRATION FILE, so the exact
// text that will be deployed is what is tested. The real local database is not touched.
//
// Proves, against the real database functions, that the standard Trainer Reallocation:
//  * discovers AND assigns an instructor with no polygon, or a vehicle / transmission /
//    language mismatch, when every mandatory check passes;
//  * judges the instructor at the AFFECTED CLASS time: status (recorded changes only, never
//    assumed), approved leave over any part of the class, a change during the class;
//  * independently re-checks at assignment (status changed after discovery);
//  * keeps every scheduling / payment / backup / gender rule;
//  * leaves leave-replacement (strict automatic) and Manual Recovery (manual) unchanged.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const { findAllInstructorReplacements, coverageQueueRows, inCoverageView } =
  await import(
    `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
  );
const migration = readFileSync(
  "supabase/migrations/20261013121000_phase0_scheduling_rpcs.sql",
  "utf8",
).replace(/\r\n/g, "\n");
const between = (from, to) => {
  const a = migration.indexOf(from);
  const b = migration.indexOf(to);
  assert.ok(a >= 0 && b > a, `markers not found: ${from}`);
  return migration.slice(a, b + to.length);
};
const definition = (name) => {
  const start = migration.search(
    new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${name}\\(`),
  );
  assert.ok(start >= 0, `definition not found: ${name}`);
  return migration.slice(start, migration.indexOf("$$;", start) + 3);
};

const sandbox = await installedSandbox(),
  actor = "00000000-0000-4000-8000-000000000001",
  learner = "00000000-0000-4000-8000-000000000020",
  enrollmentId = "00000000-0000-4000-8000-000000000030",
  source = "00000000-0000-4000-8000-000000000040",
  replacement = "00000000-0000-4000-8000-000000000041";
const ring =
  '[{"lat":12.9,"lng":77.5},{"lat":13,"lng":77.5},{"lat":13,"lng":77.7},{"lat":12.9,"lng":77.7},{"lat":12.9,"lng":77.5}]';
const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10),
  date = new Date(Date.now() + (48 + 5.5) * 3600000).toISOString().slice(0, 10),
  service = sandbox.token({ role: "service_role" });
// IST wall clock on the class date, as an absolute instant.
const at = (hhmm) =>
  `(('${date}'::date + time '${hhmm}') AT TIME ZONE 'Asia/Kolkata')`;
const run = (text) => sql(sandbox.db, text);
const read = (text) =>
  sql(sandbox.db, text, { readOnly: true })
    .split(/\r?\n/)
    .find((line) => !["BEGIN", "COMMIT", "SET", ""].includes(line));
const req = (name, body) =>
  sandbox.request(`/rest/v1/rpc/${name}`, {
    method: "POST",
    body,
    token: service,
  });
const ok = (r) => {
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text);
};
const snapshot = () =>
  ok(
    req("get_trainer_reallocation_context", {
      p_schedule_id: 100,
      p_today: today,
    }),
  );
const assignWith = (snap, slot, standard) =>
  req(standard ? "assign_trainer_slot_standard" : "assign_trainer_slot", {
    p_schedule_id: 100,
    p_replacement_id: replacement,
    p_date: slot.date,
    p_start: slot.start_time,
    p_end: slot.end_time,
    p_reason: "trainer_unavailable",
    p_actor: actor,
    p_today: today,
    p_fingerprint: snap.fingerprint,
  });
const classSlot = (snap) => snap.context.schedule;
const originalVehicle = read(
  `SELECT vehicle_type FROM enrollment WHERE id='${enrollmentId}';`,
);
const baseline = () =>
  run(
    `TRUNCATE "Schedule",trainer_reallocation,trainer_reallocation_event,schedule_change_event CASCADE;
     DELETE FROM instructor_status_schedule; DELETE FROM instructor_leave_request;
     DELETE FROM instructor_service_zones WHERE instructor_id='${replacement}';
     INSERT INTO instructor_service_zones(instructor_id,kind,coordinates,is_rough) VALUES('${replacement}','polygon','${ring}',false);
     UPDATE "Instructor" SET status='active',enabled=true,car_make='manual',car_mode='synthetic',languages=NULL WHERE id_instructor='${replacement}';
     UPDATE "Instructor" SET status='on_break',enabled=true WHERE id_instructor='${source}';
     UPDATE "Learner" SET coverage_preferences=NULL WHERE id='${learner}';
     UPDATE enrollment SET vehicle_type='${originalVehicle}' WHERE id='${enrollmentId}';
     DELETE FROM instructor_status_log WHERE instructor_id IN ('${replacement}','${source}');
     INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled)
     VALUES(100,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','${enrollmentId}','${date}','09:00','10:00','booked',false,true);`,
  );
// What the matcher shows and what the backend decides, for the instructor under test.
const view = () => {
  const snap = snapshot();
  const all = findAllInstructorReplacements(snap.context);
  const row = snap.context.instructors.find(
    (i) => i.id_instructor === replacement,
  );
  return {
    snap,
    all,
    mine: all.candidates.find((c) => c.id === replacement),
    flag: row.available_at_class_time,
    statusAtClass: row.status_at_class,
  };
};
const assigned = (r) => {
  assert.equal(ok(r).status, "reallocated");
  assert.equal(
    read(`SELECT instructor_id FROM "Schedule" WHERE id=100;`),
    replacement,
  );
};
const refused = (r, code) => {
  assert.notEqual(r.status, 200, "the backend must refuse");
  assert.match(r.text, new RegExp(code));
  assert.equal(
    read(`SELECT instructor_id FROM "Schedule" WHERE id=100;`),
    source,
  );
};
// A stale snapshot can be refused either by the ORIGINAL fingerprint check (inside
// phase0_original_assign_trainer_slot) or, now, by the new class-time check running
// first in the wrapper above it — whichever condition the stale state actually matches.
// Both are a correct refusal of stale state; only the specific message can differ.
const refusedStale = (r) => {
  assert.notEqual(r.status, 200, "the backend must refuse a stale snapshot");
  assert.match(r.text, /Availability changed|trainer_unavailable/);
  assert.equal(
    read(`SELECT instructor_id FROM "Schedule" WHERE id=100;`),
    source,
  );
};
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
// Rejection straight from the shared function, for each validation mode.
const rejection = (automatic, withAffected) =>
  read(
    `SELECT coalesce(public.phase0_assignment_rejection(s,'${replacement}',${automatic}${withAffected ? ",s" : ""}),'OK') FROM "Schedule" s WHERE s.id=100;`,
  );

try {
  run(
    `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  );
  // ---- apply the SHIPPED SQL to the clone --------------------------------
  // assign_trainer_slot KEEPS its original 9-argument signature (other migrations and
  // local scripts patch/hash it by that exact signature); only its BODY changes, so it
  // must still be dropped and recreated (CREATE, not CREATE OR REPLACE, in the file).
  // assign_trainer_slot_standard is a brand-new function alongside it.
  run(
    between(
      "-- BEGIN class-time instructor eligibility",
      "-- END class-time instructor eligibility",
    ),
  );
  run(
    `DROP FUNCTION IF EXISTS public.phase0_assignment_rejection(public."Schedule",uuid,boolean);
     DROP FUNCTION IF EXISTS public.phase0_assignment_rejection(public."Schedule",uuid,boolean,public."Schedule");
     DROP FUNCTION IF EXISTS public.assign_trainer_slot_standard(bigint,uuid,date,time without time zone,time without time zone,text,uuid,date,text);
     DROP FUNCTION IF EXISTS public.assign_trainer_slot(bigint,uuid,date,time without time zone,time without time zone,text,uuid,date,text);`,
  );
  run(definition("phase0_assignment_rejection"));
  run(definition("assign_trainer_slot"));
  run(definition("assign_trainer_slot_standard"));
  run(
    definition("get_trainer_reallocation_context").replace(
      "CREATE FUNCTION",
      "CREATE OR REPLACE FUNCTION",
    ),
  );
  run(
    `REVOKE ALL ON FUNCTION public.phase0_assignment_rejection(public."Schedule",uuid,boolean,public."Schedule") FROM PUBLIC,anon,authenticated,service_role;
     REVOKE ALL ON FUNCTION public.assign_trainer_slot(bigint,uuid,date,time,time,text,uuid,date,text) FROM PUBLIC,anon,authenticated;
     GRANT EXECUTE ON FUNCTION public.assign_trainer_slot(bigint,uuid,date,time,time,text,uuid,date,text) TO service_role;
     REVOKE ALL ON FUNCTION public.assign_trainer_slot_standard(bigint,uuid,date,time,time,text,uuid,date,text) FROM PUBLIC,anon,authenticated;
     GRANT EXECUTE ON FUNCTION public.assign_trainer_slot_standard(bigint,uuid,date,time,time,text,uuid,date,text) TO service_role;
     NOTIFY pgrst, 'reload schema';`,
  );
  await wait(2500); // let PostgREST reload its schema cache
  baseline();

  // ---- 1-4. Removed restrictions: discovered AND assigned -----------------
  for (const [label, setup] of [
    [
      "1. no verified service polygon",
      `DELETE FROM instructor_service_zones WHERE instructor_id='${replacement}';`,
    ],
    [
      "2. vehicle mismatch (no car details)",
      `UPDATE "Instructor" SET car_make=NULL,car_mode=NULL WHERE id_instructor='${replacement}';`,
    ],
    [
      "3. transmission mismatch",
      `UPDATE "Learner" SET coverage_preferences='{"transmission":"manual"}'::jsonb WHERE id='${learner}'; UPDATE "Instructor" SET car_make='automatic' WHERE id_instructor='${replacement}';`,
    ],
    [
      "4. language mismatch",
      `UPDATE "Learner" SET coverage_preferences='{"languages":["Kannada"]}'::jsonb WHERE id='${learner}'; UPDATE "Instructor" SET languages=ARRAY['English'] WHERE id_instructor='${replacement}';`,
    ],
    [
      "4b. two-wheeler enrollment",
      `UPDATE enrollment SET vehicle_type='two_wheeler' WHERE id='${enrollmentId}';`,
    ],
  ]) {
    baseline();
    run(setup);
    const v = view();
    check(`${label}: discovered with a slot and class-time eligible`, () => {
      assert.equal(v.flag, true);
      assert.ok(v.mine?.slots.length > 0);
    });
    check(`${label}: the standard assignment ACCEPTS it`, () =>
      assigned(assignWith(v.snap, v.mine.slots[0], true)),
    );
    baseline();
    run(setup);
    const strict = view();
    check(
      `${label}: without p_standard (Manual Recovery's reschedule) the old strict validation still refuses`,
      () => {
        const r = assignWith(strict.snap, strict.mine.slots[0], false);
        assert.notEqual(r.status, 200);
        assert.match(
          r.text,
          /location_outside_service_area|vehicle_mismatch|language_mismatch/,
        );
      },
    );
  }

  // ---- 5-6. Active now, not active at the class time -----------------------
  for (const [label, status] of [
    ["5. active now but INACTIVE at the class time", "inactive"],
    ["6. active now but ON BREAK during the class", "on_break"],
  ]) {
    baseline();
    run(
      `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',${at("06:00")},'${status}','test');`,
    );
    const v = view();
    check(`${label}: excluded entirely`, () => {
      assert.equal(v.flag, false);
      assert.equal(v.statusAtClass, status);
      assert.equal(v.mine, undefined, "their name must not be offered");
    });
    check(`${label}: the backend independently refuses`, () =>
      refused(
        assignWith(v.snap, classSlot(v.snap), true),
        "trainer_unavailable",
      ),
    );
  }

  // ---- 7, 12. Approved leave ---------------------------------------------
  for (const [label, from, to] of [
    ["7. approved leave over the whole class", "09:00", "10:00"],
    ["7b. approved leave over a larger window", "08:00", "12:00"],
    [
      "12. approved leave over only the first part of the class",
      "08:00",
      "09:30",
    ],
    [
      "12b. approved leave over only the last part of the class",
      "09:30",
      "11:00",
    ],
  ]) {
    baseline();
    run(
      `INSERT INTO instructor_leave_request(instructor_id,leave_type,from_date,to_date,all_day,start_time,end_time,status,unavailability_applied) VALUES('${replacement}','planned','${date}','${date}',false,'${from}','${to}','approved',false);`,
    );
    const v = view();
    check(`${label}: excluded entirely`, () => {
      assert.equal(v.flag, false);
      assert.equal(v.mine, undefined);
    });
    check(`${label}: the backend independently refuses`, () =>
      refused(
        assignWith(v.snap, classSlot(v.snap), true),
        "trainer_unavailable",
      ),
    );
  }
  baseline();
  run(
    `INSERT INTO instructor_leave_request(instructor_id,leave_type,from_date,to_date,all_day,start_time,end_time,status,unavailability_applied) VALUES('${replacement}','planned','${date}','${date}',true,NULL,NULL,'approved',false);`,
  );
  check(
    "7c. approved all-day leave and a leave without usable hours exclude the instructor",
    () => {
      assert.equal(view().flag, false);
      run(
        `DELETE FROM instructor_leave_request; INSERT INTO instructor_leave_request(instructor_id,leave_type,from_date,to_date,all_day,start_time,end_time,status,unavailability_applied) VALUES('${replacement}','planned','${date}','${date}',false,NULL,NULL,'approved',false);`,
      );
      assert.equal(view().flag, false);
    },
  );

  // ---- 8. Leave that is not approved, or does not overlap -------------------
  for (const status of ["pending", "rejected", "cancelled"]) {
    baseline();
    run(
      `INSERT INTO instructor_leave_request(instructor_id,leave_type,from_date,to_date,all_day,start_time,end_time,status,unavailability_applied) VALUES('${replacement}','planned','${date}','${date}',true,NULL,NULL,'${status}',false);`,
    );
    const v = view();
    check(
      `8. ${status} leave does not exclude, and the instructor is assigned`,
      () => {
        assert.equal(v.flag, true);
        assert.ok(v.mine?.slots.length > 0);
        assigned(assignWith(v.snap, v.mine.slots[0], true));
      },
    );
  }
  baseline();
  run(
    `INSERT INTO instructor_leave_request(instructor_id,leave_type,from_date,to_date,all_day,start_time,end_time,status,unavailability_applied) VALUES('${replacement}','planned','${date}','${date}',false,'08:00','09:00','approved',false);`,
  );
  check(
    "12c. approved leave that only TOUCHES the class start is eligible at the class time and assignable: no overlap, and the travel gap is not applied to Trainer Reallocation",
    () => {
      const v = view();
      assert.equal(v.flag, true);
      assigned(assignWith(v.snap, classSlot(v.snap), true));
    },
  );

  // ---- 9-11. Recorded status changes ---------------------------------------
  baseline();
  run(
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${replacement}';`,
  );
  check(
    "9a. without a recorded return an ON BREAK instructor is excluded (never assumed to return)",
    () => {
      const v = view();
      assert.equal(v.flag, false);
      assert.equal(v.mine, undefined);
      refused(
        assignWith(v.snap, classSlot(v.snap), true),
        "trainer_unavailable",
      );
    },
  );
  run(
    `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',${at("06:00")},'active','test');`,
  );
  {
    const v = view();
    check(
      "9. ON BREAK now, recorded return before the class: listed and assigned",
      () => {
        assert.equal(v.flag, true);
        assert.equal(v.statusAtClass, "active");
        assert.ok(v.mine?.slots.length > 0);
        assigned(assignWith(v.snap, v.mine.slots[0], true));
      },
    );
  }
  baseline();
  run(
    `UPDATE "Instructor" SET status='inactive',enabled=false WHERE id_instructor='${replacement}';`,
  );
  run(
    `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',${at("06:00")},'active','test');`,
  );
  {
    const v = view();
    check(
      "10. INACTIVE now, recorded activation before the class: listed and assigned",
      () => {
        assert.equal(v.flag, true);
        assert.ok(v.mine?.slots.length > 0);
        assigned(assignWith(v.snap, v.mine.slots[0], true));
      },
    );
  }
  baseline();
  run(
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${replacement}';`,
  );
  run(
    `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',${at("09:30")},'active','test');`,
  );
  check(
    "11. a break that ends DURING the class excludes the instructor",
    () => {
      const v = view();
      assert.equal(v.flag, false);
      assert.equal(v.mine, undefined);
      refused(
        assignWith(v.snap, classSlot(v.snap), true),
        "trainer_unavailable",
      );
    },
  );
  baseline();
  run(
    `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',${at("09:30")},'on_break','test');`,
  );
  check(
    "11b. a break that STARTS during the class excludes the instructor",
    () => {
      const v = view();
      assert.equal(v.flag, false);
      assert.equal(v.mine, undefined);
    },
  );
  baseline();
  run(
    `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',${at("10:00")},'on_break','test');`,
  );
  check(
    "11c. a change that takes effect exactly when the class ENDS does not affect it",
    () => assert.equal(view().flag, true),
  );
  baseline();
  run(
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${replacement}';`,
  );
  run(
    `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',now() - interval '1 day','active','test');`,
  );
  check(
    "11d. a recorded return whose time has already passed (status never updated) still counts",
    () => assert.equal(view().flag, true),
  );
  baseline();
  run(
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${replacement}';`,
  );
  run(
    `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',${at("06:00")},'active','test');`,
  );
  run(
    `UPDATE "Instructor" SET status='inactive',enabled=false WHERE id_instructor='${replacement}';`,
  );
  check(
    "11e. a later REAL status change supersedes an earlier recorded return",
    () => {
      const v = view();
      assert.equal(v.flag, false);
      assert.equal(v.statusAtClass, "inactive");
    },
  );

  // ---- 13. Changed after discovery ------------------------------------------
  baseline();
  {
    const discovered = view();
    check("13. setup: discovered and assignable", () =>
      assert.ok(discovered.mine?.slots.length > 0),
    );
    run(
      `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${replacement}';`,
    );
    check(
      "13a. status changed after discovery: the stale snapshot is refused",
      () =>
        refusedStale(
          assignWith(discovered.snap, discovered.mine.slots[0], true),
        ),
    );
    check(
      "13b. ...and a fresh snapshot is refused by the independent class-time check",
      () => {
        const fresh = snapshot();
        refused(
          assignWith(fresh, classSlot(fresh), true),
          "trainer_unavailable",
        );
      },
    );
  }
  baseline();
  {
    const discovered = view();
    run(
      `INSERT INTO instructor_leave_request(instructor_id,leave_type,from_date,to_date,all_day,start_time,end_time,status,unavailability_applied) VALUES('${replacement}','emergency','${date}','${date}',true,NULL,NULL,'approved',false);`,
    );
    check(
      "13c. approved leave added after discovery is refused, stale and fresh",
      () => {
        refusedStale(
          assignWith(discovered.snap, discovered.mine.slots[0], true),
        );
        const fresh = snapshot();
        refused(
          assignWith(fresh, classSlot(fresh), true),
          "trainer_unavailable",
        );
      },
    );
  }

  // ---- 14. Scheduling conflict ------------------------------------------------
  // The overlap check in phase0_assignment_rejection is scoped by instructor+date, not
  // learner, so a second class for the SAME learner/enrollment at the replacement's
  // instructor on the same day is enough to prove the conflict is still enforced.
  baseline();
  run(
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled)
     VALUES(200,'${learner}','${replacement}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','${enrollmentId}','${date}','09:00','10:00','booked',false,true);`,
  );
  {
    const v = view();
    check(
      "14. a scheduling conflict at the class time is listed with no slot and refused by the backend",
      () => {
        assert.equal(v.flag, true, "eligible, but busy");
        assert.deepEqual(v.mine.slots, []);
        refused(
          assignWith(v.snap, classSlot(v.snap), true),
          "no_available_slot",
        );
      },
    );
  }

  // ---- 14b. The travel gap never blocks a FREE time ---------------------------
  // The instructor teaches ANOTHER learner right up to the affected class. The 15-minute
  // gap used to refuse the class's own time; Trainer Reallocation now validates real
  // overlaps only, while every other flow keeps the gap.
  baseline();
  run(
    `UPDATE app_settings SET value=jsonb_set(value,'{instructor_gap_minutes}','15') WHERE key='booking_flow';
     INSERT INTO "Learner"(id,name,phone,enabled) VALUES('00000000-0000-4000-8000-000000000099','Other learner','919999991099',true) ON CONFLICT DO NOTHING;
     INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type,unlocked_lessons) VALUES('00000000-0000-4000-8000-000000000098','00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000010','active','half_paid','four_wheeler',ARRAY[1,2]) ON CONFLICT DO NOTHING;
     INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled)
     VALUES(201,'00000000-0000-4000-8000-000000000099','${replacement}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000098','${date}','08:00','09:00','booked',false,true);`,
  );
  {
    const v = view();
    check(
      "14b. back-to-back with another learner: strict validation still applies the gap",
      () => assert.equal(rejection(true, false), "no_available_slot"),
    );
    check("14b. ...but the reallocation validation accepts the free time", () =>
      assert.equal(rejection(true, true), "OK"),
    );
    check(
      "14b. the matcher offers the affected class's own time and the backend assigns it",
      () => {
        assert.ok(
          v.mine.slots.some(
            (x) => x.date === date && x.start_time.startsWith("09:00"),
          ),
          "the class's own time must be offered",
        );
        assigned(assignWith(v.snap, classSlot(v.snap), true));
      },
    );
  }
  // A REAL overlap is still refused.
  baseline();
  run(
    `INSERT INTO "Learner"(id,name,phone,enabled) VALUES('00000000-0000-4000-8000-000000000099','Other learner','919999991099',true) ON CONFLICT DO NOTHING;
     INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type,unlocked_lessons) VALUES('00000000-0000-4000-8000-000000000098','00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000010','active','half_paid','four_wheeler',ARRAY[1,2]) ON CONFLICT DO NOTHING;
     INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled)
     VALUES(202,'00000000-0000-4000-8000-000000000099','${replacement}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000098','${date}','08:30','09:30','booked',false,true);`,
  );
  check(
    "14b. a real overlap is still refused by the reallocation validation",
    () => assert.equal(rejection(true, true), "no_available_slot"),
  );

  // ---- 15. Nobody assignable -----------------------------------------------------
  baseline();
  run(
    `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',${at("06:00")},'inactive','test');`,
  );
  {
    const v = view();
    check(
      "15. nobody assignable: No Replacement Found (not Pending) and the case can be created",
      () => {
        assert.equal(v.all.candidates.filter((c) => c.slots.length).length, 0);
        const [row] = coverageQueueRows(
          [
            {
              instructor: v.snap.context.instructors.find(
                (i) => i.id_instructor === source,
              ),
              learners: [
                {
                  learner: v.snap.context.learner,
                  coverageStatus: "pending",
                  schedules: [v.snap.context.schedule],
                  risk: "Reallocation Required",
                  reallocationStatus: "Reallocation Required",
                },
              ],
              cases: [],
              history: [],
            },
          ],
          new Map([[100, v.all]]),
        );
        assert.equal(inCoverageView(row, "no_replacement"), true);
        assert.equal(inCoverageView(row, "pending"), false);
        const created = ok(
          req("mark_trainer_no_replacement", {
            p_schedule_id: 100,
            p_fingerprint: v.snap.fingerprint,
            p_actor: actor,
            p_today: today,
            p_reason: '{"outcome":"nobody_available"}',
          }),
        );
        assert.equal(created.status, "no_replacement");
        assert.equal(
          read(
            `SELECT status FROM trainer_reallocation WHERE schedule_id=100;`,
          ),
          "no_replacement",
        );
      },
    );
  }

  // ---- 16. Other flows keep their validation ------------------------------------
  baseline();
  run(
    `DELETE FROM instructor_service_zones WHERE instructor_id='${replacement}';`,
  );
  check(
    "16a. leave replacement (strict automatic mode) still refuses a missing polygon",
    () => assert.equal(rejection(true, false), "location_outside_service_area"),
  );
  check(
    "16b. the same instructor is accepted only by the standard reallocation mode",
    () => assert.equal(rejection(true, true), "OK"),
  );
  check(
    "16c. Manual Recovery's manual mode never required a polygon (unchanged)",
    () => assert.equal(rejection(false, false), "OK"),
  );
  baseline();
  run(
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${replacement}';`,
  );
  run(
    `INSERT INTO instructor_status_schedule(instructor_id,effective_at,new_status,recorded_by) VALUES('${replacement}',${at("06:00")},'active','test');`,
  );
  check(
    "16d. current status still decides for leave replacement and Manual Recovery (recorded returns are ignored there)",
    () => {
      assert.equal(rejection(true, false), "trainer_unavailable");
      assert.equal(rejection(false, false), "trainer_unavailable");
      assert.equal(rejection(true, true), "OK");
    },
  );
  baseline();
  run(
    `UPDATE "Learner" SET coverage_preferences='{"languages":["Kannada"]}'::jsonb WHERE id='${learner}'; UPDATE "Instructor" SET car_make='automatic',languages=ARRAY['English'] WHERE id_instructor='${replacement}';`,
  );
  check(
    "16e. strict mode still refuses vehicle / language; the standard mode does not",
    () => {
      assert.match(
        rejection(true, false),
        /vehicle_mismatch|language_mismatch/,
      );
      assert.equal(rejection(true, true), "OK");
    },
  );
  baseline();
  run(
    `UPDATE "Instructor" SET is_company_instructor=true WHERE id_instructor='${replacement}';`,
  );
  check(
    "16f. a company-backup instructor is still refused in the standard mode",
    () => {
      assert.equal(rejection(true, true), "customer_preference_mismatch");
      run(
        `UPDATE "Instructor" SET is_company_instructor=false WHERE id_instructor='${replacement}';`,
      );
    },
  );

  // ---- the new objects themselves ------------------------------------------------
  baseline();
  check(
    "the class-time function is deterministic input only (no clock): the context fingerprint is stable",
    () => {
      const a = snapshot().fingerprint;
      const b = snapshot().fingerprint;
      assert.equal(a, b);
    },
  );
  check(
    "the new functions are internal: not executable by the API roles",
    () => {
      for (const fn of [
        "public.trainer_status_at(uuid,timestamptz)",
        "public.trainer_available_at_class_time(uuid,date,time,time)",
        "public.trainer_recorded_status_changes(uuid)",
      ])
        assert.equal(
          read(
            `SELECT has_function_privilege('authenticated','${fn}','EXECUTE') OR has_function_privilege('anon','${fn}','EXECUTE') OR has_function_privilege('service_role','${fn}','EXECUTE');`,
          ),
          "f",
          fn,
        );
    },
  );
  console.log(
    `${checks} installed-schema class-time eligibility checks passed.`,
  );
} finally {
  await sandbox.cleanup();
}
