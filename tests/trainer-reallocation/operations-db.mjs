// Actual installed-schema clone; synthetic rows and network-isolated sidecars.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const {
  findBestReplacements,
  findReplacements,
  affectedLearners,
  buildCoverageProgress,
  coverageQueueRows,
  inCoverageView,
} = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const sandbox = await installedSandbox(),
  actor = "00000000-0000-4000-8000-000000000001",
  learner = "00000000-0000-4000-8000-000000000020",
  source = "00000000-0000-4000-8000-000000000040",
  replacement = "00000000-0000-4000-8000-000000000041";
const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10),
  date = new Date(Date.now() + (48 + 5.5) * 3600000).toISOString().slice(0, 10),
  token = sandbox.token({
    sub: actor,
    phone: "910000000001",
    role: "authenticated",
  }),
  service = sandbox.token({ role: "service_role" });
const req = (name, body, bearer = service) =>
  sandbox.request(`/rest/v1/rpc/${name}`, {
    method: "POST",
    body,
    token: bearer,
  });
const ok = (r) => {
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text);
};
const read = (s) =>
  sql(sandbox.db, s, { readOnly: true })
    .split(/\r?\n/)
    .find((s) => !["BEGIN", "COMMIT", "SET", ""].includes(s));
const snapshot = () =>
  ok(
    req("get_trainer_reallocation_context", {
      p_schedule_id: 100,
      p_today: today,
    }),
  );
const progress = () => {
  const p = ok(
    req("get_trainer_reallocation_progress", { p_instructor_id: source }),
  );
  return {
    ...buildCoverageProgress(affectedLearners(p.coverage), p),
    cases: p.coverage.cases,
  };
};
const expected = () => {
  const s = snapshot().context.schedule;
  return Object.fromEntries(
    ["id", "instructor_id", "date", "start_time", "end_time", "status"].map(
      (k) => [k, s[k]],
    ),
  );
};
const assign = (
  snap,
  slot = snap.context.schedule,
  reason = "trainer_unavailable",
) =>
  req("assign_trainer_slot", {
    p_schedule_id: 100,
    p_replacement_id: replacement,
    p_date: slot.date,
    p_start: slot.start_time,
    p_end: slot.end_time,
    p_reason: reason,
    p_actor: actor,
    p_today: today,
    p_fingerprint: snap.fingerprint,
  });
const escalate = (snap) =>
  req("mark_trainer_no_replacement", {
    p_schedule_id: 100,
    p_fingerprint: snap.fingerprint,
    p_actor: actor,
    p_today: today,
    p_reason: '{"no_available_slot":1}',
  });
const override = (note) =>
  req(
    "ops_override_trainer_coverage",
    {
      p_schedule_id: 100,
      p_replacement_id: replacement,
      p_expected: expected(),
      p_fingerprint: snapshot().fingerprint,
      p_note: note,
    },
    token,
  );
