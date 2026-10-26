/* eslint-env es2020 */
// node --test tests/notifications/reassignment-notifications-db.test.mjs
// Real Phase-1 RPC -> committed records -> event claim -> real Heltar/logger
// -> isolated PostgREST. Only the WhatsApp provider and Edge auth lookup are
// mocked. No .env, published sandbox ports, production access or real messages.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";
import { reassignmentDbClient } from "./reassignment-db-client.mjs";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const actor = "00000000-0000-4000-8000-000000000001";
const learner = "00000000-0000-4000-8000-000000000020";
const source = "00000000-0000-4000-8000-000000000040";
const replacement = "00000000-0000-4000-8000-000000000041";
const enrollment = "00000000-0000-4000-8000-000000000030";
const course = "00000000-0000-4000-8000-000000000010";
const lesson = "00000000-0000-4000-8000-000000000011";
const date = new Date(Date.now() + (48 + 5.5) * 3600000)
  .toISOString()
  .slice(0, 10);
const formatDate = (value) => value.split("-").reverse().join("/");
let sandbox, caller, service, handler, messageHandler, notifier;
let failClaim = false,
  failOutcome = false;
const provider = [],
  calls = [],
  errors = [],
  failedTemplates = new Set();
const json = (text) =>
  JSON.parse(
    text
      .split(/\r?\n/)
      .find((line) => line.startsWith("{") || line.startsWith("[")),
  );
const read = (query) => json(sql(sandbox.db, query, { readOnly: true }));
const db = (query) => sql(sandbox.db, query);
const schedule = () =>
  read(`SELECT to_jsonb(s) FROM "Schedule" s WHERE id=100;`);
const logs = () =>
  read(
    `SELECT coalesce(jsonb_agg(to_jsonb(n) ORDER BY message_type),'[]') FROM notification_log n;`,
  );
const event = () =>
  read(
    `SELECT to_jsonb(e) FROM trainer_reallocation_event e WHERE status='reallocated' ORDER BY created_at DESC LIMIT 1;`,
  );
const makeClient = (token) =>
  reassignmentDbClient(sandbox, token, {
    actorId: actor,
    calls,
    fault: ({ table, method, body }) =>
      table === "trainer_reallocation_event" &&
      method === "PATCH" &&
      ((failClaim && body.notification_claimed_at) ||
        (failOutcome && !body.notification_claimed_at)),
  });
