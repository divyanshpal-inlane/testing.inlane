// Recording a class that ALREADY TOOK PLACE (manual completion) against the real installed schema.
//   node --test tests/phase0/manual-completion.test.mjs        (needs the local Docker database)
//
// Regression: after the Phase 0 guard, Operations could no longer "reschedule a future class to today and
// mark it completed" — every reschedule must land in the future and pass booking availability rules, and a
// class that already happened is always in the past. ops_record_manual_completion records it as ONE audited
// step while keeping the integrity rules that still make sense for something that already took place.
import assert from "node:assert/strict";
import test from "node:test";

import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "./installed-sandbox.mjs";

const ADMIN = "00000000-0000-4000-8000-000000000001";
const LEARNER_USER = "00000000-0000-4000-8000-000000000020"; // has no scheduling permission
const L = "00000000-0000-4000-8000-000000000020";
const I1 = "00000000-0000-4000-8000-000000000040";
const I2 = "00000000-0000-4000-8000-000000000041";
const C = "00000000-0000-4000-8000-000000000010";
const LES = "00000000-0000-4000-8000-000000000011";
const E = "00000000-0000-4000-8000-000000000030";
const IST = "(now() AT TIME ZONE 'Asia/Kolkata')";
const day = (n) => `(${IST}::date${n < 0 ? "-" : "+"}${Math.abs(n)})`;

let sb;
test.before(async () => {
  sb = await installedSandbox();
});
test.after(async () => {
  await sb?.cleanup();
});

const jwt = (sub) =>
  `SELECT set_config('request.jwt.claims','{"sub":"${sub}","role":"authenticated"}',false);`;
// Every call is its own session/transaction, so a failing statement leaves nothing behind.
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
  attempt(`INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative",started_at,ended_at)
   VALUES (${id},${o.noLearner ? "NULL" : `'${o.learner ?? L}'`},'${o.instructor ?? I1}','${C}','${LES}','${E}',${dayExpr},'${start}','${end}','${o.status ?? "booked"}',${o.tentative ? "true" : "false"},
   ${o.otp ? "now()-interval '3 hours',now()-interval '2 hours'" : "NULL,NULL"});`);
const complete = (id, dayExpr, start, end, expectedOverride) =>
  `SELECT public.ops_record_manual_completion(jsonb_build_object('id',${id},'date',${dayExpr}::text,'start_time','${start}','end_time','${end}',
    'expected',${expectedOverride ?? `public.phase0_schedule_snapshot((SELECT x FROM "Schedule" x WHERE id=${id}))`}),'ops_reschedule','operations','manual completion');`;
const row = (id) =>
  rows(
    `SELECT id||'|'||date||'|'||start_time||'|'||end_time||'|'||status||'|'||coalesce(started_at::text,'-')||'|'||coalesce(ended_at::text,'-')||'|'||coalesce(calendar_sequence,0) FROM "Schedule" WHERE id=${id};`,
  )[0];

test("the guard still refuses to reschedule into the past (ordinary scheduling is unchanged)", () => {
  assert.ok(
    insert(5001, day(-1), "06:00", "07:00", { status: "completed", otp: true })
      .ok,
  );
  assert.ok(insert(5002, day(7), "14:00", "15:00").ok);
  const r = attempt(
    `SELECT public.ops_apply_schedule_changes(jsonb_build_array(jsonb_build_object('id',5002,'date',${day(-1)}::text,'start_time','07:00','end_time','08:00','expected',public.phase0_schedule_snapshot((SELECT x FROM "Schedule" x WHERE id=5002)))),'ops_reschedule');`,
  );
  assert.equal(r.ok, false);
  assert.match(r.message, /Replacement slot must be in the future/);
  assert.match(
    row(5002),
    /^5002\|.*\|14:00:00\|15:00:00\|booked\|-\|-\|/,
    "class must be untouched",
  );
  // a raw browser UPDATE can neither move it nor complete it into the past
  const raw = attempt(
    `UPDATE "Schedule" SET date=${day(-1)},start_time='07:00',end_time='08:00',status='completed' WHERE id=5002;`,
  );
  assert.match(
    raw.message,
    /Use an audited scheduling RPC|Replacement slot must be in the future/,
  );
});

