/* eslint-env es2020 */
// node --test tests/notifications/reassignment-notifications-db.test.mjs
// MANUAL notification workflow: a reallocation commits and sends nothing; the
// explicit sendReassignmentNotifications action claims each recipient in the
// database (real Postgres + PostgREST sandbox), calls the real Heltar service/
// logger, and records the outcome. Only the WhatsApp provider and Edge auth
// lookup are mocked. No .env, published ports, production access or real messages.
// The sandbox is cloned from the installed local schema; the manual-notification
// DDL is applied FROM THE MIGRATION FILE so the exact shipped text is tested.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { assertLocalDatabase, sql } from "../../scripts/phase0-local.mjs";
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
let sandbox, caller, service, handler, messageHandler, heltarSender;
const envFlags = {
  TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS: "false",
  HELTAR_API_KEY: "synthetic-heltar-key",
};
// Mutable fault/hold switches shared by the mocked provider and DB transport.
const faults = { rpc: null };
let hold = null;
let notifier;
const background = [];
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
    rpcFault: (name, args) => faults.rpc?.(name, args),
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
  provider.length = 0;
  faults.rpc = null;
  hold = null;
  background.length = 0;
  envFlags.HELTAR_API_KEY = "synthetic-heltar-key";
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
    ('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}'),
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
  // Apply the manual-notification block exactly as written in the existing migration.
  const migration = readFileSync(
    "supabase/migrations/20261002_100000_trainer_reallocation.sql",
    "utf8",
  ).replaceAll(String.fromCharCode(13, 10), String.fromCharCode(10));
  const begin = migration.indexOf("-- BEGIN manual reassignment notifications");
  const end = migration.indexOf("-- END manual reassignment notifications");
  assert(
    begin > 0 && end > begin,
    "manual notification block missing from migration",
  );
  db(migration.slice(begin, end));
  await new Promise((resolve) => setTimeout(resolve, 2500)); // PostgREST schema reload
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
          ...envFlags,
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
    // A provider call that does not answer until the test releases it.
    if (hold && (await hold.promise) === "fail")
      return {
        ok: false,
        status: 503,
        text: async () => "Synthetic Heltar delivery failure",
      };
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
  heltarSender = (await bundle("../../supabase/functions/heltar-service.ts"))
    .heltarMessageService;
  notifier = (
    await bundle(
      "../../supabase/functions/trainer-reallocation/reassignment-notifications.ts",
    )
  ).sendReassignmentNotifications;
});
after(async () => {
  delete globalThis.EdgeRuntime;
  if (sandbox) await sandbox.cleanup();
});

// ---------------------------------------------------------------------------
// Manual notification workflow
// ---------------------------------------------------------------------------
const send = (extra = {}) =>
  request({
    action: "sendReassignmentNotifications",
    scheduleId: 100,
    ...extra,
  });
const rows = () =>
  read(
    `SELECT coalesce(jsonb_agg(to_jsonb(n) ORDER BY recipient),'[]') FROM trainer_reallocation_notification n;`,
  );
const templates = () => provider.map((m) => m.templateName);
async function reallocate(action = "overrideAssign") {
  reset();
  const result = await request(await body(action));
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result;
}

for (const action of ["overrideAssign", "reschedule", "escalationReschedule"])
  test(`${action}: reassigning commits the class and sends NOTHING (no message, no log, no notification claim)`, async () => {
    reset();
    const result = await request(await body(action));
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(schedule().instructor_id, replacement);
    assert.equal(provider.length, 0, "no WhatsApp request on assignment");
    assert.equal(logs().length, 0, "no notification_log row on assignment");
    assert.equal(
      rows().length,
      0,
      "no notification identity exists until Operations sends",
    );
    assert(
      Object.values(event().notifications).every((v) =>
        ["pending", "skipped"].includes(v),
      ),
      "not sent yet (the installed override RPC may still write the legacy skipped value)",
    );
    assert.equal(event().notification_claimed_at, null);
  });

test("assignment succeeds with the Edge background runtime present and still sends nothing", async () => {
  reset();
  const work = [];
  globalThis.EdgeRuntime = { waitUntil: (p) => work.push(p) };
  const result = await request(await body());
  assert.equal(result.status, 200);
  assert.equal(
    work.length,
    0,
    "nothing is registered to run after the response",
  );
  assert.equal(provider.length, 0);
});

