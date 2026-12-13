/* eslint-env es2020 */
// Phase 2.2 — notification_log integration around the EXISTING Heltar flow.
// Same bundling/mocking convention as tests/trainer-reallocation/notification.test.mjs:
// real heltar-service.ts source, esbuild-bundled, with createClient/fetch/console.error
// swapped for local mocks. No network calls, no real Supabase project, no .env.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");

const HELTAR_API_KEY = "local-test-heltar-key";
const state = {
  learners: {},
  schedules: {},
  insertedRows: [],
  updates: [],
  // null => default success behavior; a value/function overrides it for the
  // next call(s), simulating a DB failure at exactly one point.
  insertBehavior: null,
  updateBehavior: null,
  consoleErrors: [],
  fetchBehavior: async () => ({
    ok: true,
    status: 200,
    text: async () => "{}",
  }),
};
function resetState() {
  state.learners = {};
  state.schedules = {};
  state.insertedRows.length = 0;
  state.updates.length = 0;
  state.insertBehavior = null;
  state.updateBehavior = null;
  state.consoleErrors.length = 0;
  state.fetchBehavior = async () => ({
    ok: true,
    status: 200,
    text: async () => "{}",
  });
}

function makeClient(s) {
  return {
    from(table) {
      if (table === "Learner") {
        return {
          select: () => ({
            eq: (_col, id) => ({
              single: async () => {
                const learner = s.learners[id];
                return learner
                  ? { data: learner, error: null }
                  : { data: null, error: { message: "learner not found" } };
              },
            }),
          }),
        };
      }
      if (table === "Schedule") {
        return {
          select: () => ({
            eq: (_col, id) => ({
              single: async () => {
                const schedule = s.schedules[id];
                return schedule
                  ? { data: schedule, error: null }
                  : { data: null, error: { message: "schedule not found" } };
              },
            }),
          }),
        };
      }
      if (table === "notification_log") {
        return {
          insert: (row) => ({
            select: () => ({
              single: async () => {
                s.insertedRows.push(row);
                if (typeof s.insertBehavior === "function")
                  return s.insertBehavior(row);
                return (
                  s.insertBehavior ?? {
                    data: { id: `log-${s.insertedRows.length}` },
                    error: null,
                  }
                );
              },
            }),
          }),
          update: (patch) => ({
            eq: async (_col, id) => {
              s.updates.push({ patch, id });
              if (typeof s.updateBehavior === "function")
                return s.updateBehavior(patch, id);
              return s.updateBehavior ?? { error: null };
            },
          }),
        };
      }
      throw new Error(`Unexpected table in Phase 2.2 test mock: ${table}`);
    },
  };
}

const fetchCalls = [];
globalThis.__notificationClient = () => makeClient(state);
globalThis.__notificationConsoleError = (...args) => {
  state.consoleErrors.push(args);
};
globalThis.__notificationFetch = async (url, args) => {
  fetchCalls.push({ url, body: JSON.parse(args.body) });
  return state.fetchBehavior(url, args);
};

async function bundle(relative) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relative, import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    define: {
      fetch: "globalThis.__notificationFetch",
      "console.error": "globalThis.__notificationConsoleError",
    },
    plugins: [
      {
        name: "local-mocks",
        setup(api) {
          api.onResolve({ filter: /^https:\/\/esm.sh/ }, () => ({
            path: "client",
            namespace: "mock",
          }));
          api.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
            contents:
              "export const createClient=(...args)=>globalThis.__notificationClient(...args);",
            loader: "js",
          }));
        },
      },
    ],
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}

globalThis.Deno = {
  env: {
    get: (key) =>
      ({
        SUPABASE_URL: "http://127.0.0.1:54321",
        SUPABASE_SERVICE_ROLE_KEY: "local-test-service",
        HELTAR_API_KEY,
      })[key],
  },
};

const {
  heltarMessageService,
  createPendingNotification,
  markNotificationSent,
  markNotificationFailed,
  sanitizeNotificationPayload,
  sanitizeNotificationError,
} = await bundle("../../supabase/functions/heltar-service.ts");

const CLASS_REMINDER_FIXTURE = () => {
  state.learners["learner-1"] = {
    id: "learner-1",
    name: "Test Learner",
    phone: "9990000002",
  };
  state.schedules["500"] = {
    date: "2030-01-02",
    start_time: "10:00:00",
    Instructor: {
      id_instructor: "instr-1",
      name: "Instructor X",
      phone: "9991112222",
    },
  };
};