test("a future class is recorded as completed on the day it was really held, right after the OTP class", () => {
  const r = attempt(complete(5002, day(-1), "07:00", "08:00"));
  assert.ok(r.ok, r.message);
  const parts = row(5002).split("|");
  assert.equal(parts[2], "07:00:00");
  assert.equal(parts[3], "08:00:00");
  assert.equal(parts[4], "completed");
  assert.equal(
    parts[5],
    "-",
    "no OTP start timestamp is invented: it stays Manually Done",
  );
  assert.equal(parts[6], "-");
  assert.ok(
    Number(parts[7]) >= 1,
    "calendar sequence moves so the old calendar entry is superseded",
  );
  const ev = rows(
    `SELECT event_kind||'|'||source||'|'||initiator||'|'||responsible_party||'|'||coalesce(actor_id::text,'-')||'|'||(SELECT code FROM cancel_reasons WHERE id=reason_id)||'|'||(previous_schedule->>'date')||'|'||(new_schedule->>'status') FROM schedule_change_event WHERE schedule_id=5002 ORDER BY occurred_at DESC LIMIT 1;`,
  )[0];
  assert.match(
    ev,
    new RegExp(
      `^reschedule\\|manual_completion\\|operations\\|operations\\|${ADMIN}\\|ops_reschedule\\|.*\\|completed$`,
    ),
    ev,
  );
});

test("availability rules for NEW bookings do not apply to a class that already happened", () => {
  // OTP class 06:00-07:00; a second class that day at 15:00 (not adjacent) and a third at 17:00 (> 2h per day)
  assert.ok(
    insert(5011, day(-2), "06:00", "07:00", { status: "completed", otp: true })
      .ok,
  );
  assert.ok(insert(5012, day(8), "14:00", "15:00").ok);
  assert.ok(insert(5013, day(9), "14:00", "15:00").ok);
  assert.ok(
    attempt(complete(5012, day(-2), "15:00", "16:00")).ok,
    "non-adjacent class",
  );
  assert.ok(
    attempt(complete(5013, day(-2), "17:00", "18:00")).ok,
    "third class of the day, outside the usual 2-hour rule",
  );
  assert.match(row(5013), /\|17:00:00\|18:00:00\|completed\|/);
});

test(
  "today: a class held earlier today can be recorded (the reported case)",
  { skip: new Date(Date.now() + 330 * 60000).getUTCHours() < 2 },
  () => {
    const h = new Date(Date.now() + 330 * 60000).getUTCHours();
    const start = String(h - 2).padStart(2, "0") + ":00";
    const end = String(h - 1).padStart(2, "0") + ":00";
    assert.ok(insert(5021, day(10), "14:00", "15:00").ok);
    const r = attempt(complete(5021, day(0), start, end));
    assert.ok(r.ok, r.message);
    assert.match(
      row(5021),
      new RegExp(`\\|${start}:00\\|${end}:00\\|completed\\|`),
    );
  },
);

test("a class cannot be recorded as completed before it has started", () => {
  assert.ok(insert(5031, day(11), "14:00", "15:00").ok);
  const r = attempt(complete(5031, day(1), "10:00", "11:00"));
  assert.equal(r.ok, false);
  assert.match(r.message, /has not started yet/);
  assert.match(row(5031), /\|14:00:00\|15:00:00\|booked\|/);
});

test("the instructor cannot be in two classes at once", () => {
  assert.ok(
    insert(5041, day(-4), "06:00", "07:00", { status: "completed", otp: true })
      .ok,
  );
  assert.ok(insert(5042, day(12), "14:00", "15:00").ok);
  const r = attempt(complete(5042, day(-4), "06:30", "07:30"));
  assert.equal(r.ok, false);
  assert.match(r.message, /instructor already has another class/);
  assert.match(row(5042), /\|14:00:00\|15:00:00\|booked\|/);
});