test("Send Notification delivers both approved templates with ordered variables, real contacts and two attributed logs", async () => {
  await reallocate();
  const sent = await send({ eventId: event().id });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.deepEqual(sent.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert.deepEqual(sent.data.attempted.sort(), ["instructor", "learner"]);
  assert.deepEqual(templates(), [
    "reassignment_customer",
    "reassignment_trainer",
  ]);
  assert.deepEqual(
    provider.map((m) => m.variables[0].parameters.map((p) => p.text)),
    [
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
    ],
  );
  assert.deepEqual(
    provider.map((m) => m.clientWaNumber),
    ["910000000002", "910000000004"],
  );
  const entries = logs();
  assert.equal(entries.length, 2);
  for (const n of entries) {
    assert.equal(n.status, "sent");
    assert.equal(n.related_schedule_id, 100);
    assert.equal(n.payload.reassignment_event_id, event().id);
    assert(n.provider_ref.includes(event().id));
  }
  assert.equal(entries[0].learner_id, learner);
  assert.equal(entries[1].instructor_id, replacement);
  assert.deepEqual(event().notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert.deepEqual(
    rows().map((r) => [r.recipient, r.status, r.attempts]),
    [
      ["instructor", "sent", 1],
      ["learner", "sent", 1],
    ],
  );
  assert(rows().every((r) => r.sent_at && r.claim_token === null));
});

test("repeated clicks after success never send again and report the stored Sent state", async () => {
  await reallocate();
  assert.equal((await send()).status, 200);
  for (let n = 0; n < 3; n++) {
    const again = await send({ eventId: event().id });
    assert.equal(again.status, 200);
    assert.deepEqual(again.data.attempted, []);
    assert.deepEqual(again.data.notifications, {
      learner: "sent",
      instructor: "sent",
    });
  }
  assert.equal(provider.length, 2);
  assert.equal(logs().length, 2);
});

test("simultaneous requests (several Operations users) produce exactly one message per recipient", async () => {
  await reallocate();
  const results = await Promise.all(Array.from({ length: 8 }, () => send()));
  assert(
    results.every((r) => r.status === 200),
    JSON.stringify(results.map((r) => r.data)),
  );
  assert.equal(
    provider.length,
    2,
    "one learner + one instructor message in total",
  );
  assert.deepEqual(templates().sort(), [
    "reassignment_customer",
    "reassignment_trainer",
  ]);
  assert.equal(logs().length, 2);
  // Exactly one request owned each recipient.
  assert.equal(results.flatMap((r) => r.data.attempted).length, 2);
  assert.deepEqual(
    rows().map((r) => r.attempts),
    [1, 1],
  );
  assert.deepEqual(event().notifications, {
    learner: "sent",
    instructor: "sent",
  });
});

for (const [failed, ok] of [
  ["reassignment_customer", "reassignment_trainer"],
  ["reassignment_trainer", "reassignment_customer"],
])
  test(`${failed} fails: it is recorded Failed, retry sends ONLY that recipient and ${ok} is never resent`, async () => {
    await reallocate();
    failedTemplates.add(failed);
    const first = await send();
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const failedRecipient =
      failed === "reassignment_customer" ? "learner" : "instructor";
    const okRecipient =
      failedRecipient === "learner" ? "instructor" : "learner";
    assert.equal(first.data.notifications[failedRecipient], "failed");
    assert.equal(first.data.notifications[okRecipient], "sent");
    assert.match(
      first.data.errors[failedRecipient],
      /see Notification History/,
    );
    assert.deepEqual(templates().sort(), [
      "reassignment_customer",
      "reassignment_trainer",
    ]);
    assert.deepEqual(
      logs()
        .map((n) => n.status)
        .sort(),
      ["failed", "sent"],
    );
    // Retry after the provider recovers.
    failedTemplates.clear();
    provider.length = 0;
    const retry = await send();
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.data.attempted, [failedRecipient]);
    assert.deepEqual(templates(), [failed]);
    assert.deepEqual(retry.data.notifications, {
      learner: "sent",
      instructor: "sent",
    });
    assert.equal(retry.data.errors[failedRecipient], undefined);
    assert.equal(
      rows().find((r) => r.recipient === failedRecipient).attempts,
      2,
    );
    assert.equal(rows().find((r) => r.recipient === okRecipient).attempts, 1);
    provider.length = 0;
    await send();
    assert.equal(provider.length, 0, "nothing is sent once both are sent");
  });

test("both fail: overall Failed, retry attempts both, and a second retry after success sends nothing", async () => {
  await reallocate();
  failedTemplates.add("reassignment_customer").add("reassignment_trainer");
  const first = await send();
  assert.deepEqual(first.data.notifications, {
    learner: "failed",
    instructor: "failed",
  });
  assert.equal(
    schedule().instructor_id,
    replacement,
    "assignment is unaffected by delivery failure",
  );
  failedTemplates.clear();
  provider.length = 0;
  const retry = await send();
  assert.deepEqual(retry.data.attempted.sort(), ["instructor", "learner"]);
  assert.deepEqual(retry.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert.equal(provider.length, 2);
});

test("concurrent retries of failed recipients send each failed recipient once", async () => {
  await reallocate();
  failedTemplates.add("reassignment_customer").add("reassignment_trainer");
  await send();
  failedTemplates.clear();
  provider.length = 0;
  const results = await Promise.all(Array.from({ length: 6 }, () => send()));
  assert(results.every((r) => r.status === 200));
  assert.equal(provider.length, 2);
  assert.deepEqual(
    rows().map((r) => r.attempts),
    [2, 2],
  );
});

test("an in-progress claim by another user is not stolen, but an abandoned claim is recovered after its lease", async () => {
  await reallocate();
  db(
    `SELECT * FROM claim_reassignment_notifications('${event().id}','${actor}');`,
  );
  assert.deepEqual(
    rows().map((r) => r.status),
    ["sending", "sending"],
  );
  const blocked = await send();
  assert.equal(blocked.status, 200);
  assert.deepEqual(blocked.data.attempted, []);
  assert.deepEqual(blocked.data.notifications, {
    learner: "sending",
    instructor: "sending",
  });
  assert.equal(provider.length, 0);
  db(
    `UPDATE trainer_reallocation_notification SET claimed_at=now()-interval '11 minutes';`,
  );
  const recovered = await send();
  assert.deepEqual(recovered.data.attempted.sort(), ["instructor", "learner"]);
  assert.deepEqual(recovered.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert.deepEqual(
    rows().map((r) => r.attempts),
    [2, 2],
  );
});

test("a stale claim holder cannot overwrite a newer attempt, and finishing needs the current token", async () => {
  await reallocate();
  const claims = json(
    db(
      `SELECT jsonb_agg(to_jsonb(c)) FROM claim_reassignment_notifications('${event().id}','${actor}') c;`,
    ),
  );
  const learnerClaim = claims.find((c) => c.notify_recipient === "learner");
  const wrong = await service.rpc("finish_reassignment_notification", {
    p_event_id: event().id,
    p_recipient: "learner",
    p_claim_token: actor,
    p_success: true,
    p_error: null,
  });
  assert.equal(wrong.data, false);
  assert.equal(rows().find((r) => r.recipient === "learner").status, "sending");
  const right = await service.rpc("finish_reassignment_notification", {
    p_event_id: event().id,
    p_recipient: "learner",
    p_claim_token: learnerClaim.notify_token,
    p_success: true,
    p_error: null,
  });
  assert.equal(right.data, true);
  const again = await service.rpc("finish_reassignment_notification", {
    p_event_id: event().id,
    p_recipient: "learner",
    p_claim_token: learnerClaim.notify_token,
    p_success: false,
    p_error: "late",
  });
  assert.equal(again.data, false, "a finished claim cannot be finished twice");
  assert.equal(rows().find((r) => r.recipient === "learner").status, "sent");
  assert.deepEqual(event().notifications, {
    learner: "sent",
    instructor: "sending",
  });
});

test("database identity: one row per event and recipient; the service role cannot write rows directly", async () => {
  await reallocate();
  await send();
  assert.throws(
    () =>
      db(
        `INSERT INTO trainer_reallocation_notification(event_id,recipient) VALUES('${event().id}','learner');`,
      ),
    /duplicate key|trainer_reallocation_notification_identity/,
  );
  assert.throws(
    () =>
      db(
        `INSERT INTO trainer_reallocation_notification(event_id,recipient) VALUES('${event().id}','previous_instructor');`,
      ),
    /check constraint/,
  );
  assert.throws(
    () =>
      db(
        `UPDATE trainer_reallocation_notification SET status='sent',sent_at=NULL WHERE recipient='learner';`,
      ),
    /check constraint/,
  );
  const write = await service
    .from("trainer_reallocation_notification")
    .update({ status: "pending" });
  assert(write.error, "the service role has no direct write access");
  assert.equal(
    rows().every((r) => r.status === "sent"),
    true,
  );
});

test("historical event states are preserved: a legacy Sent recipient is never resent, legacy failed/skipped are sent", async () => {
  await reallocate();
  db(
    `UPDATE trainer_reallocation_event SET notifications='{"learner":"sent","instructor":"failed"}',notification_errors='{"instructor":"old failure"}',notification_claimed_at=now() WHERE status='reallocated';`,
  );
  const retry = await send();
  assert.deepEqual(retry.data.attempted, ["instructor"]);
  assert.deepEqual(templates(), ["reassignment_trainer"]);
  assert.deepEqual(retry.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
  await reallocate();
  db(
    `UPDATE trainer_reallocation_event SET notifications='{"learner":"skipped","instructor":"skipped"}' WHERE status='reallocated';`,
  );
  const skipped = await send();
  assert.deepEqual(skipped.data.attempted.sort(), ["instructor", "learner"]);
});

test("a class changed after reallocation cannot be notified for the stale record; the new assignment has its own record", async () => {
  await reallocate();
  const first = event();
  db(`UPDATE "Instructor" SET status='active' WHERE id_instructor='${source}';
    UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${replacement}';
    UPDATE trainer_reallocation SET status='resolved' WHERE id='${first.reallocation_id}';
    INSERT INTO trainer_reallocation(enrollment_id,learner_id,previous_instructor_id,schedule_id,status,reason)
    VALUES('${enrollment}','${learner}','${replacement}',100,'no_replacement','Synthetic later escalation');`);
  const second = await request(await body("overrideAssign", source));
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.notEqual(event().id, first.id);
  const stale = await send({ eventId: first.id });
  assert.equal(stale.status, 409);
  assert.equal(provider.length, 0);
  const fresh = await send({ eventId: event().id });
  assert.equal(fresh.status, 200);
  assert.equal(provider.length, 2);
  assert.equal(
    new Set(logs().map((n) => n.payload.reassignment_event_id)).size,
    1,
  );
});

test("validation: bad ids are rejected, unrelated classes are not notified, and the endpoint stays permission-gated", async () => {
  await reallocate();
  assert.equal((await send({ scheduleId: -1 })).status, 400);
  assert.equal((await send({ eventId: "not-a-uuid" })).status, 400);
  assert.equal((await send({ scheduleId: 999999 })).status, 404);
  assert.equal((await send({ eventId: actor })).status, 409);
  assert.equal(provider.length, 0);
  const denied = caller.rpc;
  caller.rpc = async (name, args) =>
    name === "can_reallocate_trainers"
      ? { data: false, error: null }
      : denied(name, args);
  try {
    assert.equal((await send()).status, 403);
  } finally {
    caller.rpc = denied;
  }
  assert.equal(provider.length, 0);
  assert.equal(rows().length, 0);
});

test("environments that must not message people refuse to send and change nothing", async () => {
  await reallocate();
  envFlags.TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS = "true";
  try {
    const blocked = await send();
    assert.equal(blocked.status, 409);
    assert.match(blocked.data.error, /disabled in this environment/);
  } finally {
    envFlags.TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS = "false";
  }
  assert.equal(provider.length, 0);
  assert.equal(rows().length, 0);
  assert(
    Object.values(event().notifications).every((v) =>
      ["pending", "skipped"].includes(v),
    ),
    "not sent yet (the installed override RPC may still write the legacy skipped value)",
  );
});

test("missing approved template configuration is logged Failed per recipient and stays retryable", async () => {
  await reallocate();
  db(
    "DELETE FROM app_settings WHERE key IN ('whatsapp_reassignment_customer_template','whatsapp_reassignment_trainer_template');",
  );
  const result = await send();
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.notifications, {
    learner: "failed",
    instructor: "failed",
  });
  assert.equal(provider.length, 0);
  assert(
    logs().every(
      (n) =>
        n.status === "failed" &&
        n.error_message.includes("Approved template content is not configured"),
    ),
  );
  assert.equal(schedule().instructor_id, replacement);
});

test("a failed reassignment never creates a notification identity or message", async () => {
  reset();
  const input = await body();
  db(
    `UPDATE enrollment SET payment_status='pending' WHERE id='${enrollment}';`,
  );
  const result = await request(input);
  assert(result.status >= 400);
  assert.equal(schedule().instructor_id, source);
  assert.equal(rows().length, 0);
  assert.equal(provider.length, 0);
  assert.equal((await send()).status, 404);
});

for (const message_type of ["REASSIGNMENT_CUSTOMER", "REASSIGNMENT_TRAINER"])
  test(`generic send-message still cannot send ${message_type} (only the claimed manual path can)`, async () => {
    await reallocate();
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

test("the heltar sender itself refuses an unclaimed reassignment event (defence in depth)", async () => {
  await reallocate();
  const direct = await heltarSender
    .processMessageRequest("REASSIGNMENT_CUSTOMER", {
      learner_id: learner,
      schedule_id: 100,
      reassignment_event_id: event().id,
    })
    .then(
      () => "sent",
      (error) => error.message,
    );
  assert.match(direct, /committed, claimed reassignment event is required/);
  assert.equal(provider.length, 0);
});

// Real, overlapping database sessions (the HTTP adapter above is synchronous).
function parallelSession(query) {
  assertLocalDatabase(sandbox.db);
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(
      "docker",
      [
        "exec",
        "-i",
        sandbox.db,
        "psql",
        "-X",
        "-w",
        "-U",
        "supabase_admin",
        "-d",
        "postgres",
        "-At",
        "-v",
        "ON_ERROR_STOP=1",
      ],
      { env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
    );
    let out = "",
      err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) =>
      code === 0
        ? resolve({ out: out.trim(), ms: Date.now() - started })
        : reject(new Error(err)),
    );
    child.stdin.end(query);
  });
}

test("overlapping database sessions: a second claimant blocks on the event lock and then owns nothing", async () => {
  await reallocate();
  const id = event().id;
  const first = parallelSession(
    `BEGIN; SELECT count(*) FROM claim_reassignment_notifications('${id}','${actor}'); SELECT pg_sleep(2.5); COMMIT;`,
  );
  await new Promise((resolve) => setTimeout(resolve, 800));
  const second = await parallelSession(
    `SELECT count(*) FROM claim_reassignment_notifications('${id}','${actor}');`,
  );
  const winner = await first;
  assert.match(winner.out, /^2/m, "the first session owns both recipients");
  assert.equal(second.out, "0", "the second session owns nothing");
  assert(
    second.ms >= 1200,
    `second claim waited for the lock (${second.ms}ms)`,
  );
  assert.deepEqual(
    rows().map((r) => [r.status, r.attempts]),
    [
      ["sending", 1],
      ["sending", 1],
    ],
  );
});

test("many simultaneous database sessions claim each recipient exactly once in total", async () => {
  await reallocate();
  const id = event().id;
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      parallelSession(
        `SELECT count(*) FROM claim_reassignment_notifications('${id}','${actor}');`,
      ),
    ),
  );
  const total = results.reduce((sum, r) => sum + Number(r.out), 0);
  assert.equal(total, 2);
  assert.deepEqual(
    rows().map((r) => r.attempts),
    [1, 1],
  );
});

