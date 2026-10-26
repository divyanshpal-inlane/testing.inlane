/* eslint-env es2020 */
// node --test tests/notifications/history-db.test.mjs
// Actual installed schema + GoTrue/PostgREST, network=none; synthetic rows only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, beforeEach, test } from "node:test";

import { createClient } from "@supabase/supabase-js";

import {
  notificationCatalog,
  verifyNotificationCatalog,
} from "../../scripts/notification-log-local.mjs";
import { sql } from "../../scripts/phase0-local.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const admin = "00000000-0000-4000-8000-000000000001";
const learner = "00000000-0000-4000-8000-000000000020";
const instructor = "00000000-0000-4000-8000-000000000040";
const special = "00000000-0000-4000-8000-000000000021";
let sandbox, handler, adminToken, serviceToken, beforeRows, beforeCatalog;
let failTable = false,
  failPermission = false;
const calls = [];
const read = (statement) =>
  JSON.parse(
    sql(sandbox.db, statement, { readOnly: true })
      .split(/\r?\n/)
      .find((line) => line.startsWith("{") || line.startsWith("[")),
  );
const db = (statement) => sql(sandbox.db, statement);
const rowFingerprint = () => {
  const tables = read(
    `SELECT jsonb_agg(jsonb_build_object('schema',schemaname,'table',tablename) ORDER BY schemaname,tablename) FROM pg_tables WHERE schemaname IN ('public','auth');`,
  );
  return read(
    `SELECT jsonb_object_agg(name,hash) FROM (${tables.map((t) => `SELECT '${t.schema}.${t.table}' AS name,md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY to_jsonb(t)::text),'')) AS hash FROM "${t.schema}"."${t.table}" t`).join(" UNION ALL ")}) hashes;`,
  );
};
async function transport(input, init) {
  const url = new URL(String(input));
  assert.equal(url.origin, "http://history-sandbox.invalid");
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  const token = headers.get("Authorization")?.replace(/^Bearer /, "");
  calls.push({
    path: url.pathname,
    query: url.search,
    method,
    service: token === serviceToken,
  });
  // Fail the test on ANY mutation or unapproved RPC/network request.
  assert(
    (method === "GET" &&
      [
        "/auth/v1/user",
        "/rest/v1/notification_log",
        "/rest/v1/Admin",
        "/rest/v1/admin_permissions",
        "/rest/v1/User",
        "/rest/v1/user_permissions",
      ].includes(url.pathname)) ||
      (method === "POST" &&
        url.pathname === "/rest/v1/rpc/can_reallocate_trainers"),
    `Unexpected I/O: ${method} ${url.pathname}`,
  );
  if (
    (failTable && url.pathname.endsWith("notification_log")) ||
    (failPermission && url.pathname.endsWith("can_reallocate_trainers"))
  )
    return new Response(
      JSON.stringify({ message: "SYNTHETIC_PRIVATE_SQL_AND_KEY" }),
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
async function request(input = {}, options = {}) {
  const res = await handler(
    new Request("http://local.invalid/notification-history", {
      method: options.method ?? "POST",
      headers: {
        ...(options.token === null
          ? {}
          : { Authorization: `Bearer ${options.token ?? adminToken}` }),
        "Content-Type": "application/json",
      },
      ...(["GET", "OPTIONS"].includes(options.method)
        ? {}
        : { body: options.raw ?? JSON.stringify(input) }),
    }),
  );
  return { status: res.status, data: await res.json(), headers: res.headers };
}
before(async () => {
  sandbox = await installedSandbox();
  adminToken = sandbox.token({
    sub: admin,
    phone: "910000000001",
    role: "authenticated",
  });
  serviceToken = sandbox.token({ role: "service_role" });
  db(`UPDATE "Learner" SET name='Mira Ops',phone='+919876543210' WHERE id='${learner}';
    UPDATE "Instructor" SET name='Ravi Ops',phone='919123456789',status='inactive' WHERE id_instructor='${instructor}';
    INSERT INTO "Learner"(id,name,phone) VALUES('${special}','Literal %(Test), "*"','9000000021');
    INSERT INTO auth.users(id,instance_id,aud,role,phone,phone_confirmed_at,
      email,confirmation_token,recovery_token,email_change_token_new,email_change,
      email_change_token_current,phone_change,phone_change_token,reauthentication_token,
      raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    SELECT v.id::uuid,u.instance_id,u.aud,u.role,v.phone,now(),
      v.id||'@example.invalid','','','','','','','','',
      u.raw_app_meta_data,jsonb_build_object('user_role',v.role),now(),now()
      FROM auth.users u CROSS JOIN (VALUES
        ('${learner}','919876543210','learner'),
        ('${instructor}','919123456789','instructor')
      ) v(id,phone,role) WHERE u.id='${admin}';
    INSERT INTO notification_log(id,learner_id,instructor_id,message_type,related_schedule_id,status,created_at,sent_at,error_message,provider_ref,payload)
    SELECT ('10000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,
      CASE WHEN n%2=1 THEN '${learner}'::uuid END,
      CASE WHEN n%2=0 THEN '${instructor}'::uuid END,
      CASE WHEN n%2=1 THEN 'REASSIGNMENT_CUSTOMER' ELSE 'REASSIGNMENT_TRAINER' END,
      CASE WHEN n<>31 THEN 100 END,
      (ARRAY['pending','sent','failed'])[1+n%3],
      '2035-05-16 11:00Z'::timestamptz + least(n,31)*interval '1 second',
      CASE WHEN n%3=1 THEN '2035-05-16 11:05Z'::timestamptz END,
      CASE WHEN n%3=2 THEN 'Synthetic Heltar HTTP 429' END,
      CASE WHEN n%3=1 THEN 'synthetic-ref-'||n END,
      '{"private_token":"SYNTHETIC_PAYLOAD_SECRET","phone":"SYNTHETIC_STORED_PHONE"}'::jsonb
    FROM generate_series(1,32) n;
    INSERT INTO notification_log(learner_id,message_type,created_at) VALUES('${special}','LEGACY_NOTIFICATION','2030-01-01');`);
  beforeRows = rowFingerprint();
  beforeCatalog = notificationCatalog(sandbox.db);
  verifyNotificationCatalog(beforeCatalog);
  globalThis.Deno = {
    env: {
      get: (key) =>
        ({
          SUPABASE_URL: "http://history-sandbox.invalid",
          SUPABASE_ANON_KEY: "synthetic-anon",
          SUPABASE_SERVICE_ROLE_KEY: "synthetic-service",
        })[key],
    },
    serve: (fn) => {
      handler = fn;
    },
  };
  globalThis.__historyClient = (url, key, options) =>
    createClient(url, key === "synthetic-anon" ? sandbox.anon : serviceToken, {
      ...options,
      global: { ...options.global, fetch: transport },
    });
  const built = await build({
    entryPoints: ["supabase/functions/notification-history/index.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "local-sdk",
        setup(api) {
          api.onResolve({ filter: /^https:\/\/esm.sh/ }, () => ({
            path: "sdk",
            namespace: "fixture",
          }));
          api.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents:
              "export const createClient=(...args)=>globalThis.__historyClient(...args);",
          }));
        },
      },
    ],
  });
  await import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
  );
});
beforeEach(() => {
  calls.length = 0;
  failTable = false;
  failPermission = false;
});
after(async () => {
  try {
    if (sandbox && beforeRows) {
      assert.deepEqual(
        rowFingerprint(),
        beforeRows,
        "Viewer must not modify any public/auth row",
      );
      assert.deepEqual(
        notificationCatalog(sandbox.db),
        beforeCatalog,
        "Viewer must not alter RLS, grants, indexes or schema",
      );
    }
  } finally {
    delete globalThis.Deno;
    delete globalThis.__historyClient;
    if (sandbox) await sandbox.cleanup();
  }
});

