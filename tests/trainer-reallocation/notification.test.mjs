/* eslint-env es2020 */
// Regression coverage for removal: retired decision messages must never reach
// Heltar, even through a stale client or a service-authenticated request.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const calls = [];
let handler;
globalThis.Deno = {
  env: {
    get: (key) =>
      ({
        SUPABASE_URL: "http://127.0.0.1:54321",
        SUPABASE_SERVICE_ROLE_KEY: "local-test-service",
        HELTAR_API_KEY: "local-test-heltar-key",
        TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS: "false",
      })[key],
  },
  serve: (fn) => {
    handler = fn;
  },
};
globalThis.__notificationClient = () => ({
  rpc: async () => {
    throw Error("Decision notification RPC must never run");
  },
  from: () => {
    throw Error("Retired decision sender must not read contacts");
  },
});
globalThis.__notificationFetch = async (url, args) => {
  assert.equal(url, "https://api.heltar.com/v1/messages/send");
  calls.push(JSON.parse(args.body));
  return { ok: true };
};
globalThis.__expectedMessagingError = () => {};
async function bundle(relative) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relative, import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    define: {
      fetch: "globalThis.__notificationFetch",
      "console.error": "globalThis.__expectedMessagingError",
    },
    plugins: [
      {
        name: "local-mocks",
        setup(build) {
          build.onResolve({ filter: /^https:\/\/esm.sh/ }, () => ({
            path: "client",
            namespace: "mock",
          }));
          build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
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
const { heltarMessageService, TEMPLATES } = await bundle(
  "../../supabase/functions/heltar-service.ts",
);
await bundle("../../supabase/functions/send-message/index.ts");

test("learner-decision template is absent from the shared Heltar registry", () => {
  assert.ok(!Object.hasOwn(TEMPLATES, "INSTRUCTOR_LEAVE_PREFERENCE"));
  assert.ok(
    !Object.values(TEMPLATES).some(
      (t) =>
        t.name === "instructor_leave_preference" || t.id === "1861942381909162",
    ),
  );
});
test("direct stale decision requests are unsupported without claims, contact reads or delivery", async () => {
  calls.length = 0;
  await assert.rejects(
    () =>
      heltarMessageService.processMessageRequest(
        "INSTRUCTOR_LEAVE_PREFERENCE",
        {
          decision_id: "old-decision",
          claim_token: "old-claim",
          learner_phone: "+919990000001",
        },
      ),
    /Unknown message type/,
  );
  assert.equal(calls.length, 0);
});
test("direct template dispatch cannot bypass the removal", async () => {
  calls.length = 0;
  await assert.rejects(
    () =>
      heltarMessageService.sendTemplate(
        "919990000001",
        "INSTRUCTOR_LEAVE_PREFERENCE",
        [],
      ),
    /not found/,
  );
  assert.equal(calls.length, 0);
});
for (const token of ["learner", "local-test-service"])
  test(`retired message through send-message fails for ${token === "learner" ? "browser" : "service"} authorization`, async () => {
    calls.length = 0;
    const response = await handler(
      new Request("http://local.invalid", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message_type: "INSTRUCTOR_LEAVE_PREFERENCE",
          decision_id: "old-decision",
          claim_token: "old-claim",
        }),
      }),
    );
    assert.ok(response.status >= 400);
    assert.match((await response.json()).error, /Unknown message type/);
    assert.equal(calls.length, 0);
  });
test("unrelated WhatsApp templates keep their original delivery envelope", async () => {
  calls.length = 0;
  await heltarMessageService.sendTemplate(
    "9990000001",
    "PASSWORD_RESET_OTP",
    ["Name", "123456"],
    "legacy",
  );
  const message = calls[0].messages[0];
  assert.equal(message.templateName, "webapp_forgot_pass_otp");
  assert.equal(message.templateContent, TEMPLATES.PASSWORD_RESET_OTP.content);
  assert.equal(message.refId, "legacy");
  assert.equal(message.clientWaNumber, "9990000001");
});
test("unrelated shared sender requests still work", async () => {
  calls.length = 0;
  const response = await handler(
    new Request("http://local.invalid", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message_type: "PASSWORD_RESET_OTP",
        user_type: "learner",
        user_id: "dummy",
        user_name: "Test learner",
        user_phone: "9990000001",
        otp: "123456",
      }),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).success, true);
  assert.equal(calls.length, 1);
});
test("retired dispatcher and Quick Reply mapper are deleted, not just disabled", async () => {
  await assert.rejects(
    () =>
      readFile(
        new URL(
          "../../supabase/functions/trainer-reallocation/decision-notification.ts",
          import.meta.url,
        ),
      ),
    { code: "ENOENT" },
  );
  const endpoint = await readFile(
    new URL(
      "../../supabase/functions/trainer-reallocation/index.ts",
      import.meta.url,
    ),
    "utf8",
  );
  assert.doesNotMatch(
    endpoint,
    /dispatchDecisionNotification|claim_trainer_decision_notification|set_trainer_decision_leave_dates|functions\.invoke/,
  );
});