// ---------------------------------------------------------------------------
// Stalled-Sending recovery, delivery-uncertainty and sender-preparation tests
// ---------------------------------------------------------------------------
const ageClaims = (seconds) =>
  db(
    `UPDATE trainer_reallocation_notification SET claimed_at=now()-interval '${seconds} seconds' WHERE status='sending';`,
  );
const claimNow = () =>
  json(
    db(
      `SELECT jsonb_agg(to_jsonb(c)) FROM claim_reassignment_notifications('${event().id}','${actor}') c;`,
    ),
  );
const readerStates = async () =>
  (
    await service.rpc("reassignment_notification_states", {
      p_event_ids: [event().id],
    })
  ).data;
const holdProvider = () => {
  let release;
  const promise = new Promise((resolve) => (release = resolve));
  hold = { promise };
  return (mode = "ok") => release(mode);
};
const detailsOf = async () => {
  const result = await request({ action: "affected", instructorId: source });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.learners
    .flatMap((l) => l.reallocatedClasses ?? [])
    .find((c) => c.schedule_id === 100).details;
};
const direct = (options = {}) =>
  notifier(
    service,
    { scheduleId: 100, eventId: event().id, actorId: actor },
    { background: (work) => background.push(work), ...options },
  );
const NEVER_FINISH = (name) =>
  name === "finish_reassignment_notification" ||
  name === "reconcile_reassignment_notification";