test("authorized Ops load is newest-first, fixed 25 + look-ahead, no full count or payload", async () => {
  const r = await request();
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  assert.equal(r.data.rows.length, 25);
  assert.equal(r.data.page_size, 25);
  assert.equal(r.data.has_next, true);
  const expected = read(
    `SELECT jsonb_agg(id ORDER BY created_at DESC,id DESC) FROM (SELECT id,created_at FROM notification_log ORDER BY created_at DESC,id DESC LIMIT 25) n;`,
  );
  assert.deepEqual(
    r.data.rows.map((n) => n.id),
    expected,
  );
  const query = new URLSearchParams(
    calls.find((c) => c.path.endsWith("notification_log")).query,
  );
  assert.equal(query.get("limit"), "26");
  assert.equal(query.get("offset"), "0");
  assert.equal(query.get("order"), "created_at.desc,id.desc");
  assert(!JSON.stringify(r.data).includes("SYNTHETIC_PAYLOAD_SECRET"));
  assert(!JSON.stringify(r.data).includes("SYNTHETIC_STORED_PHONE"));
  assert(!JSON.stringify(r.data).includes("9876543210"));
});
test("second page is bounded, non-overlapping and stops without fake rows", async () => {
  const first = await request(),
    next = await request({ page: 1 });
  assert.equal(next.status, 200);
  assert.equal(next.data.rows.length, 8);
  assert.equal(next.data.has_next, false);
  assert.equal(
    new Set([...first.data.rows, ...next.data.rows].map((n) => n.id)).size,
    33,
  );
});
for (const [recipient, search, id] of [
  ["learner", "mIrA", learner],
  ["instructor", "rAvI", instructor],
  ["all", "mira", learner],
  ["all", "Ravi", instructor],
]) {
  test(`literal name search: ${recipient}/${search}`, async () => {
    const r = await request({ recipient, search });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.rows.length, 16);
    assert(r.data.rows.every((n) => (n.learner_id ?? n.instructor_id) === id));
  });
}
for (const [recipient, id] of [
  ["all", learner],
  ["learner", learner],
  ["all", instructor],
  ["instructor", instructor],
]) {
  test(`exact indexed recipient ID search: ${recipient}/${id}`, async () => {
    const r = await request({ recipient, search: id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.rows.length, 16);
    assert(r.data.rows.every((n) => (n.learner_id ?? n.instructor_id) === id));
  });
}
for (const [search, id] of [
  ["+91 98765 43210", learner],
  ["9123456789", instructor],
]) {
  test(`phone search follows existing digit variants without returning phones (${id})`, async () => {
    const r = await request({ search });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.rows.length, 16);
    assert(r.data.rows.every((n) => (n.learner_id ?? n.instructor_id) === id));
    assert(!JSON.stringify(r.data).includes('"phone"'));
  });
}
test("literal punctuation/wildcard search cannot widen the query or inject filters", async () => {
  const r = await request({ search: '%(Test), "*"' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.rows.length, 1);
  assert.equal(r.data.rows[0].learner_id, special);
  const attack = await request({ search: "Mira),instructor_id.not.is.null" });
  assert.equal(attack.status, 200);
  assert.deepEqual(attack.data.rows, []);
});
for (const status of ["all", "pending", "sent", "failed"]) {
  test(`status filter: ${status}`, async () => {
    const r = await request({ status, recipient: "instructor" });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert(r.data.rows.length > 0);
    assert(
      r.data.rows.every(
        (n) =>
          n.instructor_id === instructor &&
          (status === "all" || n.status === status),
      ),
    );
  });
}
test("all required fields, optional schedule, errors/provider details and older message types survive the projection", async () => {
  const r = await request({ recipient: "learner", search: learner });
  const sent = r.data.rows.find((n) => n.status === "sent" && n.schedule);
  const failed = r.data.rows.find((n) => n.status === "failed");
  assert.equal(sent.message_type, "REASSIGNMENT_CUSTOMER");
  assert.equal(sent.learner.name, "Mira Ops");
  assert.equal(sent.related_schedule_id, 100);
  assert.deepEqual(sent.schedule, {
    id: 100,
    date: "2035-05-15",
    start_time: "09:00:00",
    end_time: "10:00:00",
  });
  assert(sent.created_at && sent.sent_at);
  assert.match(sent.provider_ref, /^synthetic-ref-/);
  assert.equal(failed.error_message, "Synthetic Heltar HTTP 429");
  assert(
    r.data.rows.some(
      (n) => n.related_schedule_id === null && n.schedule === null,
    ),
  );
  const older = await request({ search: special });
  assert.equal(older.data.rows[0].message_type, "LEGACY_NOTIFICATION");
});
test("no matches returns an honest empty result", async () => {
  const r = await request({ search: "No matching synthetic recipient" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.rows, []);
  assert.equal(r.data.has_next, false);
});
test("missing/invalid/expired JWT cannot reach service-role reads", async () => {
  for (const token of [
    null,
    "invalid",
    sandbox.token({ sub: admin, role: "authenticated", exp: 1 }),
  ]) {
    const r = await request({}, { token });
    assert.equal(r.status, 401);
  }
  assert(!calls.some((c) => c.service));
});
for (const [id, phone] of [
  [learner, "919876543210"],
  [instructor, "919123456789"],
]) {
  test(`non-Ops identity ${id} denied, even with spoofed admin metadata`, async () => {
    const r = await request(
      {},
      {
        token: sandbox.token({
          sub: id,
          phone,
          role: "authenticated",
          user_metadata: { user_role: "super_admin" },
        }),
      },
    );
    assert.equal(r.status, 403, JSON.stringify(r.data));
    assert(!calls.some((c) => c.service));
  });
}
test("ordinary admin must have existing schedule_management permission", async () => {
  db(`UPDATE "Admin" SET is_super_admin=false WHERE id='${admin}';`);
  try {
    const denied = await request();
    assert.equal(denied.status, 403);
    assert(!calls.some((c) => c.service));
    db(
      `INSERT INTO admin_permissions(admin_id,permission) VALUES('${admin}','schedule_management'),('${admin}','trainer_coverage_view');`,
    );
    const allowed = await request();
    assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
  } finally {
    db(
      `DELETE FROM admin_permissions WHERE admin_id='${admin}' AND permission IN ('schedule_management','trainer_coverage_view'); UPDATE "Admin" SET is_super_admin=true WHERE id='${admin}';`,
    );
  }
});
test("legacy Schedule Management alone cannot read history without Trainer Coverage View", async () => {
  db(
    `UPDATE "Admin" SET is_super_admin=false WHERE id='${admin}'; INSERT INTO admin_permissions(admin_id,permission) VALUES('${admin}','schedule_management');`,
  );
  try {
    const r = await request();
    assert.equal(r.status, 403);
    assert(!calls.some((call) => call.path.endsWith("/notification_log")));
    assert(!r.data.rows);
  } finally {
    db(
      `DELETE FROM admin_permissions WHERE admin_id='${admin}' AND permission='schedule_management'; UPDATE "Admin" SET is_super_admin=true WHERE id='${admin}';`,
    );
  }
});

test("permission-query and table failures fail closed without leaking private errors", async () => {
  failPermission = true;
  const denied = await request();
  assert.equal(denied.status, 503);
  assert(!calls.some((c) => c.service));
  failPermission = false;
  failTable = true;
  const failed = await request();
  assert.equal(failed.status, 503);
  assert(!JSON.stringify(failed.data).includes("SYNTHETIC_PRIVATE"));
});
test("mutations, unbounded pages, malformed filters and non-read HTTP methods are rejected", async () => {
  for (const input of [
    { action: "resend" },
    { action: "retry" },
    { update: { status: "sent" } },
    { status: "unknown" },
    { status: ["sent"] },
    { recipient: ["all"] },
    { search: "a".repeat(101) },
    { page: -1 },
    { page: 1001 },
    { page: 0.5 },
    { limit: 10000 },
    { sql: "SELECT *" },
  ]) {
    const r = await request(input);
    assert.equal(r.status, 400, JSON.stringify(input));
  }
  assert.equal((await request({}, { raw: "{" })).status, 400);
  assert.equal((await request({}, { method: "DELETE" })).status, 405);
  assert.equal((await request({}, { method: "GET" })).status, 405);
  assert(!calls.some((c) => c.service));
});
test("anonymous preflight is no-store and performs no backend work", async () => {
  assert.equal(
    (await request({}, { method: "OPTIONS", token: null })).status,
    200,
  );
  assert.deepEqual(calls, []);
});
test("browser notification_log reads remain denied, including authorized Ops", () => {
  const r = sandbox.request("/rest/v1/notification_log?select=id", {
    token: adminToken,
  });
  assert.equal(r.status, 403);
  verifyNotificationCatalog(notificationCatalog(sandbox.db));
});
