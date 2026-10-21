// Actual installed LOCAL schema; synthetic users/classes; no migration replay.
// Both API sidecars share the network=none DB's loopback namespace. Host tests
// reach them only through guarded docker exec curl, never published ports.
import assert from "node:assert/strict";
import { randomBytes, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import {
  assertLocalDatabase,
  assertLocalDocker,
  docker,
  LOCAL_DB,
  sql,
} from "../../scripts/phase0-local.mjs";

import { config } from "../trainer-reallocation/fixtures.mjs";

const json = (text) =>
  JSON.parse(text.split(/\r?\n/).find((s) => /^[\[{]/.test(s)));
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
export async function installedSandbox() {
  const db = `phase0-test-${Date.now()}-${process.pid}`;
  const api = `${db}-api`,
    auth = `${db}-auth`;
  const secret = randomBytes(48).toString("base64url");
  const created = [];
  // Only hashes leave the original database for customer/financial tables.
  const fingerprint = () =>
    json(
      sql(
        LOCAL_DB,
        `SELECT jsonb_build_object(
    'schedules',(SELECT md5(string_agg(md5(to_jsonb(s)::text),'' ORDER BY id)) FROM "Schedule" s),
    'enrollments',(SELECT md5(string_agg(md5(to_jsonb(s)::text),'' ORDER BY id)) FROM enrollment s),
    'payments',(SELECT md5(string_agg(md5(to_jsonb(s)::text),'' ORDER BY id)) FROM payment s),
    'payouts',(SELECT md5(string_agg(md5(to_jsonb(s)::text),'' ORDER BY id)) FROM instructor_payout s),
    'settings',(SELECT md5(string_agg(md5(to_jsonb(s)::text),'' ORDER BY key)) FROM app_settings s),
    'history',(SELECT md5(string_agg(md5(to_jsonb(s)::text),'' ORDER BY version)) FROM supabase_migrations.schema_migrations s),
    'manifest',(SELECT md5(string_agg(md5(to_jsonb(s)::text),'' ORDER BY version)) FROM phase0_local_migration_manifest s),
    'cron',(SELECT md5(string_agg(md5(to_jsonb(s)::text),'' ORDER BY jobid)) FROM cron.job s),
    'events',(SELECT count(*) FROM schedule_change_event),
    'runs',(SELECT count(*) FROM schedule_closeout_run),
    'enabled',(SELECT value->'enabled' FROM app_settings WHERE key='phase0_closeout'),
    'active_jobs',(SELECT count(*) FROM cron.job WHERE active));`,
        { readOnly: true, admin: true },
      ),
    );
  const before = fingerprint();
  assert.equal(before.enabled, false);
  assert.equal(before.active_jobs, 0);
  const roles = json(
    sql(
      LOCAL_DB,
      "SELECT jsonb_agg(rolname) FROM pg_roles WHERE rolname NOT LIKE 'pg_%';",
      { readOnly: true },
    ),
  );
  const authVersions = json(
    sql(
      LOCAL_DB,
      "SELECT coalesce(jsonb_agg(version),'[]') FROM auth.schema_migrations;",
      { readOnly: true },
    ),
  );
  // Shared reason catalog and auth migration versions are non-customer metadata.
  const reasons = json(
    sql(
      LOCAL_DB,
      "SELECT jsonb_agg(jsonb_build_object('code',code,'display_name',display_name,'category',category,'active',active)) FROM cancel_reasons;",
      { readOnly: true },
    ),
  );
  assertLocalDatabase(LOCAL_DB);
  const schema = docker([
    "exec",
    LOCAL_DB,
    "sh",
    "-c",
    'PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on" exec pg_dump -U supabase_admin -d postgres --schema-only --no-owner --schema=public --schema=auth --schema=supabase_migrations',
  ]);
  function assertSidecar(name, allowStopped = false) {
    assertLocalDatabase(db);
    const parent = JSON.parse(docker(["inspect", db]))[0];
    const c = JSON.parse(docker(["inspect", name]))[0];
    assert(
      (allowStopped || c.State.Running) &&
        c.Config.Labels?.["inlane.phase0"] === "isolated",
    );
    assert(
      [`container:${db}`, `container:${parent.Id}`].includes(
        c.HostConfig.NetworkMode,
      ),
    );
    assert.equal(
      c.Config.Image,
      name === api
        ? "public.ecr.aws/supabase/postgrest:v16.2"
        : "public.ecr.aws/supabase/gotrue:v2.197.0",
    );
    assert(
      !Object.values(c.NetworkSettings.Ports ?? {}).some((p) => p?.length),
    );
  }
  function request(path, { method = "GET", body, token, headers = {} } = {}) {
    const isAuth = path.startsWith("/auth/v1/");
    assert(
      path.startsWith("/rest/v1/") || isAuth,
      "Only sandbox Auth/PostgREST routes are allowed",
    );
    assertSidecar(isAuth ? auth : api);
    const target = new URL(
      path.replace(isAuth ? "/auth/v1" : "/rest/v1", ""),
      `http://127.0.0.1:${isAuth ? 9999 : 3000}`,
    );
    assert.equal(target.hostname, "127.0.0.1");
    assert.equal(target.port, isAuth ? "9999" : "3000");
    const config = [
      `url = ${JSON.stringify(target.href)}`,
      `request = ${JSON.stringify(method)}`,
      'header = "Content-Type: application/json"',
      ...(token
        ? [`header = ${JSON.stringify(`Authorization: Bearer ${token}`)}`]
        : []),
      ...Object.entries(headers).map(
        ([k, v]) => `header = ${JSON.stringify(`${k}: ${v}`)}`,
      ),
      ...(body == null
        ? []
        : [
            `data = ${JSON.stringify(typeof body === "string" ? body : JSON.stringify(body))}`,
          ]),
    ].join("\n");
    // Tokens/passwords stay in stdin, not process arguments or logs.
    const out = docker(
      [
        "exec",
        "-i",
        db,
        "curl",
        "--silent",
        "--show-error",
        "--max-time",
        "15",
        "--config",
        "-",
        "--write-out",
        "\n%{http_code}",
      ],
      config,
    );
    const at = out.lastIndexOf("\n");
    return { status: Number(out.slice(at + 1)), text: out.slice(0, at) };
  }
  async function cleanup() {
    for (const name of [...created].reverse()) {
      assertLocalDocker();
      if (name === db) assertLocalDatabase(db, "postgres", true);
      else assertSidecar(name, true);
      docker(["rm", "-f", name]);
    }
    assert.deepEqual(
      fingerprint(),
      before,
      "STOP: original local records or activation gates changed",
    );
    console.log(
      "PASS: original local schedule/payment/payout/history/settings hashes and disabled gates unchanged",
    );
  }
  try {
    assertLocalDocker();
    docker([
      "run",
      "-d",
      "--pull=never",
      "--name",
      db,
      "--label",
      "inlane.phase0=isolated",
      "--network",
      "none",
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      "public.ecr.aws/supabase/postgres:15.8.1.020",
      "postgres",
      "-c",
      "shared_preload_libraries=pg_cron",
      "-c",
      "cron.database_name=postgres",
    ]);
    created.push(db);
    let ready = false;
    for (let n = 0; n < 120; n++) {
      if (docker(["logs", db]).includes("PostgreSQL init process complete")) {
        try {
          sql(db, "SELECT 1;");
          ready = true;
          break;
        } catch {
          /* still starting */
        }
      }
      await wait(500);
    }
    assert(ready, "isolated PostgreSQL did not start");
    assert(roles.every((r) => /^[a-z_]+$/.test(r)));
    sql(
      db,
      `DO $$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY[${roles.map(literal)}] LOOP
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('CREATE ROLE %I',r); END IF; END LOOP; END $$;
      DROP SCHEMA IF EXISTS auth CASCADE; DROP SCHEMA IF EXISTS public CASCADE;
      CREATE SCHEMA public; CREATE SCHEMA auth; CREATE SCHEMA IF NOT EXISTS supabase_migrations; CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;
      CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
      CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions; CREATE EXTENSION IF NOT EXISTS pg_cron;`,
    );
    sql(
      db,
      schema.replace(
        /CREATE SCHEMA (public|auth|supabase_migrations);/g,
        "CREATE SCHEMA IF NOT EXISTS $1;",
      ),
    );
    assert(authVersions.every((v) => /^\d+$/.test(v)));
    sql(
      db,
      `INSERT INTO auth.schema_migrations(version) VALUES ${authVersions.map((v) => `(${literal(v)})`)};
      INSERT INTO cancel_reasons(code,display_name,category,active) VALUES ${reasons.map((r) => `(${literal(r.code)},${literal(r.display_name)},${literal(r.category)},${r.active})`)};
      ALTER ROLE authenticator LOGIN; GRANT anon,authenticated,service_role TO authenticator;
      INSERT INTO app_settings(key,value) VALUES('phase0_closeout','{"enabled":false,"started_without_end_policy":"review_only"}');`,
    );
    sql(db, readFileSync("tests/phase0/fixtures.sql", "utf8"));
    sql(
      db,
      `UPDATE auth.users SET instance_id='00000000-0000-0000-0000-000000000000',aud='authenticated',phone='910000000001',
      encrypted_password=extensions.crypt('phase0-only-password',extensions.gen_salt('bf')),phone_confirmed_at=now(),created_at=now(),updated_at=now(),
      raw_app_meta_data='{"provider":"phone","providers":["phone"]}',raw_user_meta_data='{"user_role":"admin"}',
      email='',confirmation_token='',recovery_token='',email_change_token_new='',email_change='',email_change_token_current='',phone_change='',phone_change_token='',reauthentication_token='';
      UPDATE app_settings SET value=${literal(JSON.stringify({ ...config, booking_days_ahead: 10, view_days_ahead: 10 }))}::jsonb WHERE key='booking_flow';
      UPDATE "Learner" SET email='learner@example.invalid' WHERE id='00000000-0000-4000-8000-000000000020';
      UPDATE "Schedule" SET calendar_uid='synthetic-kept-uid',calendar_sequence=4 WHERE id=100;`,
    );
    function sidecar(name, image, values) {
      assertLocalDatabase(db);
      const saved = new Map(
        Object.keys(values).map((k) => [k, process.env[k]]),
      );
      try {
        Object.assign(process.env, values);
        docker([
          "run",
          "-d",
          "--pull=never",
          "--name",
          name,
          "--label",
          "inlane.phase0=isolated",
          "--network",
          `container:${db}`,
          ...Object.keys(values).flatMap((k) => ["-e", k]),
          image,
        ]);
        created.push(name);
      } finally {
        for (const [k, v] of saved) {
          if (v == null) delete process.env[k];
          else process.env[k] = v;
        }
      }
    }
    sidecar(api, "public.ecr.aws/supabase/postgrest:v16.2", {
      PGRST_DB_URI: "postgres://authenticator@127.0.0.1:5432/postgres",
      PGRST_DB_SCHEMAS: "public",
      PGRST_DB_ANON_ROLE: "anon",
      PGRST_JWT_SECRET: secret,
      PGRST_SERVER_HOST: "127.0.0.1",
      PGRST_LOG_LEVEL: "error",
    });
    sidecar(auth, "public.ecr.aws/supabase/gotrue:v2.197.0", {
      GOTRUE_DB_DRIVER: "postgres",
      GOTRUE_DB_NAMESPACE: "auth",
      GOTRUE_DB_DATABASE_URL:
        "postgres://supabase_admin@127.0.0.1:5432/postgres?sslmode=disable&search_path=auth",
      GOTRUE_JWT_SECRET: secret,
      GOTRUE_JWT_AUD: "authenticated",
      GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated",
      GOTRUE_SITE_URL: "http://127.0.0.1",
      API_EXTERNAL_URL: "http://127.0.0.1:9999",
      GOTRUE_API_HOST: "127.0.0.1",
      GOTRUE_API_PORT: "9999",
      GOTRUE_DISABLE_SIGNUP: "true",
      GOTRUE_EXTERNAL_PHONE_ENABLED: "true",
      GOTRUE_SMS_AUTOCONFIRM: "true",
      GOTRUE_EXTERNAL_EMAIL_ENABLED: "false",
      GOTRUE_LOG_LEVEL: "error",
    });
    for (const path of ["/rest/v1/", "/auth/v1/health"]) {
      let ok = false;
      for (let n = 0; n < 40; n++) {
        try {
          if (request(path).status === 200) {
            ok = true;
            break;
          }
        } catch {
          /* starting */
        }
        await wait(500);
      }
      assert(ok, `isolated API did not become ready: ${path}`);
    }
    const token = (claims) => {
      const head = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString(
        "base64url",
      );
      const body = Buffer.from(
        JSON.stringify({
          aud: "authenticated",
          exp: Math.floor(Date.now() / 1000) + 3600,
          ...claims,
        }),
      ).toString("base64url");
      return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
    };
    console.log(
      "PASS: actual installed schema/ACL clone with isolated GoTrue + PostgREST; no published ports or customer rows",
    );
    return { db, request, cleanup, token, anon: token({ role: "anon" }) };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