test("a claim records when it started; the database marks it stalled only after the 10-minute lease", async () => {
  await reallocate();
  assert.deepEqual(
    (await readerStates()).map((r) => [r.recipient, r.status, r.stale]).sort(),
    [
      ["instructor", "pending", false],
      ["learner", "pending", false],
    ],
  );
  claimNow();
  const fresh = await readerStates();
  assert(
    fresh.every(
      (r) =>
        r.status === "sending" &&
        r.stale === false &&
        r.attempts === 1 &&
        Number.isFinite(Date.parse(r.claimed_at)),
    ),
  );
  ageClaims(599);
  assert(
    (await readerStates()).every((r) => r.stale === false),
    "9m59s is not stalled",
  );
  ageClaims(601);
  assert(
    (await readerStates()).every((r) => r.stale === true),
    "10m01s is stalled",
  );
  // Sent and failed recipients are never stalled, however old.
  db(
    `UPDATE trainer_reallocation_notification SET status='sent',claim_token=NULL,sent_at=now() WHERE recipient='learner';`,
  );
  const mixed = Object.fromEntries(
    (await readerStates()).map((r) => [r.recipient, [r.status, r.stale]]),
  );
  assert.deepEqual(mixed.learner, ["sent", false]);
  assert.deepEqual(mixed.instructor, ["sending", true]);
});