async function bundle(relative) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relative, import.meta.url))],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    define: {
      fetch: "globalThis.__reassignmentProvider",
      "console.error": "globalThis.__reassignmentError",
    },
    plugins: [
      {
        name: "local-only-sdk",
        setup(api) {
          api.onResolve({ filter: /^https:\/\/esm.sh/ }, () => ({
            path: "sdk",
            namespace: "fixture",
          }));
          api.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            loader: "js",
            contents:
              "export const createClient=(...args)=>globalThis.__reassignmentClient(...args);",
          }));
        },
      },
    ],
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}
function reset() {
  failClaim = false;
  failOutcome = false;
  provider.length = 0;
  calls.length = 0;
  errors.length = 0;
  failedTemplates.clear();
  delete globalThis.EdgeRuntime;
  db(`TRUNCATE "Schedule",trainer_reallocation,trainer_reallocation_event,schedule_change_event,notification_log CASCADE;
    UPDATE "Instructor" SET status='active',enabled=true;
    UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${source}';
    UPDATE "Learner" SET pick_up_location='Synthetic pickup street' WHERE id='${learner}';
    UPDATE enrollment SET payment_status='half_paid',unlocked_lessons=ARRAY[1,2] WHERE id='${enrollment}';
    INSERT INTO app_settings(key,value) VALUES
    ('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reallocation_sla_hours":24,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}'),
    ('whatsapp_reassignment_customer_template','{"name":"reassignment_customer","language":"en","content":"Synthetic customer fixture {{1}} {{2}} {{3}} {{4}}"}'),
    ('whatsapp_reassignment_trainer_template','{"name":"reassignment_trainer","language":"en","content":"Synthetic trainer fixture {{1}} {{2}} {{3}} {{4}} {{5}}"}')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value;
    DELETE FROM schedule_preferences WHERE learner_id='${learner}';
    INSERT INTO schedule_preferences(learner_id,day_of_week,time_slot) SELECT '${learner}',d,t::public.time_slot FROM generate_series(0,6) d CROSS JOIN unnest(ARRAY['6-9','9-12','12-15','15-18','18-21']) t;
    INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative")
    VALUES(100,'${learner}','${source}','${course}','${lesson}','${enrollment}','${date}','09:00','10:00','booked',false);
    INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,schedule_id,status,reason)
    VALUES('${enrollment}','${learner}','${source}',100,'no_replacement','Synthetic coverage escalation');`);
}
async function body(action = "overrideAssign", target = replacement) {
  const current = schedule();
  let slot;
  if (action !== "overrideAssign") {
    const search = await request({
      action: action === "reschedule" ? "search" : "escalationRescheduleSearch",
      scheduleId: 100,
    });
    assert.equal(search.status, 200, JSON.stringify(search.data));
    const candidate = search.data.candidates.find((c) => c.id === target);
    assert(candidate?.slots.length, JSON.stringify(search.data));
    slot =
      candidate.slots.find(
        (s) => s.date === date && s.start_time.slice(0, 5) === "09:00",
      ) ?? candidate.slots[0];
  }
  return {
    action,
    scheduleId: 100,
    replacementId: target,
    reason: "Support approved this replacement",
    expected: Object.fromEntries(
      [
        "id",
        "learner_id",
        "instructor_id",
        "date",
        "start_time",
        "end_time",
        "status",
      ].map((k) => [k, current[k]]),
    ),
    ...(slot ? { slot } : {}),
  };
}
async function request(input, target = handler) {
  const response = await target(
    new Request("http://local.invalid", {
      method: "POST",
      headers: {
        Authorization: "Bearer fixture",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    }),
  );
  return { status: response.status, data: await response.json() };
}
function assignment(result, resultKind = "case") {
  return {
    result,
    resultKind,
    scheduleId: 100,
    learnerId: learner,
    previousInstructorId: source,
    instructorId: replacement,
    actorId: actor,
    slot: { date, start_time: "09:00:00", end_time: "10:00:00" },
  };
}
before(async () => {
  sandbox = await installedSandbox();
  const callerToken = sandbox.token({
    sub: actor,
    role: "authenticated",
    phone: "910000000001",
  });
  const serviceToken = sandbox.token({ role: "service_role" });
  caller = makeClient(callerToken);
  service = makeClient(serviceToken);
  globalThis.Deno = {
    env: {
      get: (key) =>
        ({
          SUPABASE_URL: "http://127.0.0.1:54321",
          SUPABASE_ANON_KEY: "anon",
          SUPABASE_SERVICE_ROLE_KEY: "service",
          HELTAR_API_KEY: "synthetic-heltar-key",
          TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS: "false",
        })[key],
    },
    serve: (fn) => {
      handler = fn;
    },
  };
  globalThis.__reassignmentClient = (_url, key) => {
    assert(
      ["anon", "service"].includes(key),
      "Only synthetic client credentials are allowed",
    );
    return key === "anon" ? caller : service;
  };
  globalThis.__reassignmentError = (...args) => errors.push(args);
  globalThis.__reassignmentProvider = async (url, args) => {
    assert.equal(url, "https://api.heltar.com/v1/messages/send");
    assert.equal(args.method, "POST");
    const message = JSON.parse(args.body).messages[0];
    const current = schedule();
    assert.equal(
      current.instructor_id,
      event().new_instructor_id,
      "class already committed before either send",
    );
    const type =
      message.templateName === "reassignment_customer"
        ? "REASSIGNMENT_CUSTOMER"
        : "REASSIGNMENT_TRAINER";
    assert(
      logs().some((n) => n.message_type === type && n.status === "pending"),
      "the existing logger inserts pending before provider delivery",
    );
    provider.push(message);
    return failedTemplates.has(message.templateName)
      ? {
          ok: false,
          status: 503,
          text: async () => "Synthetic Heltar delivery failure",
        }
      : { ok: true, status: 200 };
  };
  await bundle("../../supabase/functions/trainer-reallocation/index.ts");
  const trainerHandler = handler;
  await bundle("../../supabase/functions/send-message/index.ts");
  messageHandler = handler;
  handler = trainerHandler;
  notifier = (
    await bundle(
      "../../supabase/functions/trainer-reallocation/reassignment-notifications.ts",
    )
  ).notifyCommittedReassignment;
});
after(async () => {
  delete globalThis.EdgeRuntime;
  if (sandbox) await sandbox.cleanup();
});

test("committed manual override sends both approved templates, ordered variables, real contacts and two correctly attributed logs", async () => {
  reset();
  const input = await body();
  input.learner_phone = "forged";
  input.instructor_phone = "forged";
  input.pickup_location = "forged";
  const result = await request(input);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.status, "reallocated");
  assert.equal(provider.length, 2);
  assert.deepEqual(
    provider.map((m) => m.templateName),
    ["reassignment_customer", "reassignment_trainer"],
  );
  const variables = provider.map((m) =>
    m.variables[0].parameters.map((p) => p.text),
  );
  assert.deepEqual(variables, [
    [
      "Phase0 synthetic learner",
      formatDate(date),
      "9:00 AM",
      "Phase0 replacement",
    ],
    [
      "Phase0 replacement",
      "Phase0 synthetic learner",
      formatDate(date),
      "9:00 AM",
      "Synthetic pickup street",
    ],
  ]);
  assert.deepEqual(
    provider.map((m) => m.clientWaNumber),
    ["910000000002", "910000000004"],
  );
  const entries = logs();
  assert.equal(entries.length, 2);
  for (const n of entries) {
    assert.equal(n.status, "sent");
    assert.equal(n.related_schedule_id, 100);
    assert.equal(n.channel, "whatsapp");
    assert(Number.isFinite(Date.parse(n.sent_at)));
    assert(n.provider_ref.includes(event().id));
    assert.equal(n.payload.reassignment_event_id, event().id);
    assert(!JSON.stringify(n.payload).includes("Synthetic pickup street"));
  }
  assert.equal(entries[0].learner_id, learner);
  assert.equal(entries[0].instructor_id, null);
  assert.equal(entries[1].instructor_id, replacement);
  assert.equal(entries[1].learner_id, null);
  assert.deepEqual(event().notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert(event().notification_claimed_at);
});
for (const failures of [
  ["reassignment_customer"],
  ["reassignment_trainer"],
  ["reassignment_customer", "reassignment_trainer"],
])
  test(`delivery failures (${failures.join(", ")}) never fail/rollback the reassignment or prevent the other attempt`, async () => {
    reset();
    failures.forEach((name) => failedTemplates.add(name));
    const result = await request(await body());
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.status, "reallocated");
    assert.equal(schedule().instructor_id, replacement);
    assert.equal(schedule().id, 100);
    assert.equal(provider.length, 2);
    assert.equal(logs().length, 2);
    for (const n of logs()) {
      const failed = failures.includes(
        n.message_type === "REASSIGNMENT_CUSTOMER"
          ? "reassignment_customer"
          : "reassignment_trainer",
      );
      assert.equal(n.status, failed ? "failed" : "sent");
      if (failed)
        assert.match(n.error_message, /Synthetic Heltar delivery failure/);
    }
  });

