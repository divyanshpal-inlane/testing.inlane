// node tests/trainer-reallocation/broad-discovery-db.mjs
// Installed-schema clone (real RPCs, network=none, synthetic rows only).
// Proves, against the REAL assignment backend, that:
//  1. the broad search LISTS (with slots) an instructor the old filters excluded;
//  2. the existing assign_trainer_slot still re-validates and REFUSES what its
//     automatic mode enforces (service area, vehicle / transmission, language),
//     with the real reason and without changing the class;
//  3. an instructor who passes everything is assigned (positive control, so the
//     refusals above are caused by those rules and not by a bad call).
import assert from "node:assert/strict";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const { findAllInstructorReplacements, findReplacements } = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const sandbox = await installedSandbox(),
  actor = "00000000-0000-4000-8000-000000000001",
  learner = "00000000-0000-4000-8000-000000000020",
  source = "00000000-0000-4000-8000-000000000040",
  replacement = "00000000-0000-4000-8000-000000000041";
const ring =
  '[{"lat":12.9,"lng":77.5},{"lat":13,"lng":77.5},{"lat":13,"lng":77.7},{"lat":12.9,"lng":77.7},{"lat":12.9,"lng":77.5}]';
const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10),
  date = new Date(Date.now() + (48 + 5.5) * 3600000).toISOString().slice(0, 10),
  service = sandbox.token({ role: "service_role" });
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
const run = (text) => sql(sandbox.db, text);
const read = (text) =>
  sql(sandbox.db, text, { readOnly: true })
    .split(/\r?\n/)
    .find((line) => !["BEGIN", "COMMIT", "SET", ""].includes(line));
const snapshot = () =>
  ok(
    req("get_trainer_reallocation_context", {
      p_schedule_id: 100,
      p_today: today,
    }),
  );