test("legacy event summaries are read too: an old Sending claim with no row becomes stalled after the lease", async () => {
  await reallocate();
  db(
    `UPDATE trainer_reallocation_event SET notifications='{"learner":"sending","instructor":"sent"}',notification_claimed_at=now()-interval '11 minutes' WHERE status='reallocated';`,
  );
  let rowsByRecipient = Object.fromEntries(
    (await readerStates()).map((r) => [r.recipient, r]),
  );
  assert.equal(rowsByRecipient.learner.status, "sending");
  assert.equal(rowsByRecipient.learner.stale, true);
  assert.equal(rowsByRecipient.instructor.status, "sent");
  db(
    `UPDATE trainer_reallocation_event SET notification_claimed_at=now()-interval '1 minute' WHERE status='reallocated';`,
  );
  rowsByRecipient = Object.fromEntries(
    (await readerStates()).map((r) => [r.recipient, r]),
  );
  assert.equal(rowsByRecipient.learner.stale, false);
  // The same legacy claim is recoverable by a send once stalled; sent is not resent.
  db(
    `UPDATE trainer_reallocation_event SET notification_claimed_at=now()-interval '11 minutes' WHERE status='reallocated';`,
  );
  const retry = await send();
  assert.deepEqual(retry.data.attempted, ["learner"]);
  assert.deepEqual(templates(), ["reassignment_customer"]);
});