test("the learner cannot be in two classes at once (even with another instructor)", () => {
  assert.ok(
    insert(5051, day(-5), "06:00", "07:00", {
      status: "completed",
      otp: true,
      instructor: I2,
    }).ok,
  );
  assert.ok(insert(5052, day(13), "14:00", "15:00").ok);
  const r = attempt(complete(5052, day(-5), "06:30", "07:30"));
  assert.equal(r.ok, false);
  assert.match(r.message, /learner already has another class/);
});

test("only an unstarted booked class qualifies", () => {
  assert.ok(
    insert(5061, day(-6), "06:00", "07:00", { status: "completed", otp: true })
      .ok,
  );
  assert.match(
    attempt(complete(5061, day(-6), "06:00", "07:00")).message,
    /Only a booked class that has not started/,
  );
  assert.ok(
    insert(5062, day(14), "14:00", "15:00", { status: "pending_payment" }).ok,
  );
  assert.match(
    attempt(complete(5062, day(-7), "07:00", "08:00")).message,
    /Only a booked class that has not started/,
  );
  assert.ok(
    insert(5063, day(15), "14:00", "15:00", {
      status: "hold",
      tentative: true,
      noLearner: true,
    }).ok,
  );
  assert.match(
    attempt(complete(5063, day(-7), "09:00", "10:00")).message,
    /tentative schedule workflow/,
  );
});

test("stale screens, wrong durations and missing permission are refused", () => {
  assert.ok(insert(5071, day(16), "14:00", "15:00").ok);
  const stale = attempt(
    complete(
      5071,
      day(-8),
      "07:00",
      "08:00",
      `jsonb_build_object('instructor_id','${I1}','date','2030-01-01','start_time','14:00','end_time','15:00','status','booked')`,
    ),
  );
  assert.match(stale.message, /Class changed\. Refresh before retrying/);
  assert.match(
    attempt(complete(5071, day(-8), "07:00", "09:00")).message,
    /Preserve the class duration/,
  );
  assert.match(
    attempt(complete(5071, day(-8), "07:00", "08:00"), LEARNER_USER).message,
    /Scheduling permission required/,
  );
  const privileges = rows(
    `SELECT has_function_privilege('anon','public.ops_record_manual_completion(jsonb,text,text,text)','EXECUTE')||'|'||has_function_privilege('authenticated','public.ops_record_manual_completion(jsonb,text,text,text)','EXECUTE');`,
  )[0];
  assert.equal(privileges, "false|true");
  assert.match(
    row(5071),
    /\|14:00:00\|15:00:00\|booked\|/,
    "nothing was changed by the refused calls",
  );
});

test("the audit context does not leak: a raw date edit after the call is still refused", () => {
  assert.ok(insert(5081, day(17), "14:00", "15:00").ok);
  assert.ok(insert(5082, day(18), "14:00", "15:00").ok);
  const r = attempt(`${complete(5081, day(-9), "07:00", "08:00")}
    UPDATE "Schedule" SET date=${day(19)} WHERE id=5082;`);
  assert.equal(r.ok, false);
  assert.match(r.message, /Use an audited scheduling RPC/);
  assert.match(
    row(5081),
    /\|completed\|/,
    "the recorded class was committed before the refused edit",
  );
  assert.match(row(5082), /\|14:00:00\|15:00:00\|booked\|/);
});

test("the existing status-only Mark as Completed is unaffected", () => {
  assert.ok(insert(5091, day(20), "14:00", "15:00").ok);
  assert.ok(
    attempt(`UPDATE "Schedule" SET status='completed' WHERE id=5091;`).ok,
  );
  assert.match(row(5091), /\|completed\|/);
});