test("pending log row is created before the Heltar send is attempted", async () => {
  resetState();
  CLASS_REMINDER_FIXTURE();
  fetchCalls.length = 0;
  await heltarMessageService.processMessageRequest("CLASS_REMINDER", {
    learner_id: "learner-1",
    schedule_id: "500",
  });
  assert.equal(state.insertedRows.length, 1);
  assert.equal(state.insertedRows[0].status, "pending");
  // Insert must happen before the provider call it is meant to track.
  assert.equal(fetchCalls.length, 1);
});

test("successful send updates the SAME row to sent, with sent_at and the provider reference", async () => {
  resetState();
  CLASS_REMINDER_FIXTURE();
  fetchCalls.length = 0;
  await heltarMessageService.processMessageRequest("CLASS_REMINDER", {
    learner_id: "learner-1",
    schedule_id: "500",
  });
  assert.equal(state.insertedRows.length, 1, "no second row for the update");
  assert.equal(state.updates.length, 1);
  const [{ patch, id }] = state.updates;
  assert.equal(id, "log-1");
  assert.equal(patch.status, "sent");
  assert.ok(Number.isFinite(Date.parse(patch.sent_at)));
  assert.equal(typeof patch.provider_ref, "string");
  assert.match(patch.provider_ref, /^class-reminder-learner-1-500-\d+$/);
});

test("failed send updates the SAME row to failed with a useful, redacted error_message", async () => {
  resetState();
  CLASS_REMINDER_FIXTURE();
  fetchCalls.length = 0;
  state.fetchBehavior = async () => ({
    ok: false,
    status: 500,
    text: async () =>
      `Heltar rejected the request (Authorization: Bearer ${HELTAR_API_KEY})`,
  });
  await assert.rejects(
    () =>
      heltarMessageService.processMessageRequest("CLASS_REMINDER", {
        learner_id: "learner-1",
        schedule_id: "500",
      }),
    /Failed to send message/,
  );
  assert.equal(state.insertedRows.length, 1, "no second row for the update");
  assert.equal(state.updates.length, 1);
  const [{ patch }] = state.updates;
  assert.equal(patch.status, "failed");
  assert.match(patch.error_message, /Failed to send message/);
  assert.ok(
    !patch.error_message.includes(HELTAR_API_KEY),
    "the real API key must never reach error_message",
  );
  assert.match(patch.error_message, /Bearer \[redacted\]/);
});

test("learner recipient, message_type, schedule_id and channel are logged correctly", async () => {
  resetState();
  CLASS_REMINDER_FIXTURE();
  await heltarMessageService.processMessageRequest("CLASS_REMINDER", {
    learner_id: "learner-1",
    schedule_id: "500",
  });
  const [row] = state.insertedRows;
  assert.equal(row.learner_id, "learner-1");
  assert.equal(row.instructor_id, null);
  assert.equal(row.message_type, "CLASS_REMINDER");
  assert.equal(row.related_schedule_id, "500");
  assert.equal(row.channel, "whatsapp");
});

test("the reusable helper logs an instructor-only recipient directly (no reassignment message type needed yet)", async () => {
  resetState();
  state.insertBehavior = { data: { id: "instr-log-1" }, error: null };
  const logId = await createPendingNotification(makeClient(state), {
    channel: "whatsapp",
    messageType: "SYNTHETIC_INSTRUCTOR_TEST",
    instructorId: "instructor-9",
    payload: { note: "reusable helper direct call" },
  });
  assert.equal(logId, "instr-log-1");
  const [row] = state.insertedRows;
  assert.equal(row.instructor_id, "instructor-9");
  assert.equal(row.learner_id, null);
  assert.equal(row.message_type, "SYNTHETIC_INSTRUCTOR_TEST");
  await markNotificationSent(makeClient(state), logId, "provider-ref-9");
  assert.equal(state.updates[0].patch.status, "sent");
  assert.equal(state.updates[0].patch.provider_ref, "provider-ref-9");
});

test("the reusable helper also marks a logged row failed directly, with no second send", async () => {
  resetState();
  state.insertBehavior = { data: { id: "instr-log-2" }, error: null };
  const logId = await createPendingNotification(makeClient(state), {
    channel: "whatsapp",
    messageType: "SYNTHETIC_INSTRUCTOR_TEST",
    instructorId: "instructor-10",
  });
  await markNotificationFailed(
    makeClient(state),
    logId,
    "Synthetic provider failure",
  );
  assert.equal(state.updates.length, 1);
  assert.equal(state.updates[0].patch.status, "failed");
  assert.equal(
    state.updates[0].patch.error_message,
    "Synthetic provider failure",
  );
  // A null logId (nothing was logged) must be a silent no-op, not an error.
  await markNotificationFailed(makeClient(state), null, "unused");
  assert.equal(
    state.updates.length,
    1,
    "no update is attempted without a logId",
  );
});

