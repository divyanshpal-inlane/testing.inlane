/* eslint-env es2020 */
// Installed-schema network=none clones; synthetic records and real local auth,
// PostgREST, stored permissions, canonical SQL. No provider/sender calls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, before, beforeEach, test } from "node:test";

import { createClient } from "@supabase/supabase-js";

import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const migration =
  "supabase/migrations/20261025180000_trainer_escalation_queue.sql";
const actor = "00000000-0000-4000-8000-000000000001";
const source = "00000000-0000-4000-8000-000000000040";
const learner = "00000000-0000-4000-8000-000000000020";
const enrollment = "00000000-0000-4000-8000-000000000030";
const sourabh = "bc68e3b5-85d6-4f4b-a204-f22913785685",
  austin = "bdd95e76-db55-48c1-8c42-bbfde87ddd8c",
  abhishek = "201330a0-09c8-422e-8453-0c31502199b5";
const caseId = (n) =>
  `00000000-0000-4000-8000-${String(70 + n).padStart(12, "0")}`;
const literal = (s) => `'${s.replaceAll("'", "''")}'`;
let sandbox,
  handler,
  adminToken,
  serviceToken,
  unavailable = false;
const calls = [];
const db = (text) => sql(sandbox.db, text);
const read = (text) =>
  JSON.parse(
    sql(sandbox.db, text, { readOnly: true })
      .split(/\r?\n/)
      .find((s) => s.startsWith("{") || s.startsWith("[")),
  );
const queue = (level = "all", page = 0) =>
  read(
    `SELECT public.trainer_coverage_escalation_queue(${literal(level)},${page});`,
  );
