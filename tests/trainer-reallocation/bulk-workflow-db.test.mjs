/* eslint-env es2020 */
// Actual bulk browser -> actual existing Edge handler -> real installed-schema
// GoTrue/PostgREST clone, network=none, synthetic profiles. Provider disabled.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

import { chromium, expect as browserExpect } from "@playwright/test";
const expect = browserExpect.configure({ timeout: 30000 });

import { sql } from "../../scripts/phase0-local.mjs";
import { reassignmentDbClient } from "../notifications/reassignment-db-client.mjs";
import { installedSandbox } from "../phase0/installed-sandbox.mjs";
import { bulkBrowserBundle, bulkFixtureCss } from "./bulk-browser.mjs";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const source = "00000000-0000-4000-8000-000000000040",
  x = "00000000-0000-4000-8000-000000000041",
  y = "00000000-0000-4000-8000-000000000042",
  actor = "00000000-0000-4000-8000-000000000001";
const learnerA = "00000000-0000-4000-8000-000000000020",
  learnerB = "00000000-0000-4000-8000-000000000021",
  learnerC = "00000000-0000-4000-8000-000000000022",
  unpaid = "00000000-0000-4000-8000-000000000023";
const course = "00000000-0000-4000-8000-000000000010",
  lesson1 = "00000000-0000-4000-8000-000000000011",
  lesson2 = "00000000-0000-4000-8000-000000000012";
let sandbox,
  browser,
  bundle,
  handler,
  target,
  failBeforeRow = null,
  loseResponseFor = null;
const calls = [],
  requests = [];
const db = (text) => sql(sandbox.db, text);
const read = (text) =>
  JSON.parse(
    sql(sandbox.db, text, { readOnly: true })
      .split(/\r?\n/)
      .find((s) => s.startsWith("{") || s.startsWith("[")),
  );
