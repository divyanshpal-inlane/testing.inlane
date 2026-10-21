import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { assertLocalDatabase, sql } from "../../scripts/phase0-local.mjs";

function session(container, body) {
  assertLocalDatabase(container); // Re-verify immediately before this mutation.
  const p = spawn(
    "docker",
    [
      "exec",
      "-i",
      container,
      "psql",
      "-X",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
      "-At",
      "-v",
      "ON_ERROR_STOP=1",
      "-v",
      "VERBOSITY=verbose",
    ],
    { env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
  );
  let output = "",
    error = "";
  p.stdout.on("data", (d) => (output += d));
  p.stderr.on("data", (d) => (error += d));
  p.stdin.end(body);
  const result = new Promise((resolve, reject) => {
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, output, error }));
  });
  return result;
}
async function waitForLock(container, application) {
  for (let n = 0; n < 50; n++) {
    const count = sql(
      container,
      `SELECT count(*) FROM pg_stat_activity WHERE application_name='${application}' AND wait_event='PgSleep';`,
      { readOnly: true },
    );
    if (count.includes("\n1\n")) return;
    await wait(30);
  }
  throw new Error(
    "Concurrent test could not establish its first-session barrier",
  );
}
export async function concurrency(container) {
  for (const [index, isolation] of [
    "READ COMMITTED",
    "REPEATABLE READ",
  ].entries()) {
    const id = 200 + index * 10;
    const day = `2035-08-0${index + 1}`;
    const first = session(
      container,
      `SET application_name='phase0-overlap-first'; BEGIN;
      INSERT INTO "Schedule"(id,instructor_id,date,start_time,end_time,status) VALUES(${id},'00000000-0000-4000-8000-000000000041','${day}','12:00','13:00','completed');
      SELECT pg_sleep(3); COMMIT;`,
    );
    await waitForLock(container, "phase0-overlap-first");
    const second = session(
      container,
      `BEGIN ISOLATION LEVEL ${isolation}; SELECT count(*) FROM "Schedule";
      INSERT INTO "Schedule"(id,instructor_id,date,start_time,end_time,status) VALUES(${id + 1},'00000000-0000-4000-8000-000000000041','${day}','12:30','13:30','completed'); COMMIT;`,
    );
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.code, 0, a.error);
    assert.notEqual(b.code, 0, "concurrent partial overlap committed");
    assert.match(
      b.error,
      /23P01/,
      "expected exclusion protection, not an unrelated failure",
    );
    const count = sql(
      container,
      `SELECT count(*) FROM "Schedule" WHERE id IN (${id},${id + 1});`,
      { readOnly: true },
    );
    assert(count.includes("\n1\n"));
    console.log(`PASS: concurrent legacy-ID partial overlap (${isolation})`);
  }
  // Payment changes while a write waits for the dependency lock. The RPC must
  // observe the committed pending state, not reuse the earlier eligible UI data.
  sql(
    container,
    `INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,enrollment_id,date,start_time,end_time,status)
    VALUES(300,'00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000040','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000030','2035-09-01','09:00','10:00','booked');`,
  );
  const payer = session(
    container,
    `SET application_name='phase0-payment-first'; BEGIN;
    UPDATE enrollment SET payment_status='pending' WHERE id='00000000-0000-4000-8000-000000000030'; SELECT pg_sleep(3); COMMIT;`,
  );
  await waitForLock(container, "phase0-payment-first");
  const assigning = session(
    container,
    `SELECT set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000001","role":"authenticated"}',false);
    SELECT public.ops_apply_schedule_changes(jsonb_build_array(jsonb_build_object('id',300,'instructor_id','00000000-0000-4000-8000-000000000041','expected',public.phase0_schedule_snapshot(s))),'trainer_unavailable') FROM "Schedule" s WHERE id=300;`,
  );
  const [a, b] = await Promise.all([payer, assigning]);
  assert.equal(a.code, 0, a.error);
  assert.notEqual(b.code, 0);
  assert.match(b.error, /23514/);
  const result = sql(
    container,
    `SELECT instructor_id='00000000-0000-4000-8000-000000000040' FROM "Schedule" WHERE id=300;
    SELECT count(*) FROM schedule_change_event WHERE schedule_id=300;`,
    { readOnly: true },
  );
  assert(
    result.includes("\nt\n0\n"),
    "payment race left a class/audit partial write",
  );
  console.log(
    "PASS: payment eligibility revalidated after concurrent payment update",
  );
}