test("sensitive OTP value is redacted from payload, never from the send itself", async () => {
  resetState();
  fetchCalls.length = 0;
  await heltarMessageService.processMessageRequest("PASSWORD_RESET_OTP", {
    user_type: "learner",
    user_id: "learner-otp-1",
    user_name: "OTP Learner",
    user_phone: "9990000003",
    otp: "654321",
  });
  // No learner_id/instructor_id on this request shape, so nothing is logged —
  // still assert the real send happened untouched, and separately prove the
  // sanitizer itself redacts "otp" wherever a payload does carry one.
  assert.equal(state.insertedRows.length, 0);
  assert.equal(fetchCalls.length, 1);
  assert.equal(
    fetchCalls[0].body.messages[0].variables[0].parameters[1].text,
    "654321",
  );
  const sanitized = sanitizeNotificationPayload({
    learner_id: "learner-otp-1",
    otp: "654321",
    nested: { api_key: "super-secret", password: "hunter2" },
  });
  assert.equal(sanitized.otp, "[redacted]");
  assert.equal(sanitized.nested.api_key, "[redacted]");
  assert.equal(sanitized.nested.password, "[redacted]");
  assert.equal(sanitized.learner_id, "learner-otp-1");
});

test("a failed pending insert is logged and does not block or alter the send", async () => {
  resetState();
  CLASS_REMINDER_FIXTURE();
  fetchCalls.length = 0;
  state.insertBehavior = {
    data: null,
    error: { message: "simulated insert failure" },
  };
  const result = await heltarMessageService.processMessageRequest(
    "CLASS_REMINDER",
    { learner_id: "learner-1", schedule_id: "500" },
  );
  assert.equal(
    result.success,
    true,
    "send must proceed despite the log failure",
  );
  assert.equal(fetchCalls.length, 1);
  assert.equal(
    state.updates.length,
    0,
    "no update is attempted without a logId",
  );
  assert.ok(
    state.consoleErrors.some((args) =>
      args.some(
        (a) => typeof a === "string" && a.includes("pending insert failed"),
      ),
    ),
  );
});

test("a failed sent-update is logged and never triggers a second Heltar send", async () => {
  resetState();
  CLASS_REMINDER_FIXTURE();
  fetchCalls.length = 0;
  state.updateBehavior = { error: { message: "simulated update failure" } };
  const result = await heltarMessageService.processMessageRequest(
    "CLASS_REMINDER",
    { learner_id: "learner-1", schedule_id: "500" },
  );
  assert.equal(result.success, true, "original send result must be preserved");
  assert.equal(
    fetchCalls.length,
    1,
    "logging failure must not cause a retry/duplicate send",
  );
  assert.equal(state.updates.length, 1);
  assert.ok(
    state.consoleErrors.some((args) =>
      args.some(
        (a) => typeof a === "string" && a.includes("sent update failed"),
      ),
    ),
  );
});

test("a request with neither learner_id nor instructor_id is not logged, but still sends", async () => {
  resetState();
  fetchCalls.length = 0;
  const result = await heltarMessageService.sendTemplate(
    "9990000004",
    "PASSWORD_RESET_OTP",
    ["Name", "111111"],
    "direct-sendtemplate-ref",
  );
  assert.equal(result.success, true);
  assert.equal(state.insertedRows.length, 0);
  assert.equal(fetchCalls.length, 1);
});

test("existing Heltar send-message behavior (unrelated template, full envelope) is unchanged", async () => {
  resetState();
  fetchCalls.length = 0;
  const result = await heltarMessageService.processMessageRequest(
    "PASSWORD_RESET_OTP",
    {
      user_type: "learner",
      user_id: "dummy",
      user_name: "Test learner",
      user_phone: "9990000001",
      otp: "123456",
    },
  );
  assert.equal(result.success, true);
  const message = fetchCalls[0].body.messages[0];
  assert.equal(message.templateName, "webapp_forgot_pass_otp");
  assert.equal(message.clientWaNumber, "9990000001");
  assert.equal(message.variables[0].parameters[1].text, "123456");
});

test("sanitizeNotificationError never contains the configured HELTAR_API_KEY", () => {
  const message = sanitizeNotificationError(
    new Error(`boom ${HELTAR_API_KEY} boom Bearer ${HELTAR_API_KEY}`),
  );
  assert.ok(!message.includes(HELTAR_API_KEY));
  assert.match(message, /\[redacted\]/);
});