test("stale API retries, repeated completion callbacks and status refreshes do not create another log/send", async () => {
  reset();
  const input = await body();
  const result = await request(input);
  assert.equal(result.status, 200);
  assert.equal(
    (await request(input)).status,
    409,
    "existing stale-reassignment rule is unchanged",
  );
  await notifier(service, assignment(result.data));
  await notifier(service, assignment(result.data));
  assert.equal(
    (await request({ action: "search", scheduleId: 100 })).status,
    200,
  );
  assert.equal(provider.length, 2);
  assert.equal(logs().length, 2);
});

test("concurrent workers atomically claim one committed event; exactly one pair of attempts/log rows", async () => {
  reset();
  const input = await body();
  const snapshot = await service.rpc("get_trainer_reallocation_context", {
    p_schedule_id: 100,
    p_today: new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10),
  });
  const result = await caller.rpc("ops_override_trainer_coverage", {
    p_schedule_id: 100,
    p_replacement_id: replacement,
    p_expected: Object.fromEntries(
      ["id", "instructor_id", "date", "start_time", "end_time", "status"].map(
        (k) => [k, input.expected[k]],
      ),
    ),
    p_fingerprint: snapshot.data.fingerprint,
    p_note: input.reason,
  });
  assert.equal(result.error, null, JSON.stringify(result.error));
  await Promise.all([
    notifier(service, assignment(result.data)),
    notifier(service, assignment(result.data)),
    notifier(service, assignment(result.data)),
  ]);
  assert.equal(provider.length, 2);
  assert.equal(logs().length, 2);
});

