// Resolving a "No Replacement Found" escalation against the REAL installed
// schema (isolated clone, synthetic rows, no network, no customer data):
//  - manual override: service area relaxed, SAME class date/time, mandatory note;
//  - reschedule: learner availability + reschedule window, class time moves;
//  - both update the EXISTING trainer_reallocation case: exactly one open case
//    per class, never a second row;
//  - the existing double-booking validation still refuses an occupied slot.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const {
  findOverrideReplacements,
  findReplacements,
  findRescheduleReplacements,
} = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const sandbox = await installedSandbox(),
  actor = "00000000-0000-4000-8000-000000000001",
  learner = "00000000-0000-4000-8000-000000000020",
  other = "00000000-0000-4000-8000-000000000021",
  source = "00000000-0000-4000-8000-000000000040",
  replacement = "00000000-0000-4000-8000-000000000041",
  course = "00000000-0000-4000-8000-000000000010";
const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10),
  date = new Date(Date.now() + (48 + 5.5) * 3600000).toISOString().slice(0, 10),
  inDays = (n) =>
    new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000)
      .toISOString()
      .slice(0, 10),
  weekday = new Date(`${date}T00:00:00Z`).getUTCDay(),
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
const json = (s) => JSON.parse(read(s));
const snapshot = () =>
  ok(
    req("get_trainer_reallocation_context", {
      p_schedule_id: 100,
      p_today: today,
    }),
  );
const expected = () => {
  const s = snapshot().context.schedule;
  return Object.fromEntries(
    ["id", "instructor_id", "date", "start_time", "end_time", "status"].map(
      (k) => [k, s[k]],
    ),
  );
};
const escalate = (snap) =>
  req("mark_trainer_no_replacement", {
    p_schedule_id: 100,
    p_fingerprint: snap.fingerprint,
    p_actor: actor,
    p_today: today,
    p_reason: '{"no_available_slot":1}',
  });
// Exactly what the Edge function sends for a manual override...
const override = (note, to = replacement) =>
  req(
    "ops_override_trainer_coverage",
    {
      p_schedule_id: 100,
      p_replacement_id: to,
      p_expected: expected(),
      p_fingerprint: snapshot().fingerprint,
      p_note: note,
    },
    token,
  );
// ...and for an escalation reschedule.
const reschedule = (slot, note, to = replacement) =>
  req("assign_trainer_slot", {
    p_schedule_id: 100,
    p_replacement_id: to,
    p_date: slot.date,
    p_start: slot.start_time,
    p_end: slot.end_time,
    p_reason: `trainer_unavailable\n${note}`,
    p_actor: actor,
    p_today: today,
    p_fingerprint: snapshot().fingerprint,
  });
const reset = () =>
  sql(
    sandbox.db,
    `TRUNCATE "Schedule",trainer_reallocation,trainer_reallocation_event,schedule_change_event CASCADE;
 DELETE FROM schedule_preferences;
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES(100,'${learner}','${source}','${course}','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000030','${date}','09:00','10:00','booked',false);`,
  );
