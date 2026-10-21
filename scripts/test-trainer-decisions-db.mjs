// Disposable Docker PostgreSQL only: never reads env files or remote DB URLs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const name = `inlane-decisions-test-${process.pid}`;
const docker = (...args) => {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (r.status !== 0) throw Error(r.stderr || r.stdout);
  return r.stdout.trim();
};
const sql = (text, fail = false) =>
  new Promise((resolve, reject) => {
    const p = spawn(
      "docker",
      [
        "exec",
        "-i",
        name,
        "psql",
        "-U",
        "postgres",
        "-d",
        "decisions_test",
        "-At",
        "-v",
        "ON_ERROR_STOP=1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "",
      err = "";
    p.stdout.on("data", (s) => (out += s));
    p.stderr.on("data", (s) => (err += s));
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0 || fail
        ? resolve({ out: out.trim(), err, code })
        : reject(Error(err)),
    );
    p.stdin.end(text);
  });
const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const source = id(1),
  learner = id(2),
  actor = id(3),
  other = id(4);
const claims = (manager = true, phone = "9990000001") =>
  `SELECT set_config('request.jwt.claims','{"sub":"${actor}","phone":"${phone}","test_manager":${manager}}',false);`;
const q = async (text, manager = true, phone) => {
  const r = await sql(claims(manager, phone) + text);
  return r.out.split("\n").at(-1);
};
let passed = 0;
const check = async (label, fn) => {
  await fn();
  passed++;
  console.log(`PASS ${label}`);
};
let snapshot;
try {
  docker(
    "run",
    "--rm",
    "-d",
    "--name",
    name,
    "-e",
    "POSTGRES_PASSWORD=local-test-only",
    "public.ecr.aws/supabase/postgres:15.8.1.085",
  );
  for (let n = 0; n < 90; n++) {
    const r = spawnSync("docker", [
      "exec",
      name,
      "pg_isready",
      "-U",
      "postgres",
    ]);
    const logs = spawnSync("docker", ["logs", name], { encoding: "utf8" });
    if (
      r.status === 0 &&
      `${logs.stdout}${logs.stderr}`.includes(
        "PostgreSQL init process complete",
      )
    )
      break;
    if (n === 89) throw Error("Local test DB did not start");
    await delay(500);
  }
  docker("exec", name, "createdb", "-U", "postgres", "decisions_test");
  await sql(`DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF; IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF; IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF; END $$;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb $$;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT (auth.jwt()->>'sub')::uuid $$;
    CREATE FUNCTION public.can_reallocate_trainers() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce((auth.jwt()->>'test_manager')::boolean,false) $$;
    CREATE TABLE "Instructor"(id_instructor uuid PRIMARY KEY,name text,status text,enabled boolean);
    CREATE TABLE "Learner"(id uuid PRIMARY KEY,name text,phone text,enabled boolean);
    CREATE FUNCTION current_scheduling_learner_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path='' AS $$ SELECT l.id FROM public."Learner" l WHERE length(right(regexp_replace(auth.jwt()->>'phone','[^0-9]','','g'),10))=10 AND right(regexp_replace(l.phone,'[^0-9]','','g'),10)=right(regexp_replace(auth.jwt()->>'phone','[^0-9]','','g'),10) $$;
    CREATE TABLE enrollment(learner_id uuid,status text);
    CREATE TABLE trainer_reallocation(schedule_id bigint,status text);
    CREATE TABLE "Schedule"(id bigint PRIMARY KEY,learner_id uuid,instructor_id uuid,date date,start_time time,end_time time,status text,"isTentative" boolean,started_at timestamptz);
    CREATE TABLE instructor_leave_request(instructor_id uuid,status text,from_date date,to_date date,all_day boolean,start_time time,end_time time);
    INSERT INTO auth.users VALUES('${actor}');
    INSERT INTO "Instructor" VALUES('${source}','Test original','on_break',true);
    INSERT INTO "Learner" VALUES('${learner}','Test learner','+919990000001',true),('${other}','Other learner','9990000002',true);
    INSERT INTO enrollment VALUES('${learner}','active');
    INSERT INTO "Schedule" VALUES(101,'${learner}','${source}',current_date+4,'10:00','11:00','booked',false,NULL),(102,'${learner}','${source}',current_date+5,'10:00','11:00','booked',false,NULL);
  `);
  await check(
    "migration applies without any replacement/assignment infrastructure",
    async () => {
      await sql(
        await readFile(
          new URL(
            "../supabase/migrations/20261009_100000_trainer_learner_decisions.sql",
            import.meta.url,
          ),
          "utf8",
        ),
      );
    },
  );
  snapshot = await q(
    `SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) FROM "Schedule" s;`,
  );
  let d = JSON.parse(
    await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
  );
  await check(
    "On Break -> one pending learner decision for all classes",
    () => {
      assert.equal(d.state, "PENDING_RESPONSE");
      assert.deepEqual(d.affected_schedule_ids, [101, 102]);
      assert.equal(d.notification_status, "awaiting_template");
    },
  );
  await check("deadline is exactly 48 hours from original request", () =>
    assert.equal(
      Date.parse(d.response_deadline) - Date.parse(d.requested_at),
      48 * 3600000,
    ),
  );
  await check(
    "duplicate preparation preserves ID, timestamps and a single request",
    async () => {
      const again = JSON.parse(
        await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
      );
      assert.equal(again.id, d.id);
      assert.equal(again.requested_at, d.requested_at);
      assert.equal(again.response_deadline, d.response_deadline);
      assert.equal(
        await q("SELECT count(*) FROM trainer_reallocation_decision;"),
        "1",
      );
    },
  );
  await check(
    "concurrent preparation cannot create duplicate requests",
    async () => {
      const results = await Promise.all([
        q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
        q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
      ]);
      for (const result of results) assert.equal(JSON.parse(result).id, d.id);
    },
  );
  await check("pending cannot pass server-side search gate", async () =>
    assert.equal(
      await q("SELECT get_trainer_decision_search_permission(101) IS NULL;"),
      "t",
    ),
  );
  await check(
    "unrelated learners cannot respond or read another request",
    async () => {
      const bad = await sql(
        claims(false, "9990000002") +
          `SELECT respond_trainer_decision('${d.id}','NEW_INSTRUCTOR');`,
        true,
      );
      assert.notEqual(bad.code, 0);
      assert.deepEqual(
        JSON.parse(
          await q("SELECT get_my_trainer_decisions();", false, "9990000002"),
        ),
        [],
      );
    },
  );
  await check(
    "learner cannot directly mutate decision state through RLS",
    async () => {
      const bad = await sql(
        claims(false) +
          `SET ROLE authenticated; UPDATE trainer_reallocation_decision SET state='NEW_INSTRUCTOR';`,
        true,
      );
      assert.notEqual(bad.code, 0);
    },
  );
  await check(
    "learner cannot prepare requests or forge pending as a response",
    async () => {
      let bad = await sql(
        claims(false) +
          `SELECT prepare_trainer_decision('${source}','${learner}');`,
        true,
      );
      assert.notEqual(bad.code, 0);
      bad = await sql(
        claims(false) +
          `SELECT respond_trainer_decision('${d.id}','PENDING_RESPONSE');`,
        true,
      );
      assert.notEqual(bad.code, 0);
    },
  );
  await check(
    "own learner list works with normalized phone identity",
    async () =>
      assert.equal(
        JSON.parse(
          await q("SELECT get_my_trainer_decisions();", false, "919990000001"),
        )[0].id,
        d.id,
      ),
  );
  await check(
    "Keep Same stores response timestamp and keeps search blocked",
    async () => {
      d = JSON.parse(
        await q(
          `SELECT respond_trainer_decision('${d.id}','SAME_INSTRUCTOR');`,
          false,
        ),
      );
      assert.equal(d.state, "SAME_INSTRUCTOR");
      assert.ok(d.responded_at);
      assert.equal(d.notification_status, "not_needed");
      assert.equal(
        await q("SELECT get_trainer_decision_search_permission(101) IS NULL;"),
        "t",
      );
    },
  );
  await check(
    "repeated same response is idempotent; conflicting response rejected",
    async () => {
      const again = JSON.parse(
        await q(
          `SELECT respond_trainer_decision('${d.id}','SAME_INSTRUCTOR');`,
          false,
        ),
      );
      assert.equal(again.responded_at, d.responded_at);
      const bad = await sql(
        claims(false) +
          `SELECT respond_trainer_decision('${d.id}','NEW_INSTRUCTOR');`,
        true,
      );
      assert.notEqual(bad.code, 0);
    },
  );
  await check(
    "saving affected learner again preserves keep-same choice",
    async () =>
      assert.equal(
        JSON.parse(
          await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
        ).state,
        "SAME_INSTRUCTOR",
      ),
  );
  await check(
    "keep-same does not change any class instructor, slot or status",
    async () =>
      assert.equal(
        await q(
          `SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) FROM "Schedule" s;`,
        ),
        snapshot,
      ),
  );
  await check(
    "permanent absence overrides a saved keep-same decision",
    async () => {
      await sql(
        `UPDATE "Instructor" SET status='inactive' WHERE id_instructor='${source}';`,
      );
      assert.equal(
        await q(
          `SELECT state FROM trainer_reallocation_decision WHERE id='${d.id}';`,
        ),
        "NEW_INSTRUCTOR",
      );
      const forced = JSON.parse(
        await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
      );
      assert.equal(forced.state, "NEW_INSTRUCTOR");
      assert.equal(forced.availability_kind, "permanent");
      assert.equal(forced.response_deadline, null);
    },
  );
  await check(
    "reactivation closes old episode without modifying appointments",
    async () => {
      await sql(
        `UPDATE "Instructor" SET status='active' WHERE id_instructor='${source}';`,
      );
      assert.equal(
        await q(
          "SELECT count(*) FROM trainer_reallocation_decision WHERE closed_at IS NULL;",
        ),
        "0",
      );
    },
  );
  await sql(
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';`,
  );
  d = JSON.parse(
    await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
  );
  await check(
    "new absence gets a fresh request rather than stale consent",
    () => assert.equal(d.state, "PENDING_RESPONSE"),
  );
  await check(
    "overdue requests remain pending; late explicit response is accepted",
    async () => {
      await sql(
        `UPDATE trainer_reallocation_decision SET requested_at=now()-interval '3 days',response_deadline=now()-interval '1 day' WHERE id='${d.id}';`,
      );
      assert.equal(
        await q("SELECT get_trainer_decision_search_permission(101) IS NULL;"),
        "t",
      );
      d = JSON.parse(
        await q(
          `SELECT respond_trainer_decision('${d.id}','NEW_INSTRUCTOR');`,
          false,
        ),
      );
      assert.equal(d.state, "NEW_INSTRUCTOR");
    },
  );
  await check(
    "NEW_INSTRUCTOR unlocks only the stored affected classes",
    async () => {
      assert.equal(
        JSON.parse(
          await q("SELECT get_trainer_decision_search_permission(101);"),
        ).id,
        d.id,
      );
      assert.equal(
        await q("SELECT get_trainer_decision_search_permission(999) IS NULL;"),
        "t",
      );
    },
  );
  await check(
    "new instructor choice does not create assignments/bookings",
    async () =>
      assert.equal(
        await q(
          `SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) FROM "Schedule" s;`,
        ),
        snapshot,
      ),
  );
  await check(
    "permanent unavailability overrides waiting or keep-same, no approval/deadline",
    async () => {
      await sql(
        `UPDATE "Instructor" SET status='inactive',enabled=false WHERE id_instructor='${source}';`,
      );
      d = JSON.parse(
        await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
      );
      assert.equal(d.state, "NEW_INSTRUCTOR");
      assert.equal(d.availability_kind, "permanent");
      assert.equal(d.response_deadline, null);
      const bad = await sql(
        claims(false) +
          `SELECT respond_trainer_decision('${d.id}','SAME_INSTRUCTOR');`,
        true,
      );
      assert.notEqual(bad.code, 0);
    },
  );
  await check(
    "permanent -> temporary cannot retain forced-new consent",
    async () => {
      await sql(
        `UPDATE "Instructor" SET status='on_break',enabled=true WHERE id_instructor='${source}';`,
      );
      assert.equal(
        await q("SELECT get_trainer_decision_search_permission(101) IS NULL;"),
        "t",
      );
      assert.equal(
        JSON.parse(
          await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
        ).state,
        "PENDING_RESPONSE",
      );
    },
  );
  await sql(
    `UPDATE "Instructor" SET status='active' WHERE id_instructor='${source}'; INSERT INTO instructor_leave_request VALUES('${source}','approved',current_date+4,current_date+4,false,'09:30','10:30');`,
  );
  await check(
    "approved leave affects only overlapping classes and is temporary",
    async () => {
      d = JSON.parse(
        await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
      );
      assert.equal(d.state, "PENDING_RESPONSE");
      assert.deepEqual(d.affected_schedule_ids, [101]);
    },
  );
  await check(
    "unaffected classes cannot search even after learner chooses new",
    async () => {
      await q(
        `SELECT respond_trainer_decision('${d.id}','NEW_INSTRUCTOR');`,
        false,
      );
      assert.equal(
        await q("SELECT get_trainer_decision_search_permission(102) IS NULL;"),
        "t",
      );
    },
  );
  await check(
    "leave cancellation blocks stale search and responses",
    async () => {
      await sql("UPDATE instructor_leave_request SET status='cancelled';");
      assert.equal(
        await q("SELECT get_trainer_decision_search_permission(101) IS NULL;"),
        "t",
      );
      const bad = await sql(
        claims(false) +
          `SELECT respond_trainer_decision('${d.id}','NEW_INSTRUCTOR');`,
        true,
      );
      assert.notEqual(bad.code, 0);
    },
  );
  await check("no affected classes means no decision request", async () => {
    const bad = await sql(
      claims() + `SELECT prepare_trainer_decision('${source}','${learner}');`,
      true,
    );
    assert.notEqual(bad.code, 0);
  });
  if (process.argv.includes("--whatsapp")) {
    await check(
      "WhatsApp extension applies on the existing decision schema",
      async () => {
        await sql(
          "ALTER TABLE instructor_leave_request ADD COLUMN id uuid DEFAULT gen_random_uuid();",
        );
        await sql(
          await readFile(
            new URL(
              "../supabase/migrations/20261009_110000_trainer_decision_whatsapp.sql",
              import.meta.url,
            ),
            "utf8",
          ),
        );
      },
    );
    await sql(
      `UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';UPDATE "Instructor" SET status='active' WHERE id_instructor='${source}';UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';`,
    );
    d = JSON.parse(
      await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
    );
    const requested = d.requested_at,
      deadline = d.response_deadline;
    await check(
      "On Break without actual dates cannot claim or invent dates",
      async () => {
        assert.equal(
          JSON.parse(
            await q(`SELECT claim_trainer_decision_notification('${d.id}');`),
          ).status,
          "missing_leave_dates",
        );
        assert.equal(
          await q(
            `SELECT state||':'||(notification_claim_token IS NULL)::text FROM trainer_reallocation_decision WHERE id='${d.id}';`,
          ),
          "PENDING_RESPONSE:true",
        );
      },
    );
    await check(
      "owning learners cannot set Operations dates or claim/send",
      async () => {
        for (const call of [
          `set_trainer_decision_leave_dates('${d.id}',current_date,current_date+5)`,
          `claim_trainer_decision_notification('${d.id}')`,
        ]) {
          const bad = await sql(
            claims(false) + `SET ROLE authenticated;SELECT ${call};`,
            true,
          );
          assert.notEqual(bad.code, 0);
        }
      },
    );
    await check("invalid break dates are rejected", async () => {
      assert.notEqual(
        (
          await sql(
            claims() +
              `SELECT set_trainer_decision_leave_dates('${d.id}',current_date+5,current_date);`,
            true,
          )
        ).code,
        0,
      );
    });
    await check(
      "actual dates preserve existing request, deadline and pending decision",
      async () => {
        const updated = JSON.parse(
          await q(
            `SELECT set_trainer_decision_leave_dates('${d.id}',current_date,current_date+5);`,
          ),
        );
        assert.equal(updated.requested_at, requested);
        assert.equal(updated.response_deadline, deadline);
        assert.equal(updated.state, "PENDING_RESPONSE");
        assert.ok(!Object.hasOwn(updated, "notification_claim_token"));
      },
    );
    let claim;
    await check(
      "concurrent notification claims yield one fenced sender",
      async () => {
        const results = await Promise.all([
          q(
            `SELECT coalesce(claim_trainer_decision_notification('${d.id}')::text,'null');`,
          ),
          q(
            `SELECT coalesce(claim_trainer_decision_notification('${d.id}')::text,'null');`,
          ),
        ]);
        const winner = results.filter((x) => x !== "null");
        assert.equal(winner.length, 1);
        claim = JSON.parse(winner[0]);
        assert.ok(claim.claim_token);
      },
    );
    await check(
      "sender obtains real server-side names, phone and recorded dates",
      async () => {
        const c = JSON.parse(
          await q(
            `SELECT get_trainer_decision_notification_claim('${d.id}','${claim.claim_token}');`,
          ),
        );
        assert.equal(c.learner_name, "Test learner");
        assert.equal(c.instructor_name, "Test original");
        assert.equal(c.learner_phone, "+919990000001");
        assert.ok(c.leave_start_date && c.leave_end_date);
        assert.equal(c.ref_id, `trainer-decision-${d.id}`);
      },
    );
    await check(
      "claim tokens are excluded from learner/manager RPCs and direct reads",
      async () => {
        const mine = JSON.parse(
          await q("SELECT get_my_trainer_decisions();", false),
        );
        assert.ok(
          mine.every((x) => !Object.hasOwn(x, "notification_claim_token")),
        );
        const prepared = JSON.parse(
          await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
        );
        assert.ok(!Object.hasOwn(prepared, "notification_claim_token"));
        const bad = await sql(
          claims(false) +
            "SET ROLE authenticated;SELECT notification_claim_token FROM trainer_reallocation_decision;",
          true,
        );
        assert.notEqual(bad.code, 0);
      },
    );
    await check(
      "claimed decisions cannot change notification dates or duplicate send",
      async () => {
        assert.notEqual(
          (
            await sql(
              claims() +
                `SELECT set_trainer_decision_leave_dates('${d.id}',current_date,current_date+6);`,
              true,
            )
          ).code,
          0,
        );
        assert.equal(
          await q(
            `SELECT claim_trainer_decision_notification('${d.id}') IS NULL;`,
          ),
          "t",
        );
      },
    );
    await check(
      "successful send records acceptance, not learner consent or reassignment",
      async () => {
        assert.equal(
          await q(
            `SELECT finish_trainer_decision_notification('${d.id}','${claim.claim_token}',true);`,
          ),
          "t",
        );
        assert.equal(
          await q(
            `SELECT notification_status||':'||state||':'||(notified_at IS NOT NULL)::text FROM trainer_reallocation_decision WHERE id='${d.id}';`,
          ),
          "sent:PENDING_RESPONSE:true",
        );
        assert.equal(
          await q(
            "SELECT get_trainer_decision_search_permission(101) IS NULL;",
          ),
          "t",
        );
        assert.equal(
          await q(
            `SELECT claim_trainer_decision_notification('${d.id}') IS NULL;`,
          ),
          "t",
        );
      },
    );
    await check(
      "keep-same after notification remains pending rescheduling without search",
      async () => {
        const kept = JSON.parse(
          await q(
            `SELECT respond_trainer_decision('${d.id}','SAME_INSTRUCTOR');`,
            false,
          ),
        );
        assert.equal(kept.state, "SAME_INSTRUCTOR");
        assert.ok(!Object.hasOwn(kept, "notification_claim_token"));
        assert.equal(
          await q(
            "SELECT get_trainer_decision_search_permission(101) IS NULL;",
          ),
          "t",
        );
      },
    );
    await sql(
      `UPDATE "Instructor" SET status='active' WHERE id_instructor='${source}';UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';`,
    );
    d = JSON.parse(
      await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
    );
    await q(
      `SELECT set_trainer_decision_leave_dates('${d.id}',current_date,current_date+5);`,
    );
    claim = JSON.parse(
      await q(`SELECT claim_trainer_decision_notification('${d.id}');`),
    );
    await check(
      "ambiguous delivery cannot be reclaimed or blindly resent",
      async () => {
        await q(
          `SELECT finish_trainer_decision_notification('${d.id}','${claim.claim_token}',false);`,
        );
        assert.equal(
          await q(
            `SELECT notification_status FROM trainer_reallocation_decision WHERE id='${d.id}';`,
          ),
          "delivery_unknown",
        );
        assert.equal(
          await q(
            `SELECT claim_trainer_decision_notification('${d.id}') IS NULL;`,
          ),
          "t",
        );
      },
    );
    await check(
      "permanent transition bypasses consent and cannot send decision template",
      async () => {
        await sql(
          `UPDATE "Instructor" SET status='inactive' WHERE id_instructor='${source}';`,
        );
        assert.equal(
          await q(
            `SELECT state||':'||availability_kind||':'||(response_deadline IS NULL)::text FROM trainer_reallocation_decision WHERE id='${d.id}';`,
          ),
          "NEW_INSTRUCTOR:permanent:true",
        );
        assert.equal(
          await q(
            `SELECT claim_trainer_decision_notification('${d.id}') IS NULL;`,
          ),
          "t",
        );
        assert.equal(
          await q(
            `SELECT get_trainer_decision_notification_claim('${d.id}','${claim.claim_token}') IS NULL;`,
          ),
          "t",
        );
      },
    );
    await sql(
      `UPDATE "Instructor" SET status='active' WHERE id_instructor='${source}';UPDATE instructor_leave_request SET status='approved',from_date=current_date+3,to_date=current_date+4;`,
    );
    d = JSON.parse(
      await q(`SELECT prepare_trainer_decision('${source}','${learner}');`),
    );
    await check(
      "approved-leave claim uses actual leave range, not affected class dates",
      async () => {
        claim = JSON.parse(
          await q(`SELECT claim_trainer_decision_notification('${d.id}');`),
        );
        assert.equal(
          await q(
            `SELECT leave_start_date=current_date+3 AND leave_end_date=current_date+4 FROM trainer_reallocation_decision WHERE id='${d.id}';`,
          ),
          "t",
        );
      },
    );
    await check(
      "cancelled leave prevents sender context and stale consent/search",
      async () => {
        await sql("UPDATE instructor_leave_request SET status='cancelled';");
        assert.equal(
          await q(
            `SELECT get_trainer_decision_notification_claim('${d.id}','${claim.claim_token}') IS NULL;`,
          ),
          "t",
        );
        assert.equal(
          await q(
            "SELECT get_trainer_decision_search_permission(101) IS NULL;",
          ),
          "t",
        );
      },
    );
  }
  await check("decision SQL never modified Schedule", async () =>
    assert.equal(
      await q(
        `SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) FROM "Schedule" s;`,
      ),
      snapshot,
    ),
  );
  console.log(`${passed} LOCAL PostgreSQL learner-decision checks passed.`);
} finally {
  try {
    docker("rm", "-f", name);
  } catch {
    /* Preserve original error. */
  }
}
