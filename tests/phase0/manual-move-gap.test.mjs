// A manual Ops reschedule into a genuinely FREE hour must not be rejected on the travel
// buffer alone, against the real installed schema.
//   node --test tests/phase0/manual-move-gap.test.mjs        (needs the local Docker database)
//
// Regression (2026-11-14): the Reschedule Lesson dialog failed with
// "Replacement unavailable: no_available_slot" whenever the chosen hour merely TOUCHED
// another learner's class (instructor_gap_minutes applied to manual moves), while every
// client-side pre-check (checkScheduleConflict: real overlap + unavailability, no gap)
// passed. The travel gap now blocks AUTOMATIC flows only; an Ops human picking an exact
// slot is the same explicit decision the standard Trainer Reallocation already trusts.
// A real overlap still blocks either way.
import assert from "node:assert/strict";
import test from "node:test";

import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "./installed-sandbox.mjs";

const ADMIN = "00000000-0000-4000-8000-000000000001";
const L = "00000000-0000-4000-8000-000000000020";
const L2 = "00000000-0000-4000-8000-000000000021"; // second learner: gap is never waived between different learners
const I1 = "00000000-0000-4000-8000-000000000040";
const I2 = "00000000-0000-4000-8000-000000000041"; // has the service-area polygon (needed for the automatic path)
const C = "00000000-0000-4000-8000-000000000010";
const LES = "00000000-0000-4000-8000-000000000011";
const E = "00000000-0000-4000-8000-000000000030";
const E2 = "00000000-0000-4000-8000-000000000031";
const IST = "(now() AT TIME ZONE 'Asia/Kolkata')";
const day = (n) => `(${IST}::date${n < 0 ? "-" : "+"}${Math.abs(n)})`;

let sb;
test.before(async () => {
  sb = await installedSandbox();
  // Sandbox config: instructor_gap_minutes=30 (tests/phase0/fixtures.sql).
  assert.ok(
    attempt(`INSERT INTO public."Learner"(id,phone,name,enabled,address_lat,address_lng)
      VALUES('${L2}','910000000005','Phase0 second learner',true,12.97,77.59);
     INSERT INTO public.enrollment(id,learner_id,course_id,status,payment_status,vehicle_type,unlocked_lessons)
      VALUES('${E2}','${L2}','${C}','active','half_paid','four_wheeler',ARRAY[1,2]);`)
      .ok,
  );
});
test.after(async () => {
  await sb?.cleanup();
});

const jwt = (sub) =>
  `SELECT set_config('request.jwt.claims','{"sub":"${sub}","role":"authenticated"}',false);`;
const attempt = (text, sub = ADMIN) => {
  try {
    return { ok: true, out: sql(sb.db, jwt(sub) + text, { admin: true }) };
  } catch (error) {
    return {
      ok: false,
      message: String(error.message)
        .split("\n")[0]
        .replace(/^ERROR:\s+/, ""),
    };
  }
};
const rows = (text) =>
  attempt(text)
    .out.split(/\r?\n/)
    .filter((l) => l.includes("|"));
const insert = (id, dayExpr, start, end, o = {}) =>
  attempt(`INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
   VALUES (${id},'${o.learner ?? L}','${o.instructor ?? I1}','${C}','${LES}','${o.enrollment ?? E}',${dayExpr},'${start}','${end}','booked',false);`);
const move = (id, dayExpr, start, end) =>
  attempt(`SELECT public.ops_apply_schedule_changes(jsonb_build_array(jsonb_build_object(
    'id',${id},'date',${dayExpr}::text,'start_time','${start}','end_time','${end}',
    'expected',public.phase0_schedule_snapshot((SELECT x FROM "Schedule" x WHERE id=${id})))),'ops_reschedule','learner');`);
const row = (id) =>
  rows(
    `SELECT id||'|'||date||'|'||start_time||'|'||end_time||'|'||status FROM "Schedule" WHERE id=${id};`,
  )[0];

test("a manual move into a free hour that only touches another learner's class succeeds (the reported case)", () => {
  // Another learner occupies 10:00-11:00; 11:00-12:00 is a genuinely free hour of the
  // same instructor. With gap=30 this exact move used to fail with no_available_slot.
  assert.ok(
    insert(6001, day(5), "10:00", "11:00", { learner: L2, enrollment: E2 }).ok,
  );
  assert.ok(insert(6002, day(6), "14:00", "15:00").ok);
  const r = move(6002, day(5), "11:00", "12:00");
  assert.ok(r.ok, r.message);
  assert.match(row(6002), /\|11:00:00\|12:00:00\|booked$/);
});

test("a real overlap still blocks a manual move with no_available_slot", () => {
  assert.ok(insert(6003, day(7), "14:00", "15:00").ok);
  const r = move(6003, day(5), "10:30", "11:30");
  assert.equal(r.ok, false);
  assert.match(r.message, /Replacement unavailable: no_available_slot/);
  assert.match(
    row(6003),
    /\|14:00:00\|15:00:00\|booked$/,
    "class must be untouched",
  );
});

test("automatic flows still enforce the travel buffer", () => {
  // Same shape as the manual success case, but judged with p_automatic=true (leave
  // replacement / legacy assignment): the 30-minute gap must still reject it.
  assert.ok(
    insert(6004, day(5), "10:00", "11:00", {
      learner: L2,
      enrollment: E2,
      instructor: I2,
    }).ok,
  );
  const why = rows(`SELECT 'why|'||coalesce(public.phase0_assignment_rejection(
     jsonb_populate_record(x,jsonb_build_object('date',${day(5)}::text,'start_time','11:00','end_time','12:00')),'${I2}',true),'-')
    FROM "Schedule" x WHERE id=6003;`)[0];
  assert.equal(why, "why|no_available_slot");
  // ...and the same automatic judgement accepts an hour clear of the buffer.
  const clear =
    rows(`SELECT 'why|'||coalesce(public.phase0_assignment_rejection(
     jsonb_populate_record(x,jsonb_build_object('date',${day(5)}::text,'start_time','12:00','end_time','13:00')),'${I2}',true),'-')
    FROM "Schedule" x WHERE id=6003;`)[0];
  assert.equal(clear, "why|-");
});