async function api(body) {
  requests.push(structuredClone(body));
  if (body.action === "reschedule" && body.scheduleId === failBeforeRow) {
    failBeforeRow = null;
    db(`UPDATE "Instructor" SET status='on_break' WHERE id_instructor='${y}';`);
  }
  const response = await handler(
    new Request("http://local.invalid/trainer-reallocation", {
      method: "POST",
      headers: {
        Authorization: "Bearer synthetic-auth",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  const value = { status: response.status, body: await response.json() };
  if (
    body.action === "reschedule" &&
    body.scheduleId === loseResponseFor &&
    value.status === 200
  ) {
    loseResponseFor = null;
    return {
      status: 503,
      body: {
        error:
          "Synthetic response lost after the real commit. Refresh to verify.",
      },
    };
  }
  return value;
}
async function seed() {
  db(`TRUNCATE "Schedule",trainer_reallocation,trainer_reallocation_event,notification_log,schedule_change_event CASCADE;
 UPDATE "Admin" SET is_super_admin=false,is_admin=true WHERE id='${actor}'; DELETE FROM admin_permissions WHERE admin_id='${actor}';
 INSERT INTO admin_permissions(admin_id,permission) VALUES('${actor}','schedule_management');
 UPDATE "Instructor" SET status=CASE WHEN id_instructor='${source}' THEN 'inactive' ELSE 'active' END,enabled=true WHERE id_instructor IN ('${source}','${x}','${y}');
 UPDATE "Instructor" SET latitude=12.9701,longitude=77.59 WHERE id_instructor='${x}';
 UPDATE "Learner" SET name='Learner A',enabled=true WHERE id='${learnerA}';
 DELETE FROM schedule_preferences;
 INSERT INTO schedule_preferences(learner_id,day_of_week,time_slot) SELECT id,extract(dow FROM ((now() AT TIME ZONE 'Asia/Kolkata')::date+4))::integer,slot::public.time_slot FROM "Learner" CROSS JOIN (VALUES('9-12'),('12-15')) windows(slot);
 INSERT INTO app_settings(key,value) VALUES('trainer_coverage','{"stuck_risk_window_hours":36,"stuck_no_class_threshold_days":5,"reschedule_search_window_days":7,"repeated_reschedule_trigger":3,"trainer_caused_miss_trigger":1}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
 BEGIN; SET LOCAL session_replication_role=replica;
 INSERT INTO "Schedule"(id,learner_id,instructor_id,course_id,lesson_id,enrollment_id,date,start_time,end_time,status,"isTentative") VALUES
 (100,'${learnerA}','${source}','${course}','${lesson1}','00000000-0000-4000-8000-000000000030',(now() AT TIME ZONE 'Asia/Kolkata')::date+2,'09:00','10:00','booked',false),
 (101,'${learnerA}','${source}','${course}','${lesson2}','00000000-0000-4000-8000-000000000030',(now() AT TIME ZONE 'Asia/Kolkata')::date+2,'10:00','11:00','booked',false),
 (102,'${learnerB}','${source}','${course}','${lesson1}','00000000-0000-4000-8000-000000000031',(now() AT TIME ZONE 'Asia/Kolkata')::date+2,'11:00','12:00','booked',false),
 (103,'${learnerC}','${source}','${course}','${lesson1}','00000000-0000-4000-8000-000000000032',(now() AT TIME ZONE 'Asia/Kolkata')::date+2,'12:00','13:00','booked',false),
 (104,'${learnerC}','${source}','${course}','${lesson2}','00000000-0000-4000-8000-000000000032',(now() AT TIME ZONE 'Asia/Kolkata')::date+2,'13:00','14:00','paused',false),
 (105,'${unpaid}','${source}','${course}','${lesson1}','00000000-0000-4000-8000-000000000033',(now() AT TIME ZONE 'Asia/Kolkata')::date+2,'14:00','15:00','booked',false); COMMIT;`);
  target = read(
    "SELECT jsonb_build_object('date',(now() AT TIME ZONE 'Asia/Kolkata')::date+4);",
  ).date;
  calls.length = 0;
  requests.length = 0;
  failBeforeRow = null;
  loseResponseFor = null;
}
before(async () => {
  sandbox = await installedSandbox();
  db(`INSERT INTO "Instructor"(id_instructor,name,phone,enabled,status,car_make,car_mode,latitude,longitude) VALUES('${y}','Eligible Y','919999991042',true,'active','manual','synthetic',12.975,77.59);
 INSERT INTO instructor_service_zones(instructor_id,kind,coordinates,is_rough) SELECT '${y}',kind,coordinates,false FROM instructor_service_zones WHERE instructor_id='${x}';
 INSERT INTO "Learner"(id,name,phone,enabled,address_lat,address_lng) VALUES('${learnerB}','Learner B','919999991021',true,12.97,77.59),('${learnerC}','Learner C','919999991022',true,12.97,77.59),('${unpaid}','Unpaid learner','919999991023',true,12.97,77.59);
 INSERT INTO enrollment(id,learner_id,course_id,status,payment_status,vehicle_type,unlocked_lessons) VALUES
 ('00000000-0000-4000-8000-000000000031','${learnerB}','${course}','active','half_paid','four_wheeler',ARRAY[1,2]),
 ('00000000-0000-4000-8000-000000000032','${learnerC}','${course}','active','half_paid','four_wheeler',ARRAY[1,2]),
 ('00000000-0000-4000-8000-000000000033','${unpaid}','${course}','active','unpaid','four_wheeler',ARRAY[]::integer[]);`);
  const user = sandbox.token({
      sub: actor,
      phone: "910000000001",
      role: "authenticated",
    }),
    service = sandbox.token({ role: "service_role" });
  const callerClient = reassignmentDbClient(sandbox, user, {
      actorId: actor,
      calls,
    }),
    serviceClient = reassignmentDbClient(sandbox, service, {
      actorId: actor,
      calls,
    });
  globalThis.Deno = {
    env: {
      get: (key) =>
        ({
          SUPABASE_URL: "http://synthetic-local.invalid",
          SUPABASE_ANON_KEY: "synthetic-anon",
          SUPABASE_SERVICE_ROLE_KEY: "synthetic-service",
          TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS: "true",
        })[key],
    },
    serve: (fn) => {
      handler = fn;
    },
  };
  globalThis.__bulkDbClient = (_url, key) =>
    key === "synthetic-service" ? serviceClient : callerClient;
  globalThis.__bulkProviderBlocked = () => {
    throw new Error("Real provider/network forbidden in bulk tests");
  };
  const backend = await build({
    entryPoints: ["supabase/functions/trainer-reallocation/index.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    define: { fetch: "globalThis.__bulkProviderBlocked" },
    plugins: [
      {
        name: "isolated-sdk",
        setup(b) {
          b.onResolve({ filter: /^https:\/\/esm.sh/ }, () => ({
            path: "sdk",
            namespace: "mock",
          }));
          b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
            contents:
              "export const createClient=(...args)=>globalThis.__bulkDbClient(...args);",
            loader: "js",
          }));
        },
      },
    ],
  });
  await import(
    `data:text/javascript;base64,${Buffer.from(backend.outputFiles[0].text).toString("base64")}`
  );
  bundle = await bulkBrowserBundle();
  browser = await chromium.launch(
    existsSync("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
      ? { channel: "msedge" }
      : {},
  );
});
after(async () => {
  await browser?.close();
  if (sandbox) await sandbox.cleanup();
});
async function screen() {
  const context = await browser.newContext({
    viewport: { width: 1400, height: 1100 },
  });
  await context.route("**/*", (r) => r.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeFunction("__bulkAPI", api);
  await page.setContent(bulkFixtureCss() + '<div id="root"></div>');
  await page.evaluate(
    (s) => {
      window.__bulkState = s;
    },
    {
      sourceId: source,
      sourceName: "Phase0 source",
      user: { id: actor },
      permissions: ["schedule_management"],
      superAdmin: false,
    },
  );
  await page.addScriptTag({ content: bundle });
  return {
    page,
    close: async () => {
      await context.close();
      assert.deepEqual(errors, []);
    },
  };
}
const row = (p, id) =>
  p.locator(`[data-testid="bulk-row"][data-schedule-id="${id}"]`);
async function chooseTime(p, id, time) {
  await row(p, id)
    .getByRole("button", { name: "Choose another eligible slot", exact: true })
    .click();
  await row(p, id)
    .locator(
      `[data-testid="replacement-slot-time"][data-start="${time}"] button`,
    )
    .first()
    .click();
}
async function reason(p) {
  await p
    .getByLabel("Shared reassignment reason")
    .fill("Real isolated bulk review: trainer unavailable");
  await p
    .getByRole("button", {
      name: "Apply reason to unfinished rows",
      exact: true,
    })
    .click();
}
async function accept(p, id) {
  await row(p, id)
    .getByRole("button", {
      name: /Accept suggestion|Confirm chosen replacement/,
    })
    .click();
}
async function review(p) {
  await p.getByRole("button", { name: /Review selected assignments/ }).click();
}

test("REAL single-pass bulk: 3 learners / 4 classes, ranked suggestions, eligible override, independent commits, fresh unavailability failure, audited results and safe retry", async () => {
  await seed();
  const p = await screen();
  try {
    await expect(p.page.getByTestId("bulk-row")).toHaveCount(4);
    await expect(p.page.getByTestId("bulk-suggestion")).toHaveCount(4);
    await expect(p.page.getByTestId("bulk-summary")).toContainText(
      "3 learners · 4 class rows",
    );
    await expect(row(p.page, 104)).toHaveCount(0);
    await expect(row(p.page, 105)).toHaveCount(0);
    assert.deepEqual(
      [
        ...new Set(
          requests
            .filter((r) => r.action === "search")
            .map((r) => r.scheduleId),
        ),
      ].sort(),
      [100, 101, 102, 103],
    );
    await reason(p.page);
    await chooseTime(p.page, 101, "10:00");
    await row(p.page, 102)
      .getByLabel("Replacement trainer for class 102")
      .selectOption(y);
    await chooseTime(p.page, 103, "12:00");
    await p.page
      .getByRole("button", {
        name: "Confirm all valid row choices",
        exact: true,
      })
      .click();
    await review(p.page);
    await expect(p.page.getByTestId("bulk-reviewed-row")).toHaveCount(4);
    await expect(p.page.getByTestId("bulk-review")).toContainText("Eligible Y");
    failBeforeRow = 102;
    await p.page
      .getByRole("button", {
        name: "Commit 4 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(p.page.getByTestId("bulk-summary")).toContainText(
      "3 completed · 1 need attention",
    );
    await expect(row(p.page, 102)).toContainText(
      /no longer available|unavailable/i,
    );
    const saved = read(
      `SELECT jsonb_agg(jsonb_build_object('id',id,'instructor',instructor_id,'date',date) ORDER BY id) FROM "Schedule" WHERE id BETWEEN 100 AND 103;`,
    );
    assert.equal(saved.filter((r) => r.instructor === x).length, 3);
    assert.equal(saved.find((r) => r.id === 102).instructor, source);
    assert(saved.filter((r) => r.id !== 102).every((r) => r.date === target));
    const audit = read(
      "SELECT jsonb_build_object('count',count(*),'actors',bool_and(actor_id='00000000-0000-4000-8000-000000000001'),'reasons',bool_and(reason_note LIKE '%Real isolated bulk review%')) FROM schedule_change_event WHERE schedule_id BETWEEN 100 AND 103;",
    );
    assert.equal(audit.count, 3);
    assert.equal(audit.actors, true);
    assert.equal(audit.reasons, true);
    assert.equal(
      calls.filter(
        (c) => c.kind === "rpc" && /^assign_trainer_slot/.test(c.name),
      ).length,
      3,
    );
    await expect(
      row(p.page, 100).getByTestId("bulk-learner-progress"),
    ).toContainText("Reallocated");
    db(`UPDATE "Instructor" SET status='active' WHERE id_instructor='${y}';`);
    await row(p.page, 102)
      .getByRole("button", { name: "Refresh / review this row", exact: true })
      .click();
    await expect(
      row(p.page, 102).getByRole("button", {
        name: "Confirm chosen replacement",
        exact: true,
      }),
    ).toBeEnabled();
    await accept(p.page, 102);
    await p.page
      .getByRole("button", {
        name: "Commit 1 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(p.page.getByTestId("bulk-summary")).toContainText(
      "4 completed · 0 need attention",
    );
    for (const id of [100, 101, 103])
      assert.equal(
        requests.filter((r) => r.action === "reschedule" && r.scheduleId === id)
          .length,
        1,
      );
    assert.equal(
      requests.filter((r) => r.action === "reschedule" && r.scheduleId === 102)
        .length,
      2,
    );
    assert.equal(
      read(
        `SELECT jsonb_build_object('teacher',instructor_id) FROM "Schedule" WHERE id=102;`,
      ).teacher,
      y,
    );
    assert.equal(
      read(
        "SELECT jsonb_build_object('n',count(*)) FROM schedule_change_event WHERE schedule_id BETWEEN 100 AND 103;",
      ).n,
      4,
    );
    assert.equal(
      read("SELECT jsonb_build_object('n',count(*)) FROM notification_log;").n,
      0,
    );
  } catch (error) {
    console.log(
      "Synthetic browser failure state:",
      await p.page.locator("body").innerText(),
    );
    console.log(
      "Synthetic API actions:",
      requests.map((r) => ({ action: r.action, scheduleId: r.scheduleId })),
    );
    throw error;
  } finally {
    await p.close();
  }
});
test("REAL multi-class progress: one successful class leaves learner Pending, second makes Reallocated without replaying the first", async () => {
  await seed();
  const p = await screen();
  try {
    await expect(p.page.getByTestId("bulk-suggestion")).toHaveCount(4);
    await reason(p.page);
    await accept(p.page, 100);
    await review(p.page);
    await p.page
      .getByRole("button", {
        name: "Commit 1 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(
      row(p.page, 100).getByTestId("bulk-learner-progress"),
    ).toContainText("Pending");
    await p.page
      .getByRole("button", { name: "Back to all rows", exact: true })
      .click();
    await chooseTime(p.page, 101, "10:00");
    await accept(p.page, 101);
    await review(p.page);
    await p.page
      .getByRole("button", {
        name: "Commit 1 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(
      row(p.page, 100).getByTestId("bulk-learner-progress"),
    ).toContainText("Reallocated");
    assert.equal(
      requests.filter((r) => r.action === "reschedule" && r.scheduleId === 100)
        .length,
      1,
    );
  } catch (error) {
    console.log(
      "Synthetic partial-flow browser:",
      await p.page.locator("body").innerText(),
    );
    console.log(
      "Synthetic partial row DOM:",
      await row(p.page, 101).count(),
      await row(p.page, 101).evaluateAll((els) =>
        els.map((e) => ({
          html: e.outerHTML,
          hidden: e.closest('[aria-hidden="true"]')?.outerHTML.slice(0, 300),
        })),
      ),
    );
    console.log(
      "Synthetic partial-flow actions:",
      requests.map((r) => ({ action: r.action, scheduleId: r.scheduleId })),
    );
    throw error;
  } finally {
    await p.close();
  }
});
test("REAL concurrent-slot conflict is rejected by the existing server even though the earlier search offered it", async () => {
  await seed();
  const p = await screen();
  try {
    await expect(p.page.getByTestId("bulk-suggestion")).toHaveCount(4);
    await reason(p.page);
    await accept(p.page, 100);
    await accept(p.page, 102);
    await review(p.page);
    await p.page
      .getByRole("button", {
        name: "Commit 2 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(p.page.getByTestId("bulk-summary")).toContainText(
      "1 completed · 1 need attention",
    );
    assert.equal(
      read(
        `SELECT jsonb_build_object('n',count(*)) FROM "Schedule" WHERE instructor_id='${x}' AND date='${target}' AND start_time='09:00';`,
      ).n,
      1,
    );
    assert.equal(
      read(
        `SELECT jsonb_build_object('teacher',instructor_id) FROM "Schedule" WHERE id=102;`,
      ).teacher,
      source,
    );
  } finally {
    await p.close();
  }
});
test("REAL stored module authorization denial prevents assignment writes", async () => {
  await seed();
  db(
    `DELETE FROM admin_permissions WHERE admin_id='${actor}' AND permission='schedule_management';`,
  );
  const before = read(
    "SELECT jsonb_build_object('digest',md5(string_agg(to_jsonb(s)::text,'' ORDER BY id))) FROM \"Schedule\" s;",
  );
  const result = await api({
    action: "reschedule",
    scheduleId: 100,
    replacementId: x,
    reason: "Authorized-looking forged bulk row",
    slot: { date: target, start_time: "09:00", end_time: "10:00" },
    expected: {},
  });
  assert.equal(result.status, 403);
  assert(!calls.some((c) => /^assign_trainer_slot/.test(c.name)));
  assert.deepEqual(
    read(
      "SELECT jsonb_build_object('digest',md5(string_agg(to_jsonb(s)::text,'' ORDER BY id))) FROM \"Schedule\" s;",
    ),
    before,
  );
});
function assignmentBody() {
  const s = read('SELECT to_jsonb(s) FROM "Schedule" s WHERE id=100;');
  return {
    action: "reschedule",
    scheduleId: 100,
    replacementId: x,
    reason: "Real isolated bulk review: validated assignment",
    slot: {
      date: target,
      start_time: "09:00",
      end_time: "10:00",
      preferred: true,
    },
    expected: Object.fromEntries(
      [
        "id",
        "learner_id",
        "instructor_id",
        "date",
        "start_time",
        "end_time",
        "status",
      ].map((k) => [k, s[k]]),
    ),
  };
}
test("REAL mandatory reason, stale class identity and unranked slot cannot bypass the existing action/RPC", async () => {
  await seed();
  const body = assignmentBody();
  assert.equal((await api({ ...body, reason: "" })).status, 400);
  assert.equal(
    (
      await api({
        ...body,
        slot: { ...body.slot, start_time: "03:00", end_time: "04:00" },
      })
    ).status,
    409,
  );
  db(
    `BEGIN; SET LOCAL session_replication_role=replica; UPDATE "Schedule" SET start_time='08:00',end_time='09:00' WHERE id=100; COMMIT;`,
  );
  assert.equal((await api(body)).status, 409);
  assert(!calls.some((c) => /^assign_trainer_slot/.test(c.name)));
  assert.equal(
    read("SELECT jsonb_build_object('n',count(*)) FROM schedule_change_event;")
      .n,
    0,
  );
});
test("REAL stored super admin bypass permits the unchanged individual action used by bulk without assigning grants", async () => {
  await seed();
  db(
    `DELETE FROM admin_permissions WHERE admin_id='${actor}'; UPDATE "Admin" SET is_super_admin=true WHERE id='${actor}';`,
  );
  const result = await api(assignmentBody());
  assert.equal(result.status, 200);
  assert.equal(
    read(
      `SELECT jsonb_build_object('teacher',instructor_id) FROM "Schedule" WHERE id=100;`,
    ).teacher,
    x,
  );
});
test("REAL lost response after commit is reconciled from canonical audited evidence and never retries the successful class", async () => {
  await seed();
  const p = await screen();
  try {
    await expect(p.page.getByTestId("bulk-suggestion")).toHaveCount(4);
    await reason(p.page);
    await accept(p.page, 100);
    await review(p.page);
    loseResponseFor = 100;
    await p.page
      .getByRole("button", {
        name: "Commit 1 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(row(p.page, 100)).toContainText("Assignment completed");
    await expect(row(p.page, 100)).toContainText(
      "verified from existing audited coverage progress",
    );
    assert.equal(
      requests.filter((r) => r.action === "reschedule" && r.scheduleId === 100)
        .length,
      1,
    );
    assert.equal(
      calls.filter((c) => /^assign_trainer_slot/.test(c.name)).length,
      1,
    );
    assert.equal(
      read(
        "SELECT jsonb_build_object('n',count(*)) FROM schedule_change_event WHERE schedule_id=100;",
      ).n,
      1,
    );
  } finally {
    await p.close();
  }
});
test("REAL no ordinary replacement uses the existing no-replacement case and never invents or submits a trainer", async () => {
  await seed();
  // Broad discovery lists the whole active roster regardless of distance (only
  // badges depend on it), so moving the learner far away no longer produces a
  // real no-replacement case: x and y would still be listed, with real slots,
  // as last-resort "everyone else" candidates. Make both of them genuinely
  // unavailable at the affected class time instead — the only thing class-time
  // eligibility is allowed to exclude on.
  db(
    `UPDATE "Instructor" SET status='on_break' WHERE id_instructor IN ('${x}','${y}');`,
  );
  const p = await screen();
  try {
    await expect(p.page.getByTestId("bulk-row")).toHaveCount(4);
    await expect(row(p.page, 102)).toContainText("No Replacement Found");
    await expect(row(p.page, 102)).toContainText("existing case");
    assert.equal(
      read(
        `SELECT jsonb_build_object('n',count(*)) FROM trainer_reallocation WHERE schedule_id=102 AND status='no_replacement';`,
      ).n,
      1,
    );
    assert(!requests.some((r) => r.action === "reschedule"));
    assert(!calls.some((c) => /^assign_trainer_slot/.test(c.name)));
  } finally {
    await p.close();
    db(
      `UPDATE "Instructor" SET status='active' WHERE id_instructor IN ('${x}','${y}');`,
    );
  }
});