for (const action of ["reschedule", "escalationReschedule"])
  test(`existing ${action} replacement path also uses its committed EVENT id, without changing its slot/rules`, async () => {
    reset();
    const input = await body(action);
    const result = await request(input);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(
      result.data.id,
      event().id,
      "assignment result is an event, not a case",
    );
    assert.equal(provider.length, 2);
    assert.equal(logs().length, 2);
    assert.equal(schedule().date, input.slot.date);
    assert.equal(
      schedule().start_time.slice(0, 5),
      input.slot.start_time.slice(0, 5),
    );
    await notifier(service, assignment(result.data, "event"));
    assert.equal(provider.length, 2);
  });

test("a later successful reassignment of the same class gets its own event and notifications", async () => {
  reset();
  const first = await request(await body());
  assert.equal(first.status, 200);
  const firstEvent = event();
  db(`UPDATE "Instructor" SET status='active' WHERE id_instructor='${source}';
    UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${replacement}';
    UPDATE trainer_reallocation SET status='resolved' WHERE id='${first.data.id}';
    INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,schedule_id,status,reason)
    VALUES('${enrollment}','${learner}','${replacement}',100,'no_replacement','Synthetic later escalation');`);
  const second = await request(await body("overrideAssign", source));
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.notEqual(event().id, firstEvent.id);
  assert.equal(schedule().instructor_id, source);
  assert.equal(provider.length, 4);
  assert.equal(logs().length, 4);
  assert.equal(
    new Set(logs().map((n) => n.payload.reassignment_event_id)).size,
    2,
  );
});

test("a failed reassignment RPC does not enter notification handling", async () => {
  reset();
  const input = await body();
  db(
    `UPDATE enrollment SET payment_status='pending' WHERE id='${enrollment}';`,
  );
  const result = await request(input);
  assert(result.status >= 400);
  assert.equal(schedule().instructor_id, source);
  assert.equal(provider.length, 0);
  assert.equal(logs().length, 0);
});

test("read-only discovery, same-trainer and awaiting-acceptance results do not dispatch", async () => {
  reset();
  assert.equal(
    (await request({ action: "search", scheduleId: 100 })).status,
    200,
  );
  await notifier(
    service,
    assignment({ id: actor, status: "awaiting_acceptance" }),
  );
  await notifier(service, {
    ...assignment({ id: actor, status: "reallocated" }),
    instructorId: source,
  });
  assert.equal(provider.length, 0);
  assert.equal(logs().length, 0);
});

test("claim failure is non-blocking; outcome-write failure cannot release the claim or cause duplicates", async () => {
  reset();
  failClaim = true;
  const first = await request(await body());
  assert.equal(first.status, 200);
  assert.equal(schedule().instructor_id, replacement);
  assert.equal(provider.length, 0);
  assert.equal(logs().length, 0);
  reset();
  failOutcome = true;
  const second = await request(await body());
  assert.equal(second.status, 200);
  assert.equal(provider.length, 2);
  assert.equal(logs().length, 2);
  await notifier(service, assignment(second.data));
  assert.equal(provider.length, 2);
  assert.equal(logs().length, 2);
});

for (const message_type of ["REASSIGNMENT_CUSTOMER", "REASSIGNMENT_TRAINER"])
  test(`generic send-message cannot bypass the event claim for ${message_type}`, async () => {
    reset();
    const result = await request(
      {
        message_type,
        learner_id: learner,
        instructor_id: replacement,
        schedule_id: 100,
      },
      messageHandler,
    );
    assert.equal(result.status, 403);
    assert.equal(provider.length, 0);
    assert.equal(logs().length, 0);
  });

test("missing approved body configuration is logged as failed, without inventing copy or failing the assignment", async () => {
  reset();
  db(
    "DELETE FROM app_settings WHERE key IN ('whatsapp_reassignment_customer_template','whatsapp_reassignment_trainer_template');",
  );
  const result = await request(await body());
  assert.equal(result.status, 200);
  assert.equal(schedule().instructor_id, replacement);
  assert.equal(provider.length, 0);
  assert.equal(logs().length, 2);
  assert(
    logs().every(
      (n) =>
        n.status === "failed" &&
        n.error_message.includes("Approved template content is not configured"),
    ),
  );
});

test("Edge waitUntil registers only post-commit work and returns success before provider completion", async () => {
  reset();
  const work = [];
  globalThis.EdgeRuntime = { waitUntil: (p) => work.push(p) };
  const result = await request(await body());
  assert.equal(result.status, 200);
  assert.equal(schedule().instructor_id, replacement);
  assert.equal(work.length, 1);
  await Promise.all(work);
  assert.equal(provider.length, 2);
  assert.equal(logs().length, 2);
});
