// Disposable PostgreSQL fixtures only. Never loads .env or a linked project.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const name = `inlane-active-learners-test-${process.pid}`;
const image =
  process.env.TRAINER_TEST_POSTGRES_IMAGE ??
  "public.ecr.aws/supabase/postgres:15.8.1.085";
const docker = (...args) => {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return r.stdout.trim();
};
const sql = (text, failure = false) => {
  const r = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      name,
      "psql",
      "-U",
      "postgres",
      "-d",
      "learners_test",
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
      "-q",
    ],
    { input: text, encoding: "utf8" },
  );
  if (!failure && r.status !== 0) throw new Error(r.stderr);
  return r;
};
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const admin = `SELECT set_config('request.jwt.claims', '{"role":"authenticated","phone":"919999999999"}', false);`;
const rows = (
  offset = 0,
  size = 20,
  search = "NULL",
  instructor = "NULL",
  tab = "active",
) => {
  const r = sql(
    `${admin} SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM get_active_learners_paginated(${offset},${size},${search},${instructor},'${tab}') AS r;`,
  );
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
};
let passed = 0;
const check = (label, fn) => {
  fn();
  passed++;
  console.log(`PASS ${label}`);
};
try {
  docker(
    "run",
    "--rm",
    "-d",
    "--name",
    name,
    "-e",
    "POSTGRES_PASSWORD=local-test-only",
    image,
  );
  let ready = false;
  for (let n = 0; n < 60; n++) {
    const probe = spawnSync("docker", [
      "exec",
      name,
      "pg_isready",
      "-U",
      "postgres",
    ]);
    if (
      probe.status === 0 &&
      docker("logs", name).includes("PostgreSQL init process complete")
    ) {
      ready = true;
      break;
    }
    await delay(500);
  }
  assert.ok(ready, "local PostgreSQL did not start");
  docker("exec", name, "createdb", "-U", "postgres", "learners_test");
  sql(`
    DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF; END $$;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
      'SELECT coalesce(nullif(current_setting(''request.jwt.claims'', true), ''''), ''{}'')::jsonb';
    CREATE TABLE "Admin" (phone text);
    INSERT INTO "Admin" VALUES ('919999999999');
    CREATE TABLE "Learner" (id uuid, name text, email text, phone text, created_at timestamptz,
      area text, pick_up_location text, address_lat numeric, address_lng numeric,
      preferred_start_date date, preferred_completion_days int, prefers_two_hour_classes boolean,
      two_hour_days text, "DL_test_date" date);
    CREATE TABLE "Courses" (id uuid, total_lessons bigint, duration bigint);
    CREATE TABLE enrollment (learner_id uuid, course_id uuid, status text, progress jsonb);
    CREATE TABLE "Schedule" (learner_id uuid, instructor_id uuid, status text);
    INSERT INTO "Learner" (id,name,email,phone,created_at,address_lat,address_lng,"DL_test_date") VALUES
      ('${id(1)}','Needs Class','needs@test.invalid','9000000001','2030-01-01',12.123,77.456,'2030-02-01'),
      ('${id(2)}','Has Classes','classes@test.invalid','9000000002','2030-01-01',12,77,NULL),
      ('${id(3)}','Finished','finished@test.invalid','9000000003','2030-01-01',12,77,NULL),
      ('${id(4)}','Paused','paused@test.invalid','9000000004','2030-01-01',12,77,NULL),
      ('${id(5)}','No Enrollment','none@test.invalid','9000000005','2030-01-01',12,77,NULL),
      ('${id(6)}','Default Hours','default@test.invalid','9000000006','2030-01-01',12,77,NULL);
    INSERT INTO "Courses" VALUES ('${id(10)}',4,8),('${id(11)}',NULL,6),('${id(12)}',1,1),('${id(13)}',NULL,NULL);
    INSERT INTO enrollment VALUES
      ('${id(1)}','${id(10)}','active','{}'),
      ('${id(2)}','${id(10)}','active','{}'),
      ('${id(2)}','${id(11)}','active','{"type":"demo"}'),
      ('${id(3)}','${id(12)}','active','{}'),
      ('${id(4)}','${id(10)}','paused','{}'),
      ('${id(6)}','${id(13)}','active','{}');
    INSERT INTO "Schedule" VALUES ('${id(2)}','${id(100)}','completed'),
      ('${id(2)}','${id(101)}','pending_payment'),('${id(3)}','${id(100)}','completed');
  `);
  sql(
    await readFile(
      new URL(
        "../supabase/migrations/20260910_create_get_active_learners_paginated_rpc.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  check("reproduces original ambiguous-phone error", () => {
    const r = sql(
      `${admin} SELECT * FROM get_active_learners_paginated();`,
      true,
    );
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /phone.*ambiguous/);
  });
  sql(
    await readFile(
      new URL(
        "../supabase/migrations/20261006_010000_fix_active_learners_paginated_rpc.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  check("anonymous caller remains denied", () => {
    const r = sql("SELECT * FROM get_active_learners_paginated();", true);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Access denied: admin role required/);
  });
  check("active enrollments with no schedule remain visible", () => {
    const result = rows();
    assert.equal(result.length, 3);
    assert.ok(result.some((r) => r.id === id(1)));
    assert.equal(result[0].total_count, 3);
  });
  check("completion filter is unchanged", () => {
    const result = rows(0, 20, "NULL", "NULL", "completed");
    assert.equal(result.length, 1);
    assert.equal(result[0].id, id(3));
  });
  check("all excludes paused/missing enrollment", () => {
    assert.equal(rows(0, 20, "NULL", "NULL", "all").length, 4);
  });
  check("multiple enrollments do not multiply completed schedules", () => {
    const r = rows().find((r) => r.id === id(2));
    assert.equal(r.total_lessons, 6);
    assert.equal(r.completed_count, 1);
    assert.equal(r.is_demo, true);
    assert.equal(r.has_topup_pending, true);
  });
  check("numeric coordinates and quoted DL field match transport", () => {
    const r = rows().find((r) => r.id === id(1));
    assert.equal(r.address_lat, 12.123);
    assert.equal(r.address_lng, 77.456);
    assert.equal(r.dl_test_date, "2030-02-01");
  });
  check("default course hours preserved", () => {
    assert.equal(rows().find((r) => r.id === id(6)).total_lessons, 10);
  });
  check("stable pagination/count on tied timestamps", () => {
    assert.equal(rows(0, 1)[0].id, id(6));
    assert.equal(rows(1, 1)[0].id, id(2));
    assert.equal(rows(2, 1)[0].id, id(1));
    assert.equal(rows(1, 1)[0].total_count, 3);
  });
  check("instructor filter is qualified and correct", () => {
    assert.deepEqual(
      rows(0, 20, "NULL", `'${id(100)}'`).map((r) => r.id),
      [id(2)],
    );
  });
  check("search by name/email/phone and empty results", () => {
    assert.equal(rows(0, 20, "'NEEDS'")[0].id, id(1));
    assert.equal(rows(0, 20, "'classes@test'")[0].id, id(2));
    assert.equal(rows(0, 20, "'9000000001'")[0].id, id(1));
    assert.deepEqual(rows(0, 20, "'not-present'"), []);
  });
  check("invalid pagination rejected", () => {
    for (const args of ["-1,20", "0,0", "0,101", "NULL,20", "0,NULL"])
      assert.notEqual(
        sql(
          `${admin} SELECT * FROM get_active_learners_paginated(${args});`,
          true,
        ).status,
        0,
      );
  });
  check("existing authenticated execute grant retained", () => {
    assert.equal(
      sql(
        "SELECT has_function_privilege('authenticated', 'public.get_active_learners_paginated(integer,integer,text,uuid,text)', 'EXECUTE');",
      ).stdout.trim(),
      "t",
    );
  });
  console.log(`${passed} active-learner database checks passed`);
} finally {
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
}