const reset = () =>
  sql(
    sandbox.db,
    `TRUNCATE "Schedule",trainer_reallocation,trainer_reallocation_event,schedule_change_event CASCADE;
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled) VALUES(100,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${date}','09:00','10:00','booked',false,true);`,
  );
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
try {
  // See detection-db.mjs: schema-only clone lacks the trainer_coverage
  // app_settings row that 20261021140000_phase1_stuck_and_sla.sql seeds, and
  // the dumped get_trainer_coverage/trainer_coverage_signals already require
  // it even though this test reverts other coverage-operations metadata below.
  sql(
    sandbox.db,
    `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  );
  // Reconstruct only the coverage operations metadata in this isolated clone so the
  // migration test remains repeatable after installation in the application.
  sql(
    sandbox.db,
    `DO $r$ DECLARE d text; BEGIN
 d:=pg_get_functiondef('public.get_trainer_coverage(uuid)'::regprocedure);
 -- Strip a possible later stuck/SLA addition first (20261021140000), THEN the
 -- coverage_config/bare boundaries below - same already-installed tolerance.
 d:=replace(d,$stuck$'cases',public.trainer_coverage_case_status(payload->'cases'),'stuck',public.trainer_coverage_stuck(p_instructor_id))$stuck$,$bare$'cases',public.trainer_coverage_case_status(payload->'cases'))$bare$);
 d:=replace(d,$new$'detection_signals',public.trainer_coverage_signals(p_instructor_id),'cases',public.trainer_coverage_case_status(payload->'cases'),'coverage_config',(SELECT value FROM public.app_settings WHERE key='trainer_coverage'))$new$,$old$'detection_signals',public.trainer_coverage_signals(p_instructor_id))$old$);
 d:=replace(d,$new$'detection_signals',public.trainer_coverage_signals(p_instructor_id),'cases',public.trainer_coverage_case_status(payload->'cases'))$new$,$old$'detection_signals',public.trainer_coverage_signals(p_instructor_id))$old$); EXECUTE d;
 d:=pg_get_functiondef('public.assign_trainer_slot(bigint,uuid,date,time without time zone,time without time zone,text,uuid,date,text)'::regprocedure);
 d:=replace(d,$new$code=split_part(p_reason,E'\\n',1) OR display_name=p_reason$new$,'code=p_reason OR display_name=p_reason'); EXECUTE d;
 END $r$;
 DROP FUNCTION IF EXISTS public.mark_trainer_no_replacement(bigint,text,uuid,date,text);
 DROP FUNCTION IF EXISTS public.ops_override_trainer_coverage(bigint,uuid,jsonb,text,text);
 DROP FUNCTION IF EXISTS public.trainer_coverage_case_status(jsonb);
 BEGIN; ${readFileSync("supabase/migrations/20261018220000_complete_phase1_coverage_operations.sql", "utf8")} ${readFileSync("supabase/migrations/20261018223000_preserve_completed_coverage_case_episodes.sql", "utf8")} ${readFileSync("supabase/migrations/20261019090000_remove_trainer_coverage_sla.sql", "utf8")} COMMIT;
 UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';`,
  );
  reset();
  const initial = snapshot(),
    ranking = findBestReplacements(initial.context);
  check("top replacements use only the real existing class date/time", () => {
    assert.equal(ranking.candidates.length, 1);
    assert.deepEqual(ranking.candidates[0].slots, [
      { date, start_time: "09:00:00", end_time: "10:00:00", preferred: false },
    ]);
    assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "0");
  });
  check(
    "an eligible whole-market trainer beyond 8 km is retained without escalation",
    () => {
      const latitude = initial.context.instructors.find(
        (i) => i.id_instructor === replacement,
      ).latitude;
      assert.equal(typeof latitude, "number");
      sql(
        sandbox.db,
        `UPDATE "Instructor" SET latitude=13.2 WHERE id_instructor='${replacement}';`,
      );
      const far = findBestReplacements(snapshot().context);
      assert.equal(far.marketSearchComplete, true);
      assert.equal(far.stage, "service-area");
      assert.deepEqual(far.searchedRadii, [3, 5, 8]);
      assert.equal(far.candidates[0].id, replacement);
      assert.ok(far.candidates[0].distanceKm > 8);
      assert.equal(read("SELECT count(*) FROM trainer_reallocation;"), "0");
      sql(
        sandbox.db,
        `UPDATE "Instructor" SET latitude=${latitude} WHERE id_instructor='${replacement}';`,
      );
    },
  );
  ok(assign(snapshot()));
  check(
    "existing assignment API atomically schedules the replacement without moving the class",
    () => {
      const s = JSON.parse(
        read('SELECT to_jsonb(s) FROM "Schedule" s WHERE id=100;'),
      );
      assert.equal(s.instructor_id, replacement);
      assert.equal(s.date, date);
      assert.equal(s.start_time, "09:00:00");
      assert.equal(s.end_time, "10:00:00");
      assert.equal(
        read(
          `SELECT count(*) FROM schedule_change_event e JOIN cancel_reasons r ON r.id=e.reason_id WHERE e.event_kind='reassignment' AND e.actor_id='${actor}' AND r.code='trainer_unavailable';`,
        ),
        "1",
      );
      assert.equal(progress().learners[0].coverageStatus, "reallocated");
    },
  );
  check("stale confirmation cannot assign twice", () => {
    assert.notEqual(assign(initial).status, 200);
    assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "1");
  });
  reset();
  const beforeConcurrentBooking = snapshot();
  sql(
    sandbox.db,
    `INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng) VALUES('00000000-0000-4000-8000-000000000021','Other synthetic learner','910000000005',true,12.97,77.59);
 INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type) VALUES('00000000-0000-4000-8000-000000000031','00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000010','active','full_paid','four_wheeler');
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled) VALUES(200,'00000000-0000-4000-8000-000000000021','${replacement}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000031','${date}','09:00','10:00','booked',false,true);`,
  );
  check(
    "a booking made after search blocks the existing atomic confirmation",
    () => {
      assert.notEqual(assign(beforeConcurrentBooking).status, 200);
      assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "0");
    },
  );
  const empty = snapshot();
  const exhausted = findBestReplacements(empty.context);
  assert.equal(exhausted.candidates.length, 0);
  assert.equal(exhausted.marketSearchComplete, true);
  assert.equal(exhausted.stage, "service-area");
  assert.deepEqual(exhausted.searchedRadii, [3, 5, 8]);
  const c = ok(escalate(empty));
  check(
    "no replacement uses the existing escalation case/event and no assignment",
    () => {
      assert.equal(c.status, "no_replacement");
      assert.equal(read("SELECT count(*) FROM trainer_reallocation;"), "1");
      assert.equal(
        read("SELECT count(*) FROM trainer_reallocation_event;"),
        "1",
      );
      assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "0");
      assert.equal(progress().learners[0].reallocationStatus, "No Replacement");
      assert.equal(progress().learners[0].coverageStatus, "pending");
    },
  );
  check("poll/retry is idempotent and preserves escalation timestamps", () => {
    const before = read("SELECT created_at::text FROM trainer_reallocation;");
    ok(escalate(empty));
    assert.equal(read("SELECT count(*) FROM trainer_reallocation_event;"), "1");
    assert.equal(
      read("SELECT created_at::text FROM trainer_reallocation;"),
      before,
    );
  });
  check("escalation marking is unavailable to browser/anon roles", () => {
    const args = {
      p_schedule_id: 100,
      p_fingerprint: snapshot().fingerprint,
      p_actor: actor,
      p_today: today,
      p_reason: "test",
    };
    assert.notEqual(
      req("mark_trainer_no_replacement", args, token).status,
      200,
    );
    assert.notEqual(
      req("mark_trainer_no_replacement", args, sandbox.anon).status,
      200,
    );
  });
  sql(
    sandbox.db,
    // This sandbox's dumped trainer_coverage_signals()/get_trainer_reallocation_context()
    // still require the full policy row (20261021140000, not reverted above);
    // keep the other five required keys so they keep working while this test
    // still proves the OLD reverted get_trainer_coverage/case_status functions
    // ignore reallocation_sla_hours entirely.
    `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"reallocation_sla_hours":1,"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value; UPDATE trainer_reallocation SET created_at=now()-interval '2 hours';`,
  );
  check(
    "removed deadline policy is ignored without hiding existing escalations",
    () => {
      const p = ok(
        req("get_trainer_reallocation_progress", { p_instructor_id: source }),
      );
      assert.equal("coverage_config" in p.coverage, false);
      assert.equal("sla_due_at" in p.coverage.cases[0], false);
      assert.equal("sla_breached" in p.coverage.cases[0], false);
      assert.equal(p.coverage.cases[0].no_replacement, true);
      assert.equal(progress().learners[0].reallocationStatus, "No Replacement");
    },
  );
  check(
    "active case and escalation functions have no SLA calculations or setting reads",
    () => {
      assert.equal(
        read(
          `SELECT count(*) FROM pg_proc WHERE oid IN ('public.trainer_coverage_case_status(jsonb)'::regprocedure,'public.get_trainer_coverage(uuid)'::regprocedure,'public.mark_trainer_no_replacement(bigint,text,uuid,date,text)'::regprocedure) AND prosrc ~* '(sla|breach)';`,
        ),
        "0",
      );
    },
  );
  check(
    "manual exception requires justification and cannot bypass an occupied slot",
    () => {
      assert.notEqual(override("").status, 200);
      assert.notEqual(override("Approved pickup-area exception").status, 200);
      assert.equal(
        read(
          `SELECT instructor_id='${source}'::uuid FROM "Schedule" WHERE id=100;`,
        ),
        "t",
      );
      assert.equal(read("SELECT count(*) FROM schedule_change_event;"), "0");
      assert.equal(
        read("SELECT status FROM trainer_reallocation;"),
        "no_replacement",
      );
    },
  );
  sql(
    sandbox.db,
    `DELETE FROM "Schedule" WHERE id=200; UPDATE instructor_service_zones SET is_rough=true WHERE instructor_id='${replacement}';`,
  );
  check(
    "manual assignment of an excluded trainer delegates to existing hard Operations checks",
    () => {
      assert.equal(
        findBestReplacements(snapshot().context).candidates.length,
        0,
      );
      ok(override("Support approved pickup-area exception"));
      assert.equal(
        read("SELECT status FROM trainer_reallocation;"),
        "reallocated",
      );
      assert.equal(
        read(
          `SELECT count(*) FROM schedule_change_event WHERE actor_id='${actor}' AND reason_note='Support approved pickup-area exception';`,
        ),
        "1",
      );
      assert.equal(progress().learners[0].coverageStatus, "reallocated");
    },
  );
  reset();
  sql(
    sandbox.db,
    `UPDATE instructor_service_zones SET is_rough=false; INSERT INTO schedule_preferences(learner_id,day_of_week,time_slot) VALUES('${learner}',${new Date(`${date}T00:00:00Z`).getUTCDay()},'12-15');`,
  );
  const beforeReschedule = snapshot();
  check(
    "normal assignment never substitutes another learner-selected time",
    () =>
      assert.equal(
        findBestReplacements(beforeReschedule.context).candidates.length,
        0,
      ),
  );
  ok(escalate(beforeReschedule));
  const reschedule = snapshot(),
    slot = findReplacements(reschedule.context).candidates[0].slots[0];
  ok(
    assign(
      reschedule,
      slot,
      "trainer_unavailable\nLearner explicitly selected the afternoon window",
    ),
  );
  check(
    "explicit rescheduling preserves learner availability, duration, reason and audit",
    () => {
      const s = JSON.parse(
        read('SELECT to_jsonb(s) FROM "Schedule" s WHERE id=100;'),
      );
      assert.equal(s.start_time, `${slot.start_time}:00`);
      assert.equal(s.end_time, `${slot.end_time}:00`);
      assert.equal(
        read(
          "SELECT count(*) FROM schedule_change_event e JOIN cancel_reasons r ON r.id=e.reason_id WHERE e.event_kind='reassignment_reschedule' AND r.code='trainer_unavailable' AND e.reason_note LIKE '%Learner explicitly selected%';",
        ),
        "1",
      );
      assert.equal(progress().learners[0].coverageStatus, "reallocated");
    },
  );
  sql(
    sandbox.db,
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${replacement}';`,
  );
  const later = snapshot();
  ok(escalate(later));
  check(
    "a later failure opens one new episode without rewriting completed assignment history",
    () => {
      assert.equal(
        read(
          "SELECT count(*) FROM trainer_reallocation WHERE status='resolved';",
        ),
        "1",
      );
      assert.equal(
        read(
          "SELECT count(*) FROM trainer_reallocation WHERE status='no_replacement';",
        ),
        "1",
      );
      assert.equal(
        read(
          `SELECT previous_instructor_id='${replacement}'::uuid FROM trainer_reallocation WHERE status='no_replacement';`,
        ),
        "t",
      );
      const count = read("SELECT count(*) FROM trainer_reallocation_event;");
      ok(escalate(later));
      assert.equal(
        read("SELECT count(*) FROM trainer_reallocation_event;"),
        count,
      );
    },
  );
  reset();
  sql(
    sandbox.db,
    // The earlier "later failure opens one new episode" check left `replacement`
    // on_break to force an escalation; restore it before unrelated scenarios.
    // The phase0_schedule_guard trigger also refuses to INSERT a booked class
    // against an unpaid enrollment, so a genuinely paused class is one that
    // was valid at booking time and later had its enrollment's payment
    // reversed/paused - the exact scenario phase0_payment_eligible rechecks.
    `UPDATE "Instructor" SET status='active' WHERE id_instructor='${replacement}';
 INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type) VALUES('00000000-0000-4000-8000-000000000032','${learner}','00000000-0000-4000-8000-000000000010','active','half_paid','four_wheeler');
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled) VALUES(101,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000032','${date}','12:00','13:00','booked',false,true);
 UPDATE enrollment SET payment_status='unpaid' WHERE id='00000000-0000-4000-8000-000000000032';`,
  );
  check(
    "a learner with one paused (unpaid) and one active affected class only surfaces the eligible one",
    () => {
      const p = progress();
      const row = p.learners.find((l) => l.learner.id === learner);
      assert.ok(row);
      assert.deepEqual(
        row.schedules.map((s) => s.id),
        [100],
      );
    },
  );
  sql(
    sandbox.db,
    "UPDATE enrollment SET payment_status='unpaid' WHERE id='00000000-0000-4000-8000-000000000030';",
  );
  check(
    "a learner disappears entirely once every affected class is paused for non-payment",
    () => {
      const p = progress();
      assert.equal(
        p.learners.some((l) => l.learner.id === learner),
        false,
      );
    },
  );
  sql(
    sandbox.db,
    "UPDATE enrollment SET payment_status='half_paid' WHERE id='00000000-0000-4000-8000-000000000030';",
  );

  reset();
  const date2 = new Date(Date.now() + (72 + 5.5) * 3600000)
      .toISOString()
      .slice(0, 10),
    date3 = new Date(Date.now() + (96 + 5.5) * 3600000)
      .toISOString()
      .slice(0, 10);
  sql(
    sandbox.db,
    // Clear the earlier test's learner-preference row (schedule_preferences
    // is not truncated by reset()) so the saved-class fallback applies here.
    `DELETE FROM schedule_preferences WHERE learner_id='${learner}';
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled) VALUES
 (101,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${date2}','09:00','10:00','booked',false,true),
 (102,'${learner}','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${date3}','09:00','10:00','booked',false,true);`,
  );
  check(
    "a learner starts Pending with all three affected lessons listed",
    () => {
      const row = progress().learners.find((l) => l.learner.id === learner);
      assert.equal(row.coverageStatus, "pending");
      assert.deepEqual(row.schedules.map((s) => s.id).sort(), [100, 101, 102]);
    },
  );
  const firstOfThree = snapshot(),
    firstSlot = findBestReplacements(firstOfThree.context).candidates[0]
      .slots[0];
  ok(assign(firstOfThree, firstSlot));
  check(
    "rescheduling one of three lessons keeps the learner Pending with exactly two remaining",
    () => {
      const row = progress().learners.find((l) => l.learner.id === learner);
      assert.equal(row.coverageStatus, "pending");
      assert.deepEqual(row.schedules.map((s) => s.id).sort(), [101, 102]);
      assert.equal(row.reallocatedClasses.length, 1);
      assert.equal(row.reallocatedClasses[0].schedule_id, 100);
    },
  );
  const secondSnap = ok(
    req("get_trainer_reallocation_context", {
      p_schedule_id: 101,
      p_today: today,
    }),
  );
  const secondSlot = findBestReplacements(secondSnap.context).candidates[0]
    .slots[0];
  ok(
    req("assign_trainer_slot", {
      p_schedule_id: 101,
      p_replacement_id: replacement,
      p_date: secondSlot.date,
      p_start: secondSlot.start_time,
      p_end: secondSlot.end_time,
      p_reason: "trainer_unavailable",
      p_actor: actor,
      p_today: today,
      p_fingerprint: secondSnap.fingerprint,
    }),
  );
  check(
    "rescheduling a second of three lessons still keeps the learner Pending with exactly one remaining",
    () => {
      const row = progress().learners.find((l) => l.learner.id === learner);
      assert.equal(row.coverageStatus, "pending");
      assert.deepEqual(
        row.schedules.map((s) => s.id),
        [102],
      );
      assert.equal(row.reallocatedClasses.length, 2);
    },
  );
  const thirdSnap = ok(
    req("get_trainer_reallocation_context", {
      p_schedule_id: 102,
      p_today: today,
    }),
  );
  const thirdSlot = findBestReplacements(thirdSnap.context).candidates[0]
    .slots[0];
  ok(
    req("assign_trainer_slot", {
      p_schedule_id: 102,
      p_replacement_id: replacement,
      p_date: thirdSlot.date,
      p_start: thirdSlot.start_time,
      p_end: thirdSlot.end_time,
      p_reason: "trainer_unavailable",
      p_actor: actor,
      p_today: today,
      p_fingerprint: thirdSnap.fingerprint,
    }),
  );
  check(
    "the learner moves to Reallocated only once all three affected lessons are rescheduled",
    () => {
      const row = progress().learners.find((l) => l.learner.id === learner);
      assert.equal(row.coverageStatus, "reallocated");
      assert.deepEqual(row.schedules.map((s) => s.id).sort(), [100, 101, 102]);
      assert.equal(row.reallocatedClasses.length, 3);
      assert.ok(row.schedules.every((s) => s.instructor_id === replacement));
    },
  );
  sql(
    sandbox.db,
    // A second, unrelated learner also affected by the same unavailable
    // source instructor, needing the identical slot already committed to
    // `replacement` by lesson 101 above (a different learner, so this does
    // not hit the same-learner protect_reallocated_slot guard - it exercises
    // the existing per-instructor double-booking check instead).
    `INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng) VALUES('00000000-0000-4000-8000-000000000022','Second synthetic learner','910000000006',true,12.97,77.59);
 INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type) VALUES('00000000-0000-4000-8000-000000000033','00000000-0000-4000-8000-000000000022','00000000-0000-4000-8000-000000000010','active','full_paid','four_wheeler');
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled) VALUES(103,'00000000-0000-4000-8000-000000000022','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000033','${date2}','09:00','10:00','booked',false,true);`,
  );
  check(
    "an instructor's already-booked slot is never offered again, even to a different affected learner",
    () => {
      // Lesson 101 already committed the replacement at date2 09:00-10:00.
      // A different learner's affected class needing the SAME date/time must
      // not surface the replacement as a candidate - the existing
      // double-booking check must exclude it, not a new rule.
      const reread = ok(
        req("get_trainer_reallocation_context", {
          p_schedule_id: 103,
          p_today: today,
        }),
      );
      const candidates = findBestReplacements(reread.context).candidates;
      assert.equal(
        candidates.some((c) => c.id === replacement),
        false,
      );
    },
  );

  reset();
  sql(
    sandbox.db,
    // Three synthetic learners under the same now-unavailable `source`:
    // - a mixed learner (one paused, one real booked class),
    // - an all-paused learner (must disappear entirely),
    // - the baseline learner (already booked, from reset()).
    `INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng) VALUES
 ('00000000-0000-4000-8000-000000000023','Mixed paused learner','910000000007',true,12.97,77.59),
 ('00000000-0000-4000-8000-000000000024','All paused learner','910000000008',true,12.97,77.59);
 INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type,unlocked_lessons) VALUES
 ('00000000-0000-4000-8000-000000000034','00000000-0000-4000-8000-000000000023','00000000-0000-4000-8000-000000000010','active','half_paid','four_wheeler','{1}'),
 ('00000000-0000-4000-8000-000000000035','00000000-0000-4000-8000-000000000024','00000000-0000-4000-8000-000000000010','active','half_paid','four_wheeler','{1}');
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",enabled) VALUES
 (104,'00000000-0000-4000-8000-000000000023','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000034','${date}','12:00','13:00','paused',false,true),
 (105,'00000000-0000-4000-8000-000000000023','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000034','${date2}','07:30','08:30','booked',false,true),
 (106,'00000000-0000-4000-8000-000000000024','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000035','${date}','14:00','15:00','paused',false,true),
 (107,'00000000-0000-4000-8000-000000000024','${source}','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000035','${date2}','15:00','16:00','paused',false,true);`,
  );
  const realSchedule105 = JSON.parse(
    read('SELECT to_jsonb(s) FROM "Schedule" s WHERE id=105;'),
  );
  const pausedQueueProgress = () => {
    const p = ok(
      req("get_trainer_reallocation_progress", { p_instructor_id: source }),
    );
    const response = {
      ...affectedLearners(p.coverage),
      cases: p.coverage.cases,
    };
    return {
      response,
      rows: coverageQueueRows([response]),
    };
  };
  check(
    "Affected Learners excludes paused classes, drops an all-paused learner entirely, and keeps a mixed learner's date/time exactly as scheduled",
    () => {
      const { response, rows } = pausedQueueProgress();
      const byId = new Map(response.learners.map((l) => [l.learner.id, l]));
      // Baseline learner (booked, from reset()) and the mixed learner both
      // surface; the all-paused learner never appears at all.
      assert.ok(byId.has(learner));
      assert.ok(byId.has("00000000-0000-4000-8000-000000000023"));
      assert.equal(byId.has("00000000-0000-4000-8000-000000000024"), false);
      const mixed = byId.get("00000000-0000-4000-8000-000000000023");
      // Only the real booked class (105) is listed - never the paused one (104).
      assert.deepEqual(
        mixed.schedules.map((s) => s.id),
        [105],
      );
      // The displayed date/time is the exact Schedule Management record, not
      // a separately derived value.
      assert.equal(mixed.schedules[0].date, realSchedule105.date);
      assert.equal(mixed.schedules[0].start_time, realSchedule105.start_time);
      assert.equal(mixed.schedules[0].end_time, realSchedule105.end_time);
      assert.equal(mixed.schedules[0].instructor_id, source);
      // Affected Learners count (unique learners) reflects only the two
      // genuinely eligible learners, using the existing queue membership -
      // not a separate count query.
      const affectedIds = new Set(
        rows
          .filter((r) => inCoverageView(r, "affected"))
          .map((r) => r.item.learner.id),
      );
      assert.equal(affectedIds.size, 2);
      assert.ok(affectedIds.has(learner));
      assert.ok(affectedIds.has("00000000-0000-4000-8000-000000000023"));
    },
  );
  check(
    "Reallocation Pending / No Replacement Found counts use the same per-class eligible-replacement membership as the visible queue",
    () => {
      const { rows } = pausedQueueProgress();
      const mixedRow = rows.find(
        (r) => r.item.learner.id === "00000000-0000-4000-8000-000000000023",
      );
      // No background search result is attached yet for schedule 105, so it is
      // neither claimed Pending-with-a-match nor No Replacement Found by
      // inventing a status - the same "unknown until searched" contract the
      // panel already relies on.
      assert.equal(mixedRow.pendingSchedules.length, 0);
      assert.equal(mixedRow.noReplacementSchedules.length, 0);
      const withMatch = coverageQueueRows(
        [pausedQueueProgress().response],
        new Map([
          [
            105,
            {
              candidates: [{ id: replacement }],
              marketSearchComplete: true,
              stage: 3,
            },
          ],
        ]),
      ).find(
        (r) => r.item.learner.id === "00000000-0000-4000-8000-000000000023",
      );
      assert.deepEqual(
        withMatch.pendingSchedules.map((s) => s.id),
        [105],
      );
      assert.ok(inCoverageView(withMatch, "pending"));
      const withNoMatch = coverageQueueRows(
        [pausedQueueProgress().response],
        new Map([
          [
            105,
            {
              candidates: [],
              marketSearchComplete: true,
              stage: "service-area",
            },
          ],
        ]),
      ).find(
        (r) => r.item.learner.id === "00000000-0000-4000-8000-000000000023",
      );
      assert.deepEqual(
        withNoMatch.noReplacementSchedules.map((s) => s.id),
        [105],
      );
      assert.ok(inCoverageView(withNoMatch, "no_replacement"));
    },
  );

  console.log(`${checks} installed-schema coverage operations checks passed.`);
} finally {
  await sandbox.cleanup();
}