function grants(keys) {
  // Preserve the existing additive Operations scheduling gate; these tests
  // vary ONLY the newer Trainer Coverage permissions, not that prerequisite.
  keys = [...new Set(["schedule_management", ...keys])];
  db(
    `DELETE FROM admin_permissions WHERE admin_id='${actor}'; UPDATE "Admin" SET is_super_admin=false,is_admin=true WHERE id='${actor}'; ${keys.map((key) => `INSERT INTO admin_permissions(admin_id,permission) VALUES('${actor}',${literal(key)});`).join("")}`,
  );
}
async function transport(input, init) {
  const url = new URL(String(input));
  assert.equal(url.origin, "http://escalation-queue.invalid");
  const method = init?.method ?? "GET",
    token = new Headers(init?.headers)
      .get("Authorization")
      ?.replace(/^Bearer /, "");
  calls.push({ path: url.pathname, method });
  assert(
    (method === "GET" &&
      [
        "/auth/v1/user",
        "/rest/v1/Admin",
        "/rest/v1/User",
        "/rest/v1/admin_permissions",
        "/rest/v1/user_permissions",
      ].includes(url.pathname)) ||
      (method === "POST" &&
        [
          "can_reallocate_trainers",
          "trainer_coverage_escalation_queue",
          "get_trainer_reallocation_context",
        ].some((n) => url.pathname === `/rest/v1/rpc/${n}`)),
    `Unexpected/non-read I/O: ${method} ${url.pathname}`,
  );
  if (unavailable && url.pathname.endsWith("trainer_coverage_escalation_queue"))
    return new Response(
      JSON.stringify({ message: "SYNTHETIC_PRIVATE_SQL_SECRET" }),
      { status: 500 },
    );
  const result = sandbox.request(url.pathname + url.search, {
    method,
    token,
    body: init?.body,
  });
  return new Response(result.text, {
    status: result.status,
    headers: { "Content-Type": "application/json" },
  });
}
async function request(
  input = { action: "escalationQueue" },
  token = adminToken,
) {
  const res = await handler(
    new Request("http://local.invalid", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(input),
    }),
  );
  return { status: res.status, body: await res.json(), headers: res.headers };
}
before(async () => {
  sandbox = await installedSandbox();
  const installed = read(
    "SELECT jsonb_build_object('yes',to_regprocedure('public.trainer_coverage_escalation_queue(text,integer,uuid)') IS NOT NULL);",
  );
  if (!installed.yes)
    db("BEGIN;" + readFileSync(migration, "utf8") + "COMMIT;");
  db(`INSERT INTO "Admin"(id,phone,name,is_admin) VALUES('${abhishek}','919999991003','Abhishek',true),('00000000-0000-4000-8000-000000000099','919999991099','Abhishek',true);
  INSERT INTO "User"(id,name,phone,admin_id,created_by_admin_id) VALUES('${sourabh}','Sourabh','919999991001','${abhishek}','${abhishek}'),('${austin}','Austin','919999991002','${abhishek}','${abhishek}');
  INSERT INTO trainer_coverage_escalation_owners(escalation_level,user_id,admin_id) VALUES(1,'${sourabh}',NULL),(2,'${austin}',NULL),(3,NULL,'${abhishek}');`);
  adminToken = sandbox.token({
    sub: actor,
    phone: "910000000001",
    role: "authenticated",
  });
  serviceToken = sandbox.token({ role: "service_role" });
  globalThis.Deno = {
    env: {
      get: (key) =>
        ({
          SUPABASE_URL: "http://escalation-queue.invalid",
          SUPABASE_ANON_KEY: "synthetic-anon",
          SUPABASE_SERVICE_ROLE_KEY: serviceToken,
          TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS: "true",
        })[key],
    },
    serve: (fn) => {
      handler = fn;
    },
  };
  globalThis.__escalationQueueClient = (url, key, options) =>
    createClient(url, key, {
      ...options,
      auth: { persistSession: false, autoRefreshToken: false },
      global: { ...options?.global, fetch: transport },
    });
  const bundled = await build({
    entryPoints: ["supabase/functions/trainer-reallocation/index.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [
      {
        name: "local-sdk",
        setup(api) {
          api.onResolve({ filter: /^https:\/\/esm.sh/ }, () => ({
            path: "sdk",
            namespace: "mock",
          }));
          api.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
            contents:
              "export const createClient=(...args)=>globalThis.__escalationQueueClient(...args);",
            loader: "js",
          }));
        },
      },
    ],
  });
  await import(
    `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
  );
});
after(async () => {
  if (sandbox) await sandbox.cleanup();
});
beforeEach(() => {
  unavailable = false;
  calls.length = 0;
  db(`TRUNCATE trainer_reallocation,trainer_reallocation_event,notification_log CASCADE;
 UPDATE "Instructor" SET status='inactive',enabled=false WHERE id_instructor='${source}';
 UPDATE "Learner" SET enabled=true,name='Canonical queue learner' WHERE id='${learner}';
 UPDATE enrollment SET status='active',payment_status='half_paid',unlocked_lessons=ARRAY[1,2] WHERE id='${enrollment}';
 INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1,"escalation_job_enabled":false,"escalation_l1_total_hours":24,"escalation_l2_total_hours":36,"escalation_l3_total_hours":48}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
 BEGIN; SET LOCAL session_replication_role=replica;
 DELETE FROM "Schedule" WHERE id>=101;
 UPDATE "Schedule" SET status='booked',"isTentative"=false,started_at=NULL,ended_at=NULL WHERE id=100;
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
 SELECT 100+n,'${learner}','${source}',course_id,lesson_id,'${enrollment}',date+n,'09:00','10:00','booked',false FROM "Schedule" CROSS JOIN generate_series(1,3) n WHERE id=100;
 COMMIT;
 INSERT INTO trainer_reallocation(id,learner_id,enrollment_id,previous_instructor_id,schedule_id,status,reason,created_at,escalation_level,escalated_to_level_at)
 SELECT ('00000000-0000-4000-8000-'||lpad((70+n)::text,12,'0'))::uuid,'${learner}','${enrollment}','${source}',100+n,'no_replacement','Canonical escalation reason',now()-interval '100 hours'+n*interval '1 hour',CASE WHEN n>0 THEN n END,CASE WHEN n>0 THEN now()-interval '1 hour' END FROM generate_series(0,3) n;`);
  grants(["trainer_coverage_view", "trainer_coverage_escalations"]);
});
test("new read projection is service-only, stable and cannot be invoked directly by browser roles", () => {
  const result = read(
    "SELECT jsonb_build_object('anon',has_function_privilege('anon','public.trainer_coverage_escalation_queue(text,integer,uuid)','EXECUTE'),'authenticated',has_function_privilege('authenticated','public.trainer_coverage_escalation_queue(text,integer,uuid)','EXECUTE'),'service',has_function_privilege('service_role','public.trainer_coverage_escalation_queue(text,integer,uuid)','EXECUTE'),'stable',(SELECT provolatile='s' FROM pg_proc WHERE oid='public.trainer_coverage_escalation_queue(text,integer,uuid)'::regprocedure));",
  );
  assert.deepEqual(result, {
    anon: false,
    authenticated: false,
    service: true,
    stable: true,
  });
});
for (const [level, levels] of [
  ["all", [3, 2, 1, null]],
  ["general", [null]],
  ["l1", [1]],
  ["l2", [2]],
  ["l3", [3]],
])
  test(`canonical ${level} filter and highest-level-first order`, () => {
    const result = queue(level);
    assert.deepEqual(
      result.rows.map((r) => r.level),
      levels,
    );
    assert.equal(result.level, level);
    assert.equal(result.page_size, 25);
    assert.equal(result.has_next, false);
  });
test("current names and roles use typed routing, not creator references or same-name Admin", () => {
  const rows = queue().rows;
  assert.deepEqual(
    rows.map((r) => r.owner),
    [
      { name: "Abhishek", role: "Operations Head" },
      { name: "Austin", role: "Operations Manager" },
      { name: "Sourabh", role: "Support Lead" },
      { name: null, role: "Support Agent" },
    ],
  );
  db(
    `UPDATE trainer_coverage_escalation_owners SET user_id='${austin}' WHERE escalation_level=1;`,
  );
  assert.equal(queue("l1").rows[0].owner.name, "Austin");
  db(
    `UPDATE trainer_coverage_escalation_owners SET user_id='${sourabh}' WHERE escalation_level=1;`,
  );
  const text = JSON.stringify(rows);
  for (const privateValue of [
    sourabh,
    austin,
    abhishek,
    "919999991001",
    "created_by_admin_id",
  ])
    assert(!text.includes(privateValue));
});
test("canonical learner/class/trainer/status/reason and original-age timestamps are returned", () => {
  const row = queue("l2").rows[0];
  assert.equal(row.learner_name, "Canonical queue learner");
  assert.equal(row.reason, "Canonical escalation reason");
  assert.equal(row.previous_trainer_name, "Phase0 source");
  assert.equal(row.class_date, "2035-05-17");
  assert.equal(row.start_time, "09:00:00");
  assert.equal(row.status, "no_replacement");
  assert.equal(row.unresolved, true);
  assert.equal(row.next_level, 3);
  assert.equal(
    new Date(row.next_due_at) - new Date(row.created_at),
    48 * 3600000,
  );
  assert(row.age_seconds > 97 * 3600);
  assert(row.escalated_to_level_at);
});
test("age/next deadlines never promote a NULL persisted level even when the job is paused", () => {
  const row = queue("general").rows[0];
  assert.equal(row.level, null);
  assert.equal(row.escalated_to_level_at, null);
  assert.equal(row.next_level, 1);
  assert(row.next_due_seconds < 0);
  assert.equal(
    new Date(row.next_due_at) - new Date(row.created_at),
    24 * 3600000,
  );
});
test("older cases sort first within the same persisted level", () => {
  db(
    "UPDATE trainer_reallocation SET escalation_level=NULL,escalated_to_level_at=NULL;",
  );
  assert.deepEqual(
    queue().rows.map((r) => r.id),
    [0, 1, 2, 3].map(caseId),
  );
});
for (const status of ["resolved", "reallocated"])
  test(`${status} is excluded from the active queue and detail`, async () => {
    db(
      `UPDATE trainer_reallocation SET status='${status}' WHERE id='${caseId(3)}';`,
    );
    assert(!queue().rows.some((r) => r.id === caseId(3)));
    const result = await request({
      action: "escalationCase",
      caseId: caseId(3),
    });
    assert.equal(result.status, 404);
  });
for (const [label, sqlText] of [
  ["payment locked", "UPDATE enrollment SET payment_status='unpaid';"],
  [
    "reactivated",
    `UPDATE "Instructor" SET status='active',enabled=true WHERE id_instructor='${source}';`,
  ],
])
  test(`${label} cases are excluded by unchanged canonical eligibility`, () => {
    db(sqlText);
    assert.equal(queue().rows.length, 0);
  });
test("authorized stored View+Escalations grants admit the existing endpoint", async () => {
  const r = await request();
  assert.equal(r.status, 200);
  assert.equal(r.body.rows.length, 4);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  assert.equal(r.headers.get("Vary"), "Authorization");
});
for (const keys of [
  [],
  ["trainer_coverage_view"],
  ["trainer_coverage_escalations"],
  ["trainer_coverage_reassign"],
])
  test(`stored grants ${JSON.stringify(keys)} cannot bypass queue authorization`, async () => {
    grants(keys);
    for (const action of ["escalationQueue", "escalationCase"]) {
      const r = await request({
        action,
        ...(action === "escalationCase" ? { caseId: caseId(3) } : {}),
      });
      assert.equal(r.status, 403);
    }
    assert(
      !calls.some((c) => c.path.endsWith("trainer_coverage_escalation_queue")),
    );
  });
test("unauthenticated request is 401 before any queue lookup", async () => {
  assert.equal((await request(undefined, null)).status, 401);
  assert(
    !calls.some((c) => c.path.endsWith("trainer_coverage_escalation_queue")),
  );
});
test("Trainer Coverage grants do not replace the existing Operations gate", async () => {
  db(
    `DELETE FROM admin_permissions WHERE admin_id='${actor}' AND permission='schedule_management';`,
  );
  const r = await request();
  assert.equal(r.status, 403);
  assert.match(r.body.error, /Admin\/Support access required/);
});
test("stored super-admin bypass still admits the queue without grant rows", async () => {
  grants([]);
  db(
    `DELETE FROM admin_permissions WHERE admin_id='${actor}'; UPDATE "Admin" SET is_super_admin=true WHERE id='${actor}';`,
  );
  assert.equal((await request()).status, 200);
});
for (const body of [
  { action: "escalationQueue", level: ["l1"] },
  { action: "escalationQueue", level: null },
  { action: "escalationQueue", page: null },
  { action: "escalationQueue", page: 1001 },
  { action: "escalationQueue", page: -1 },
  { action: "escalationQueue", level: "l4" },
  { action: "escalationQueue", superAdmin: true },
  { action: "escalationCase", caseId: "truncated-id" },
])
  test(`invalid/forged request ${JSON.stringify(body)} is rejected`, async () => {
    assert.equal((await request(body)).status, 400);
  });
test("detail reuses current context and allowlists the existing resolution class identity", async () => {
  const r = await request({ action: "escalationCase", caseId: caseId(2) });
  assert.equal(r.status, 200);
  assert.equal(r.body.row.id, caseId(2));
  assert.equal(r.body.can_resolve, true);
  assert.equal(r.body.schedule.id, 102);
  assert(!("learner" in r.body));
  assert(!("instructors" in r.body));
  assert(!JSON.stringify(r.body).includes("phone"));
});
test("queue resolution is bound to the selected existing episode, not another case for that class", async () => {
  const r = await request({
    action: "overrideSearch",
    scheduleId: 102,
    caseId: caseId(1),
  });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /case changed/);
  const malformed = await request({
    action: "overrideSearch",
    scheduleId: 102,
    caseId: "truncated",
  });
  assert.equal(malformed.status, 400);
});
test("pagination uses bounded 25+1 lookahead without losing or duplicating canonical cases", () => {
  db(`BEGIN; SET LOCAL session_replication_role=replica;
  INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
  SELECT 1000+n,'${learner}','${source}',course_id,lesson_id,'${enrollment}',date '2036-01-01'+n,'09:00','10:00','booked',false FROM "Schedule" CROSS JOIN generate_series(1,27) n WHERE id=100;
  INSERT INTO trainer_reallocation(id,learner_id,enrollment_id,previous_instructor_id,schedule_id,status,reason,created_at)
  SELECT ('00000000-0000-4000-8000-'||lpad((200+n)::text,12,'0'))::uuid,'${learner}','${enrollment}','${source}',1000+n,'pending','Canonical older case',now()-interval '200 hours'+n*interval '1 minute' FROM generate_series(1,27) n; COMMIT;`);
  const first = queue(),
    second = queue("all", 1);
  assert.equal(first.rows.length, 25);
  assert.equal(first.has_next, true);
  assert.equal(second.rows.length, 6);
  assert.equal(second.has_next, false);
  assert.equal(
    new Set([...first.rows, ...second.rows].map((r) => r.id)).size,
    31,
  );
});
test("read refresh follows a persisted level/owner change without running the timing engine", async () => {
  db(
    `UPDATE trainer_reallocation SET escalation_level=3,escalated_to_level_at=clock_timestamp() WHERE id='${caseId(1)}';`,
  );
  const r = await request({ action: "escalationCase", caseId: caseId(1) });
  assert.equal(r.body.row.level, 3);
  assert.equal(r.body.row.owner.name, "Abhishek");
  assert.equal(queue("l1").rows.length, 0);
});
test("queue read cannot create cases, transitions, notifications, scheduling changes or activate jobs", async () => {
  const fingerprint = () =>
    read(
      "SELECT jsonb_build_object('cases',(SELECT md5(string_agg(to_jsonb(c)::text,'' ORDER BY id)) FROM trainer_reallocation c),'schedule',(SELECT md5(string_agg(to_jsonb(s)::text,'' ORDER BY id)) FROM \"Schedule\" s),'events',(SELECT count(*) FROM trainer_reallocation_event),'logs',(SELECT count(*) FROM notification_log),'active',(SELECT count(*) FROM cron.job WHERE active));",
    );
  const before = fingerprint();
  await request();
  await request({ action: "escalationCase", caseId: caseId(1) });
  assert.deepEqual(fingerprint(), before);
  assert(!calls.some((c) => /advance_|claim_|mark_|notification/.test(c.path)));
});
test("backend errors are useful but never disclose SQL or secrets", async () => {
  unavailable = true;
  const r = await request();
  assert.equal(r.status, 503);
  assert.match(r.body.error, /Unable to load escalation queue/);
  assert(!JSON.stringify(r.body).includes("SYNTHETIC_PRIVATE"));
});