// A different learner's class that occupies `replacement` at the given time.
const occupyReplacement = (on, from, to) =>
  sql(
    sandbox.db,
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES(200,'${other}','${replacement}','${course}','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000031','${on}','${from}','${to}','booked',false);`,
  );
const cases = () =>
  json(
    "SELECT coalesce(jsonb_agg(to_jsonb(r)),'[]') FROM trainer_reallocation r;",
  );
const openCases = () =>
  Number(
    read(
      "SELECT count(*) FROM trainer_reallocation WHERE schedule_id=100 AND status<>'resolved';",
    ),
  );
const klass = () => json('SELECT to_jsonb(s) FROM "Schedule" s WHERE id=100;');
const events = () =>
  json(
    "SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.occurred_at),'[]') FROM schedule_change_event e;",
  );
// Scenarios that need "nobody covers the pickup" delete the replacement's zone
// row inside the isolated clone; restore the fixture row for later scenarios.
const withoutZone = () =>
  sql(
    sandbox.db,
    `DELETE FROM instructor_service_zones WHERE instructor_id='${replacement}';`,
  );
const restoreZone = () =>
  sql(
    sandbox.db,
    `DELETE FROM instructor_service_zones WHERE instructor_id='${replacement}';
 INSERT INTO instructor_service_zones SELECT * FROM zone_fixture;`,
  );
let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`PASS ${name}`);
};
try {
  // See detection-db.mjs/operations-db.mjs: schema-only clone lacks the
  // trainer_coverage app_settings row that 20261021140000_phase1_stuck_and_sla.sql
  // seeds, and the dumped coverage functions already require it.
  sql(
    sandbox.db,
    `INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  );
  // Same installed-metadata reconstruction as operations-db.mjs, so this test is
  // repeatable whether or not the coverage operations migrations are installed.
  sql(
    sandbox.db,
    `DO $r$ DECLARE d text; BEGIN
 d:=pg_get_functiondef('public.get_trainer_coverage(uuid)'::regprocedure);
 -- An installed schema may still embed the retired 'stuck' projection (the
 -- revised migration has none): strip it if present, no-op otherwise.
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
 UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';
 INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng) VALUES('${other}','Other synthetic learner','910000000005',true,12.97,77.59);
 INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type) VALUES('00000000-0000-4000-8000-000000000031','${other}','${course}','active','full_paid','four_wheeler');
 CREATE TABLE zone_fixture AS SELECT * FROM instructor_service_zones WHERE instructor_id='${replacement}';`,
  );
  assert.equal(
    read("SELECT count(*) FROM zone_fixture;"),
    "1",
    "the replacement needs a fixture zone to restore",
  );

  // =========================================================================
  // 1. Manual override — nobody covers the pickup
  // =========================================================================
  reset();
  withoutZone();
  check(
    "setup: the normal service-area search finds nobody at the class time",
    () => {
      const normal = findReplacements(snapshot().context);
      assert.equal(normal.candidates.length, 0);
      assert.equal(normal.marketSearchComplete, true);
    },
  );
  const escalation = ok(escalate(snapshot()));
  check("setup: exactly one open escalation exists for the class", () => {
    assert.equal(escalation.status, "no_replacement");
    assert.equal(openCases(), 1);
  });
  const overrideSearch = findOverrideReplacements(snapshot().context);
  check(
    "override search offers the out-of-zone instructor at the ORIGINAL date/time only",
    () => {
      assert.equal(overrideSearch.zoneRelaxed, true);
      assert.deepEqual(
        overrideSearch.candidates.map((c) => [c.id, c.inServiceArea]),
        [[replacement, false]],
      );
      assert.deepEqual(
        overrideSearch.candidates[0].slots.map(
          ({ date: d, start_time, end_time }) => ({ d, start_time, end_time }),
        ),
        [{ d: date, start_time: "09:00:00", end_time: "10:00:00" }],
      );
    },
  );
  const originalCase = cases()[0];
  check(
    "override requires a justification and the browser/anon roles cannot call it",
    () => {
      for (const note of ["", "  ", "ab"])
        assert.notEqual(override(note).status, 200, JSON.stringify(note));
      assert.notEqual(
        req(
          "ops_override_trainer_coverage",
          {
            p_schedule_id: 100,
            p_replacement_id: replacement,
            p_expected: expected(),
            p_fingerprint: snapshot().fingerprint,
            p_note: "Approved exception",
          },
          sandbox.anon,
        ).status,
        200,
      );
      assert.equal(klass().instructor_id, source);
      assert.equal(events().length, 0);
      assert.equal(cases()[0].status, "no_replacement");
    },
  );
  const note = "Support approved a pickup outside the usual service area";
  const result = ok(override(note));
  check(
    "override reassigns the SAME class to the chosen instructor and never changes its date/time",
    () => {
      assert.equal(result.status, "reallocated");
      const s = klass();
      assert.equal(s.instructor_id, replacement);
      assert.equal(s.date, date);
      assert.equal(s.start_time, "09:00:00");
      assert.equal(s.end_time, "10:00:00");
      assert.equal(s.status, "booked");
    },
  );
  check(
    "the resolution and reason are saved on the EXISTING escalation record (no duplicate)",
    () => {
      assert.equal(cases().length, 1, "no second escalation row");
      assert.equal(openCases(), 1, "still exactly one open case for the class");
      const c = cases()[0];
      assert.equal(c.id, originalCase.id, "same record, updated in place");
      assert.equal(c.status, "reallocated");
      assert.equal(c.reason, note);
      assert.equal(c.replacement_instructor_id, replacement);
      assert.equal(c.assigned_by, actor);
      assert.equal(c.previous_instructor_id, source);
      assert.equal(c.schedule_id, 100);
      // Same date/time before and after.
      for (const key of ["date", "start_time", "end_time"])
        assert.equal(c.assigned_slot[key], c.previous_slot[key], key);
      assert.equal(c.assigned_slot.instructor_name != null, true);
    },
  );
  check(
    "override is audited through the existing Phase 0 event, as a reassignment (not a reschedule)",
    () => {
      const e = events();
      assert.equal(e.length, 1);
      assert.equal(e[0].event_kind, "reassignment");
      assert.equal(e[0].actor_id, actor);
      assert.equal(e[0].reason_note, note);
      assert.equal(
        read(
          "SELECT count(*) FROM trainer_reallocation_event WHERE status='reallocated' AND reason=" +
            `'${note}';`,
        ),
        "1",
      );
    },
  );
  check(
    "a second override cannot be applied: the escalation is already resolved",
    () => {
      assert.notEqual(override("Trying again after resolution").status, 200);
      assert.equal(cases().length, 1);
      assert.equal(events().length, 1);
    },
  );

  // =========================================================================
  // 2. Manual override must still refuse an instructor booked at that time
  // =========================================================================
  reset();
  withoutZone();
  occupyReplacement(date, "09:00", "10:00");
  ok(escalate(snapshot()));
  check(
    "an instructor already booked at the exact time is not offered, and the DB refuses a forced call",
    () => {
      assert.equal(
        findOverrideReplacements(snapshot().context).candidates.length,
        0,
      );
      assert.notEqual(
        override("Forcing a double booking", replacement).status,
        200,
      );
      assert.equal(klass().instructor_id, source);
      assert.equal(events().length, 0);
      assert.equal(cases().length, 1);
      assert.equal(cases()[0].status, "no_replacement");
    },
  );
  // Travel buffer: a class that merely ends within the configured gap.
  sql(sandbox.db, 'DELETE FROM "Schedule" WHERE id=200;');
  occupyReplacement(date, "10:00", "11:00");
  check(
    "the existing travel-buffer double-booking rule also excludes the instructor",
    () => {
      assert.equal(
        findOverrideReplacements(snapshot().context).candidates.length,
        0,
      );
      assert.notEqual(override("Inside the buffer").status, 200);
      assert.equal(klass().instructor_id, source);
    },
  );

  // =========================================================================
  // 3. Override only applies to an open escalation
  // =========================================================================
  reset();
  withoutZone();
  check(
    "without an open escalation the override is refused and creates nothing",
    () => {
      assert.notEqual(override("No escalation exists yet").status, 200);
      assert.equal(cases().length, 0);
      assert.equal(klass().instructor_id, source);
    },
  );

  // =========================================================================
  // 4. Reschedule
  // =========================================================================
  reset();
  restoreZone();
  // Zone intact (normal rules apply). The learner confirmed this weekday's
  // afternoon; the replacement is booked at the original 09:00 slot.
  sql(
    sandbox.db,
    `UPDATE instructor_service_zones SET is_rough=false;
 INSERT INTO schedule_preferences(learner_id,day_of_week,time_slot) VALUES('${learner}',${weekday},'12-15');`,
  );
  occupyReplacement(date, "09:00", "10:00");
  const normal = findReplacements(snapshot().context);
  ok(escalate(snapshot()));
  const reschedulable = findRescheduleReplacements(snapshot().context);
  check(
    "setup: the original time has no replacement, but the learner's availability yields reschedule slots",
    () => {
      assert.equal(normal.marketSearchComplete, true);
      assert.equal(cases()[0].status, "no_replacement");
      assert.equal(reschedulable.availabilitySource, "learner_preferences");
      assert.deepEqual(reschedulable.rescheduleWindow, {
        from: date,
        to: inDays(7),
      });
      assert.deepEqual(
        reschedulable.candidates.map((c) => c.id),
        [replacement],
      );
    },
  );
  check(
    "reschedule slots honour the learner's days/times, the window, and never the original time",
    () => {
      const slots = reschedulable.candidates[0].slots;
      assert.ok(slots.length > 0);
      assert.ok(slots.every((s) => s.date >= date && s.date <= inDays(7)));
      assert.deepEqual([...new Set(slots.map((s) => s.date))].sort(), [
        date,
        inDays(7),
      ]);
      assert.ok(
        slots.every((s) => s.start_time >= "12:00" && s.end_time <= "15:00"),
      );
      assert.ok(
        !slots.some((s) => s.date === date && s.start_time === "09:00"),
      );
    },
  );
  const caseBefore = cases()[0];
  const slot = reschedulable.candidates[0].slots.find(
    (s) => s.date === inDays(7),
  );
  const rescheduleNote = "Learner agreed to the following week, afternoon";
  ok(reschedule(slot, rescheduleNote));
  check(
    "reschedule moves the class to the chosen instructor and slot, keeping the duration",
    () => {
      const s = klass();
      assert.equal(s.instructor_id, replacement);
      assert.equal(s.date, slot.date);
      assert.equal(s.start_time, `${slot.start_time}:00`);
      assert.equal(s.end_time, `${slot.end_time}:00`);
      assert.equal(s.status, "booked");
    },
  );
  check(
    "the resolution and reason update the EXISTING escalation record (no duplicate, still one case)",
    () => {
      assert.equal(cases().length, 1);
      assert.equal(openCases(), 1);
      const c = cases()[0];
      assert.equal(c.id, caseBefore.id);
      assert.equal(c.replacement_instructor_id, replacement);
      assert.equal(c.previous_instructor_id, source);
      // `reallocated`, or `awaiting_acceptance` where the installed
      // coverage_assign still requires the existing instructor confirmation.
      assert.ok(
        ["reallocated", "awaiting_acceptance"].includes(c.status),
        `unexpected status ${c.status}`,
      );
      console.log(`     (reschedule case status: ${c.status})`);
      assert.equal(c.assigned_slot.date, slot.date);
      assert.equal(c.previous_slot.date, date);
      assert.match(c.reason, new RegExp(rescheduleNote));
    },
  );
  check(
    "reschedule is audited as a reassignment with a time change, with the reason note",
    () => {
      const e = events();
      assert.equal(e.length, 1);
      assert.equal(e[0].event_kind, "reassignment_reschedule");
      assert.equal(e[0].actor_id, actor);
      assert.match(e[0].reason_note, new RegExp(rescheduleNote));
    },
  );

  // =========================================================================
  // 5. Reschedule keeps the existing double-booking validation
  // =========================================================================
  reset();
  sql(
    sandbox.db,
    `INSERT INTO schedule_preferences(learner_id,day_of_week,time_slot) VALUES('${learner}',${weekday},'12-15');`,
  );
  occupyReplacement(date, "09:00", "10:00");
  ok(escalate(snapshot()));
  const offered = findRescheduleReplacements(snapshot().context).candidates[0]
    .slots;
  const target = offered.find(
    (s) => s.date === date && s.start_time === "12:00",
  );
  assert.ok(
    target,
    "a 12:00 slot on the class date is offered while it is free",
  );
  // Someone else books the instructor at that slot after the search.
  sql(
    sandbox.db,
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES(201,'${other}','${replacement}','${course}','00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000031','${date}','12:00','13:00','booked',false);`,
  );
  check(
    "a slot booked after the search is no longer offered and the DB refuses it",
    () => {
      const after = findRescheduleReplacements(snapshot().context).candidates[0]
        .slots;
      assert.ok(
        !after.some((s) => s.date === date && s.start_time === "12:00"),
      );
      assert.notEqual(reschedule(target, "Stale slot").status, 200);
      assert.equal(klass().instructor_id, source);
      assert.equal(klass().date, date);
      assert.equal(klass().start_time, "09:00:00");
      assert.equal(events().length, 0);
      assert.equal(cases().length, 1);
      assert.equal(cases()[0].status, "no_replacement");
    },
  );

  // =========================================================================
  // 6. Reschedule has no learner availability to check
  // =========================================================================
  reset();
  occupyReplacement(date, "09:00", "10:00");
  ok(escalate(snapshot()));
  check(
    "with no learner availability on file the reschedule search fails closed",
    () => {
      const r = findRescheduleReplacements(snapshot().context);
      assert.equal(r.candidates.length, 0);
      assert.equal(r.marketSearchComplete, false);
      assert.equal(cases()[0].status, "no_replacement");
    },
  );

  console.log(`${checks} escalation-resolution checks passed.`);
} finally {
  await sandbox.cleanup();
}