const assign = (snap, slot) =>
  req("assign_trainer_slot", {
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
const reset = () =>
  run(
    `TRUNCATE "Schedule",trainer_reallocation,trainer_reallocation_event,schedule_change_event CASCADE;
     INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled)
     VALUES(100,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${date}','09:00','10:00','booked',false,true);`,
  );
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
const search = () => {
  const snap = snapshot();
  const all = findAllInstructorReplacements(snap.context);
  const strict = findReplacements(snap.context);
  const mine = all.candidates.find((c) => c.id === replacement);
  return { snap, all, strict, mine };
};
const classUnchanged = () =>
  assert.equal(
    read(`SELECT instructor_id FROM "Schedule" WHERE id=100;`),
    source,
  );
const refused = (r, code) => {
  assert.notEqual(r.status, 200, "the backend must refuse");
  assert.match(r.text, new RegExp(code));
  classUnchanged();
  assert.equal(
    read(
      `SELECT count(*) FROM trainer_reallocation_event WHERE status='reallocated';`,
    ),
    "0",
  );
};
try {
  // The clone is the INSTALLED schema, whose policy function may still demand the
  // retired risk keys; the revised policy ignores them, so both work.
  run(
    `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
     UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';`,
  );
  reset();
  check(
    "the installed assignment RPC validates in the strict automatic mode",
    () =>
      assert.equal(
        read(
          `SELECT (pg_get_functiondef(p.oid) ~ 'phase0_assignment_rejection\\(target,\\s*p_replacement_id,\\s*true') FROM pg_proc p WHERE p.proname='assign_trainer_slot';`,
        ),
        "t",
      ),
  );
  check(
    "baseline: an in-polygon, matching instructor is listed and has the class time",
    () => {
      const { mine, strict } = search();
      assert.ok(mine?.slots.length > 0);
      assert.equal(mine.inServiceArea, true);
      assert.ok(strict.candidates.some((c) => c.id === replacement));
    },
  );

  // 1. Outside the verified polygon.
  run(
    `DELETE FROM instructor_service_zones WHERE instructor_id='${replacement}';`,
  );
  {
    const { snap, all, strict, mine } = search();
    check(
      "outside the polygon: listed with a slot and no Matching Area; the strict search drops them",
      () => {
        assert.equal(all.marketSearchComplete, true);
        assert.ok(mine?.slots.length > 0);
        assert.equal(mine.inServiceArea, false);
        assert.ok(!strict.candidates.some((c) => c.id === replacement));
      },
    );
    check(
      "outside the polygon: the real backend still refuses (location_outside_service_area) and nothing changes",
      () =>
        refused(assign(snap, mine.slots[0]), "location_outside_service_area"),
    );
  }
  run(
    `INSERT INTO instructor_service_zones(instructor_id,kind,coordinates,is_rough) VALUES('${replacement}','polygon','${ring}',false);`,
  );

  // 2. Vehicle / transmission mismatch.
  run(
    `UPDATE "Instructor" SET car_make='automatic' WHERE id_instructor='${replacement}';`,
  );
  {
    const { snap, strict, mine } = search();
    check(
      "transmission mismatch: listed with a slot; the strict search drops them",
      () => {
        assert.ok(mine?.slots.length > 0);
        assert.ok(!strict.candidates.some((c) => c.id === replacement));
      },
    );
    check(
      "transmission mismatch: the real backend still refuses (vehicle_mismatch) and nothing changes",
      () => refused(assign(snap, mine.slots[0]), "vehicle_mismatch"),
    );
  }
  run(
    `UPDATE "Instructor" SET car_make='manual' WHERE id_instructor='${replacement}';`,
  );

  // 3. Language mismatch.
  run(
    `UPDATE "Learner" SET coverage_preferences='{"languages":["Kannada"]}'::jsonb WHERE id='${learner}';
     UPDATE "Instructor" SET languages=ARRAY['English'] WHERE id_instructor='${replacement}';`,
  );
  {
    const { snap, strict, mine } = search();
    check(
      "language mismatch: listed with a slot; the strict search drops them",
      () => {
        assert.ok(mine?.slots.length > 0);
        assert.ok(!strict.candidates.some((c) => c.id === replacement));
      },
    );
    check(
      "language mismatch: the real backend still refuses (language_mismatch) and nothing changes",
      () => refused(assign(snap, mine.slots[0]), "language_mismatch"),
    );
  }
  run(
    `UPDATE "Learner" SET coverage_preferences=NULL WHERE id='${learner}';
     UPDATE "Instructor" SET languages=NULL WHERE id_instructor='${replacement}';`,
  );

  // 4. A listed instructor with no free time (a calendar restriction, not approved
  //    leave: see below) has no slot to send, and the backend's own scheduling
  //    check agrees.
  run(
    `UPDATE "Instructor" SET unavailability='[{"start_date":"${today}","end_date":"${date}","range_all_day":true}]'::jsonb WHERE id_instructor='${replacement}';`,
  );
  {
    const { all, mine } = search();
    check(
      "a calendar restriction: listed with NO slot and the real reason; nobody is assignable",
      () => {
        assert.deepEqual(mine.slots, []);
        assert.match(mine.unassignableReasons.join(" "), /leave|unavailab/i);
        assert.equal(all.candidates.filter((c) => c.slots.length).length, 0);
      },
    );
  }
  run(
    `UPDATE "Instructor" SET unavailability='[]'::jsonb WHERE id_instructor='${replacement}';`,
  );
  // Approved leave over the affected class now EXCLUDES the instructor ENTIRELY
  // (judged at the class time; see the dedicated class-time-eligibility-db.mjs
  // suite for exhaustive coverage) — they are never merely "listed with no slot".
  run(
    `INSERT INTO instructor_leave_request(instructor_id,from_date,to_date,all_day,status)
     VALUES('${replacement}','${today}','${date}',true,'approved');`,
  );
  check(
    "approved leave over the affected class excludes the instructor entirely, not merely their slot",
    () => {
      const { all } = search();
      assert.equal(
        all.candidates.some((c) => c.id === replacement),
        false,
      );
    },
  );
  run(
    `DELETE FROM instructor_leave_request WHERE instructor_id='${replacement}';`,
  );

  // 5. Positive control: everything valid, the same call is accepted.
  {
    const { snap, mine } = search();
    check(
      "positive control: an instructor who passes every rule is assigned by the same call",
      () => {
        assert.ok(mine?.slots.length > 0);
        const result = ok(assign(snap, mine.slots[0]));
        assert.equal(result.status, "reallocated");
        assert.equal(
          read(`SELECT instructor_id FROM "Schedule" WHERE id=100;`),
          replacement,
        );
      },
    );
  }
  console.log(`${checks} installed-schema broad-discovery checks passed.`);
} finally {
  await sandbox.cleanup();
}