test("the Reallocated list reads pending, sending, stalled and sent for the class, with the claim start time", async () => {
  await reallocate();
  const pending = await detailsOf();
  assert.equal(pending.notification_event_id, event().id);
  assert.deepEqual(pending.notifications, {
    learner: "pending",
    instructor: "pending",
  });
  claimNow();
  const sending = await detailsOf();
  assert.deepEqual(sending.notifications, {
    learner: "sending",
    instructor: "sending",
  });
  assert(
    Object.keys(sending.notification_claimed_at).sort().join() ===
      "instructor,learner",
  );
  ageClaims(601);
  const stalled = await detailsOf();
  assert.deepEqual(stalled.notifications, {
    learner: "stalled",
    instructor: "stalled",
  });
  assert(Number.isFinite(Date.parse(stalled.notification_claimed_at.learner)));
  db(
    `UPDATE trainer_reallocation_notification SET status='sent',claim_token=NULL,sent_at=now() WHERE recipient='learner';`,
  );
  const partial = await detailsOf();
  assert.deepEqual(partial.notifications, {
    learner: "sent",
    instructor: "stalled",
  });
  assert.equal(partial.notification_claimed_at.learner, undefined);
});

test("a stalled claim is retried from the normal send action: only stalled recipients, never a Sent one", async () => {
  await reallocate();
  claimNow();
  ageClaims(601);
  db(`UPDATE trainer_reallocation_notification SET status='sent',claim_token=NULL,sent_at=now() WHERE recipient='learner';
    UPDATE trainer_reallocation_event SET notifications='{"learner":"sent","instructor":"sending"}' WHERE status='reallocated';`);
  const retry = await send();
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
  assert.deepEqual(retry.data.attempted, ["instructor"]);
  assert.deepEqual(templates(), ["reassignment_trainer"]);
  assert.deepEqual(retry.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert.deepEqual(retry.data.reconciled, []);
  assert.deepEqual(
    rows().map((r) => [r.recipient, r.status, r.attempts]),
    [
      ["instructor", "sent", 2],
      ["learner", "sent", 1],
    ],
  );
});

test("a fresh Sending claim (inside the lease) is never taken over", async () => {
  await reallocate();
  claimNow();
  ageClaims(540);
  const blocked = await send();
  assert.deepEqual(blocked.data.attempted, []);
  assert.deepEqual(blocked.data.notifications, {
    learner: "sending",
    instructor: "sending",
  });
  assert.equal(provider.length, 0);
});

test("a Sent recipient is never reclaimed, however old its claim", async () => {
  await reallocate();
  assert.equal((await send()).status, 200);
  db(
    `UPDATE trainer_reallocation_notification SET claimed_at=now()-interval '30 days';`,
  );
  provider.length = 0;
  const again = await send();
  assert.deepEqual(again.data.attempted, []);
  assert.deepEqual(again.data.reconciled, []);
  assert.deepEqual(again.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert.equal(provider.length, 0);
});

test("delivered but the outcome could not be saved: stays Sending, then recovery closes it as Sent WITHOUT resending", async () => {
  await reallocate();
  faults.rpc = NEVER_FINISH;
  const first = await send();
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual(first.data.unconfirmed.sort(), ["instructor", "learner"]);
  assert.equal(provider.length, 2);
  assert(
    logs().every((n) => n.status === "sent"),
    "the sender's own log recorded delivery",
  );
  assert.deepEqual(
    rows().map((r) => r.status),
    ["sending", "sending"],
  );
  faults.rpc = null;
  // Inside the lease the claim is respected.
  const early = await send();
  assert.deepEqual(early.data.attempted, []);
  assert.equal(provider.length, 2);
  ageClaims(601);
  const recovered = await send();
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
  assert.deepEqual(recovered.data.reconciled.sort(), ["instructor", "learner"]);
  assert.deepEqual(recovered.data.attempted, []);
  assert.deepEqual(recovered.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert.equal(provider.length, 2, "no duplicate message");
  assert.equal(logs().length, 2);
  assert.deepEqual(
    rows().map((r) => [r.status, r.attempts]),
    [
      ["sent", 1],
      ["sent", 1],
    ],
  );
  assert.deepEqual(event().notifications, {
    learner: "sent",
    instructor: "sent",
  });
});

test("provider failed and the outcome could not be saved: recovery resends because the log shows failure, not delivery", async () => {
  await reallocate();
  failedTemplates.add("reassignment_customer").add("reassignment_trainer");
  faults.rpc = NEVER_FINISH;
  const first = await send();
  assert.deepEqual(first.data.unconfirmed.sort(), ["instructor", "learner"]);
  assert(logs().every((n) => n.status === "failed"));
  faults.rpc = null;
  failedTemplates.clear();
  provider.length = 0;
  ageClaims(601);
  const recovered = await send();
  assert.deepEqual(recovered.data.attempted.sort(), ["instructor", "learner"]);
  assert.deepEqual(recovered.data.reconciled, []);
  assert.equal(provider.length, 2);
  assert.deepEqual(recovered.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
});

test("a transient failure to save the outcome is retried and the recipient ends Sent", async () => {
  await reallocate();
  let failures = 0;
  faults.rpc = (name) =>
    name === "finish_reassignment_notification" && failures++ < 2;
  const result = await send();
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.deepEqual(result.data.unconfirmed, []);
  assert.deepEqual(result.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert.equal(provider.length, 2);
});

test("a provider call that never answers is NOT marked Failed: it stays Sending, settles when it answers, and is never resent", async () => {
  await reallocate();
  const release = holdProvider();
  const result = await direct({ timeoutMs: 300 });
  assert.deepEqual(result.unconfirmed.sort(), ["instructor", "learner"]);
  assert.deepEqual(result.notifications, {
    learner: "sending",
    instructor: "sending",
  });
  assert(!Object.values(result.notifications).includes("failed"));
  assert.equal(provider.length, 2);
  assert.equal(background.length, 2);
  release("ok");
  await Promise.all(background);
  assert.deepEqual(event().notifications, {
    learner: "sent",
    instructor: "sent",
  });
  assert(logs().every((n) => n.status === "sent"));
  provider.length = 0;
  const again = await send();
  assert.deepEqual(again.data.attempted, []);
  assert.equal(provider.length, 0);
});

test("a provider call that answers with a failure after the timeout settles as Failed and is then retryable", async () => {
  await reallocate();
  const release = holdProvider();
  const result = await direct({ timeoutMs: 300 });
  assert.deepEqual(result.unconfirmed.sort(), ["instructor", "learner"]);
  release("fail");
  await Promise.all(background);
  assert.deepEqual(event().notifications, {
    learner: "failed",
    instructor: "failed",
  });
  hold = null;
  provider.length = 0;
  const retry = await send();
  assert.deepEqual(retry.data.attempted.sort(), ["instructor", "learner"]);
  assert.deepEqual(retry.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
});

test("worker lost after a timeout, provider delivered later: recovery sees the delivery and does not resend", async () => {
  await reallocate();
  const release = holdProvider();
  faults.rpc = NEVER_FINISH; // the late continuation cannot record anything
  const result = await direct({ timeoutMs: 300 });
  assert.deepEqual(result.unconfirmed.sort(), ["instructor", "learner"]);
  release("ok");
  await Promise.all(background);
  faults.rpc = null;
  assert.deepEqual(
    rows().map((r) => r.status),
    ["sending", "sending"],
  );
  assert(logs().every((n) => n.status === "sent"));
  provider.length = 0;
  ageClaims(601);
  const recovered = await send();
  assert.deepEqual(recovered.data.reconciled.sort(), ["instructor", "learner"]);
  assert.equal(provider.length, 0, "the delivered message is not sent again");
  assert.deepEqual(recovered.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
});

test("evidence from an EARLIER failed attempt never settles a newer uncertain attempt", async () => {
  await reallocate();
  failedTemplates.add("reassignment_customer").add("reassignment_trainer");
  assert.deepEqual((await send()).data.notifications, {
    learner: "failed",
    instructor: "failed",
  });
  failedTemplates.clear();
  const release = holdProvider();
  const retry = await direct({ timeoutMs: 300 });
  assert.deepEqual(retry.unconfirmed.sort(), ["instructor", "learner"]);
  assert.deepEqual(retry.notifications, {
    learner: "sending",
    instructor: "sending",
  });
  release("ok");
  await Promise.all(background);
  assert.deepEqual(event().notifications, {
    learner: "sent",
    instructor: "sent",
  });
});

test("reconciliation settles only the current claim and never guesses", async () => {
  await reallocate();
  const claims = claimNow();
  const learnerClaim = claims.find((c) => c.notify_recipient === "learner");
  const call = (token) =>
    service.rpc("reconcile_reassignment_notification", {
      p_event_id: event().id,
      p_recipient: "learner",
      p_claim_token: token,
    });
  assert.equal((await call(learnerClaim.notify_token)).data, "unknown");
  assert.equal((await call(actor)).data, "superseded");
  assert.equal(rows().find((r) => r.recipient === "learner").status, "sending");
});

test("the WhatsApp sender is prepared BEFORE anything is claimed: an import/initialisation failure strands nothing", async () => {
  await reallocate();
  await assert.rejects(
    () =>
      direct({
        loadSender: async () => {
          throw new Error("module initialisation failed");
        },
      }),
    (error) =>
      error.status === 503 && /no notification was claimed/.test(error.message),
  );
  await assert.rejects(
    () => direct({ loadSender: async () => ({}) }),
    (error) => error.status === 503,
  );
  assert.equal(
    rows().length,
    0,
    "no notification identity was created or claimed",
  );
  assert.equal(provider.length, 0);
  assert(
    Object.values(event().notifications).every((v) =>
      ["pending", "skipped"].includes(v),
    ),
  );
  assert.equal(event().notification_claimed_at, null);
});

test("a failed sender preparation leaves an existing stalled claim untouched and recoverable later", async () => {
  await reallocate();
  claimNow();
  ageClaims(601);
  const before = rows();
  await assert.rejects(
    () =>
      direct({
        loadSender: async () => {
          throw new Error("import failed");
        },
      }),
    (error) => error.status === 503,
  );
  assert.deepEqual(rows(), before);
  const recovered = await send();
  assert.deepEqual(recovered.data.attempted.sort(), ["instructor", "learner"]);
  assert.deepEqual(recovered.data.notifications, {
    learner: "sent",
    instructor: "sent",
  });
});

test("a missing WhatsApp provider key is refused before any claim", async () => {
  await reallocate();
  envFlags.HELTAR_API_KEY = "";
  const refused = await send();
  assert.equal(refused.status, 503);
  assert.match(refused.data.error, /sender is unavailable/);
  assert.equal(rows().length, 0);
  assert.equal(provider.length, 0);
});

test("concurrent recovery of stalled claims: many requests, exactly one retry per stalled recipient", async () => {
  await reallocate();
  claimNow();
  ageClaims(601);
  const results = await Promise.all(Array.from({ length: 6 }, () => send()));
  assert(
    results.every((r) => r.status === 200),
    JSON.stringify(results.map((r) => r.data)),
  );
  assert.equal(provider.length, 2);
  assert.equal(results.flatMap((r) => r.data.attempted).length, 2);
  assert.deepEqual(
    rows().map((r) => [r.status, r.attempts]),
    [
      ["sent", 2],
      ["sent", 2],
    ],
  );
});

test("overlapping database sessions recovering stalled claims claim each recipient exactly once", async () => {
  await reallocate();
  claimNow();
  ageClaims(601);
  const id = event().id;
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      parallelSession(
        `SELECT notify_recipient||':'||notify_action FROM claim_reassignment_notifications('${id}','${actor}');`,
      ),
    ),
  );
  const decisions = results
    .flatMap((r) => r.out.split("\n").filter(Boolean))
    .sort();
  assert.deepEqual(decisions, ["instructor:claimed", "learner:claimed"]);
  assert.deepEqual(
    rows().map((r) => r.attempts),
    [2, 2],
  );
});

test("overlapping sessions with delivery proof close each stalled recipient as sent exactly once and claim nothing", async () => {
  await reallocate();
  faults.rpc = NEVER_FINISH;
  await send();
  faults.rpc = null;
  ageClaims(601);
  const id = event().id;
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      parallelSession(
        `SELECT notify_recipient||':'||notify_action FROM claim_reassignment_notifications('${id}','${actor}');`,
      ),
    ),
  );
  const decisions = results
    .flatMap((r) => r.out.split("\n").filter(Boolean))
    .sort();
  assert.deepEqual(decisions, [
    "instructor:confirmed_sent",
    "learner:confirmed_sent",
  ]);
  assert.deepEqual(
    rows().map((r) => [r.status, r.attempts]),
    [
      ["sent", 1],
      ["sent", 1],
    ],
  );
  assert.equal(provider.length, 2);
});
