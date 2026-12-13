// Runs the real migration in an isolated in-memory PostgreSQL database.
// Requires @electric-sql/pglite in the test environment, or PGLITE_MODULE set
// to its module file URL. Never loads .env or connects to a Supabase project.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";

const { PGlite } = await import(
  process.env.PGLITE_MODULE || "@electric-sql/pglite"
);
const db = new PGlite();
const migration = readFileSync(
  new URL(
    "../../supabase/migrations/20261209160000_payment_tracker_pending_paid.sql",
    import.meta.url,
  ),
  "utf8",
);
const dpMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261212100000_payment_tracker_receipts.sql",
    import.meta.url,
  ),
  "utf8",
);

before(async () => {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '00000000-0000-4000-8000-000000000001'::uuid $$;
    CREATE FUNCTION public.current_staff_has_permission(p text) RETURNS boolean LANGUAGE sql AS $$
      SELECT COALESCE(current_setting('test.staff',true),'yes')='yes' AND
        (p <> 'view_unmasked_customer_phone_numbers' OR COALESCE(current_setting('test.phone',true),'yes')='yes') $$;
    CREATE TABLE public."Learner" (id text PRIMARY KEY, name text, phone text);
    CREATE TABLE public."Courses" (id text PRIMARY KEY, name text, duration integer, total_lessons integer);
    CREATE TABLE public.payment (
      id text PRIMARY KEY, learner_id text, amount numeric, status text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      installment_type text, payment_type text
    );
    CREATE TABLE public.enrollment (
      id text PRIMARY KEY, learner_id text, course_id text, payment_id text,
      amount numeric DEFAULT 10500, installment1_amount numeric DEFAULT 5250,
      installment2_amount numeric DEFAULT 5250, payment_status text,
      unlocked_lessons integer[] DEFAULT '{1}', status text,
      progress jsonb DEFAULT '{}', created_at timestamptz DEFAULT now()
    );
    CREATE TABLE public."Schedule" (id text PRIMARY KEY, learner_id text, status text, date date);
    CREATE TABLE public.funnel_instructor_shortages(id text PRIMARY KEY,contact_name text,contact_email text,phone_normalized text,location_label text,course_name text,course_id text,course_price numeric,course_lessons integer);
    CREATE TABLE public.funnel_dp_payments(id text PRIMARY KEY,shortage_id text,amount numeric,status text DEFAULT 'captured',mode text DEFAULT 'gateway_test',payment_id text,order_id text,paid_at timestamptz DEFAULT now(),created_at timestamptz DEFAULT now());
    CREATE TABLE public.dp_enrollment_links(dp_payment_id text UNIQUE,enrollment_id text UNIQUE,learner_id text,course_total numeric,dp_credit numeric,balance_amount numeric);
    REVOKE ALL ON public.funnel_dp_payments,public.funnel_instructor_shortages,public.dp_enrollment_links FROM PUBLIC,authenticated;
    INSERT INTO public."Learner" VALUES ('learner', 'Test learner', '9999999999');
    INSERT INTO public."Courses" VALUES ('course', 'Test course', 10, 10);
  `);
  await db.exec(migration);
  await db.exec(dpMigration);
});
beforeEach(async () => {
  await db.exec(
    'TRUNCATE public.enrollment, public.payment, public."Schedule"',
  );
  await db.exec(
    "TRUNCATE public.funnel_dp_payments,public.funnel_instructor_shortages,public.dp_enrollment_links; SET test.staff='yes'; SET test.phone='yes';",
  );
});
after(async () => db.close());

async function add(id, status, paymentStatus, settled = "completed") {
  if (settled !== null) {
    await db.query(
      `INSERT INTO public.payment (id, learner_id, amount, status)
       VALUES ($1, 'learner', $2, $3)`,
      [id, paymentStatus === "half_paid" ? 5250 : 10500, settled],
    );
  }
  await db.query(
    `INSERT INTO public.enrollment
       (id, learner_id, course_id, payment_id, status, payment_status)
     VALUES ($1, 'learner', 'course', $2, $3, $4)`,
    [id, settled === null ? null : id, status, paymentStatus],
  );
}
async function page(tab, pageNumber = 1, search = "", course = "all") {
  return (
    await db.query(
      "SELECT public.get_payment_tracker_page($1, $2, $3, $4, 'all') AS result",
      [tab, pageNumber, search, course],
    )
  ).rows[0].result;
}

test("an empty +91 signup duplicate does not duplicate a paid enrollment or revenue", async () => {
  await add("paid-course", "active", "full_paid");
  await db.exec(`
    UPDATE public.enrollment SET amount=10000,installment1_amount=10000,installment2_amount=0;
    UPDATE public.payment SET amount=10000;
    INSERT INTO public."Learner" VALUES ('empty-signup', 'Test learner', '+919999999999');
  `);
  try {
    const before = await page("full_paid", 1, "Test learner");
    assert.equal(before.counts.full_paid, 1);
    assert.equal(before.counts.half_paid, 0);
    assert.equal(before.counts.pending, 0);
    assert.equal(before.totalRevenue, 10000);
    assert.equal(before.enrollments[0].learner_id, "learner");
    assert.equal(before.enrollments[0].reported_paid, 10000);
    assert.equal(before.enrollments[0].reported_balance, 0);
    await db.exec(`DELETE FROM public."Learner" WHERE id='empty-signup'`);
    const after = await page("full_paid", 1, "Test learner");
    assert.deepEqual(after.counts, before.counts);
    assert.equal(after.totalRevenue, before.totalRevenue);
    assert.deepEqual(after.enrollments, before.enrollments);
  } finally {
    await db.exec(`DELETE FROM public."Learner" WHERE id='empty-signup'`);
  }
});

test("settled half/full payments appear before scheduling approval, with correct totals", async () => {
  await add("half", "pending", "half_paid");
  await add("full", "pending", "full_paid");
  const half = await page("half_paid");
  assert.deepEqual(half.counts, {
    half_paid: 1,
    full_paid: 1,
    pending: 0,
    topup: 0,
  });
  assert.equal(half.totalOutstanding, 5250);
  assert.equal(half.totalRevenue, 10500);
  assert.equal(half.enrollments[0].id, "half");
  assert.equal(half.enrollments[0].status, "pending");
  assert.deepEqual(half.enrollments[0].unlocked_lessons, [1]);
  assert.equal((await page("full_paid")).enrollments[0].id, "full");
});

test("pending enrollments need both a paid status and a completed payment record", async () => {
  await add("missing", "pending", "full_paid", null);
  await add("failed", "pending", "half_paid", "failed");
  await add("unverified", "pending", "full_paid", "pending");
  await add("inconsistent", "pending", "pending", "completed");
  assert.deepEqual((await page("full_paid")).counts, {
    half_paid: 0,
    full_paid: 0,
    pending: 0,
    topup: 0,
  });
});

test("active rows retain existing visibility and cancelled enrollments stay excluded", async () => {
  await add("active", "active", "full_paid");
  await add("legacy-pending", "active", "pending", null);
  await add("cancelled", "cancelled", "full_paid");
  const result = await page("full_paid");
  assert.deepEqual(
    result.enrollments.map((row) => row.id),
    ["active"],
  );
  assert.equal(result.counts.pending, 1);
});

test("approval moves the same paid enrollment without duplicating totals", async () => {
  await add("half", "pending", "half_paid");
  const before = await page("half_paid");
  await db.exec(
    "UPDATE public.enrollment SET status = 'active' WHERE id = 'half'",
  );
  const after = await page("half_paid");
  assert.deepEqual(after.counts, before.counts);
  assert.equal(after.totalOutstanding, before.totalOutstanding);
  assert.equal(after.enrollments[0].id, before.enrollments[0].id);
  assert.equal(after.enrollments[0].status, "active");
});

test("pending paid rows participate in pagination, search and course filtering", async () => {
  for (let i = 0; i < 12; i++) await add(`full-${i}`, "pending", "full_paid");
  const first = await page("full_paid");
  const second = await page("full_paid", 2);
  assert.equal(first.counts.full_paid, 12);
  assert.equal(first.totalRevenue, 126000);
  assert.equal(first.enrollments.length, 10);
  assert.equal(second.enrollments.length, 2);
  assert.equal(
    new Set([...first.enrollments, ...second.enrollments].map((r) => r.id))
      .size,
    12,
  );
  assert.equal(
    (await page("full_paid", 1, "Test learner", "Test course")).counts
      .full_paid,
    12,
  );
  assert.equal((await page("full_paid", 1, "no match")).counts.full_paid, 0);
  assert.equal(
    (await page("full_paid", 1, "", "Other course")).counts.full_paid,
    0,
  );
});

test("migration remains repeatable and preserves invoker security and execution grants", async () => {
  await db.exec(dpMigration);
  const { rows } = await db.query(`SELECT prosecdef,
    has_function_privilege('anon', oid, 'EXECUTE') AS anon_execute,
    has_function_privilege('authenticated', oid, 'EXECUTE') AS staff_execute
    FROM pg_proc WHERE proname = 'get_payment_tracker_page'`);
  assert.deepEqual(rows, [
    { prosecdef: false, anon_execute: false, staff_execute: true },
  ]);
});

async function addDp(
  id = "deposit",
  status = "captured",
  mode = "gateway_test",
) {
  await db.query(
    `INSERT INTO public.funnel_instructor_shortages VALUES($1,'DP Customer','dp@example.com','8888888888','BTM Layout','Beginner','course',10000,10)`,
    [id],
  );
  await db.query(
    `INSERT INTO public.funnel_dp_payments(id,shortage_id,amount,status,mode,payment_id,order_id) VALUES($1,$1,1000,$2,$3,$4,$5)`,
    [id, status, mode, `pay_${id}`, `order_${id}`],
  );
}
async function linkDp(id = "deposit", enrollment = "linked") {
  await db.query(
    `INSERT INTO public.dp_enrollment_links VALUES($1,$2,'learner',5000,1000,4000)`,
    [id, enrollment],
  );
}

test("A 10000 course with 1000 received appears as ordinary partial payment with 9000 due", async () => {
  await addDp();
  await add("half", "pending", "half_paid");
  const result = await page("half_paid");
  assert.equal(result.counts.half_paid, 2);
  assert.equal(result.totalOutstanding, 14250);
  assert.equal(result.urgentCount, 1);
  const row = result.enrollments.find((r) => r.id === "receipt:deposit");
  assert.equal(row.Learner.name, "DP Customer");
  assert.equal(row.learner_id, null);
  assert.equal(row.reported_paid, 1000);
  assert.equal(row.reported_balance, 9000);
  assert.equal(row.payment.id, "pay_deposit");
  assert.equal(row.amount, 10000);
  assert.equal(row.payment_status, "half_paid");
  assert.equal(row.Courses.name, "Beginner");
  assert.equal(row.reported_total_lessons, 10);
  assert.equal(row.reported_unlocked, 0);
  assert.equal(row.dp, undefined);
  assert.deepEqual(row.unlocked_lessons, []);
  const urgent = (
    await db.query(
      "SELECT public.get_payment_tracker_page('half_paid',1,'','all','urgent') AS result",
    )
  ).rows[0].result;
  assert.equal(urgent.counts.half_paid, 1);
  assert.equal(urgent.enrollments[0].id, "half");
});

test("DP and half payments share pagination; name, phone, course and gateway-reference searches work", async () => {
  for (let i = 0; i < 6; i++) {
    await add(`half-${i}`, "pending", "half_paid");
    await addDp(`deposit-${i}`);
  }
  const first = await page("half_paid"),
    second = await page("half_paid", 2);
  assert.equal(first.counts.half_paid, 12);
  assert.equal(first.enrollments.length, 10);
  assert.equal(second.enrollments.length, 2);
  assert.equal(
    new Set([...first.enrollments, ...second.enrollments].map((r) => r.id))
      .size,
    12,
  );
  for (const search of ["DP Customer", "8888888888", "Beginner"])
    assert.equal((await page("half_paid", 1, search)).counts.half_paid, 6);
  assert.equal(
    (await page("half_paid", 1, "pay_deposit-3")).counts.half_paid,
    1,
  );
  assert.equal(
    (await page("half_paid", 1, "order_deposit-4")).counts.half_paid,
    1,
  );
  assert.equal(
    (await page("half_paid", 1, "", "Beginner")).counts.half_paid,
    6,
  );
});

test("linked unpaid DP shows agreed balance once and moves to Full Paid after verified course payment", async () => {
  await addDp();
  await add("linked", "active", "pending", null);
  await db.exec(
    "UPDATE public.enrollment SET amount=4000,installment1_amount=4000,installment2_amount=0 WHERE id='linked'",
  );
  await linkDp();
  let result = await page("half_paid");
  assert.deepEqual(result.counts, {
    half_paid: 1,
    full_paid: 0,
    pending: 0,
    topup: 0,
  });
  assert.equal(result.totalOutstanding, 4000);
  assert.equal(result.enrollments[0].reported_paid, 1000);
  assert.equal(result.enrollments[0].reported_balance, 4000);
  await db.exec(
    "INSERT INTO public.payment(id,amount,status) VALUES('balance',4000,'completed'); UPDATE public.enrollment SET payment_status='full_paid',payment_id='balance',status='pending' WHERE id='linked'",
  );
  result = await page("full_paid");
  assert.deepEqual(result.counts, {
    half_paid: 0,
    full_paid: 1,
    pending: 0,
    topup: 0,
  });
  assert.equal(result.totalRevenue, 5000);
  assert.equal(result.enrollments[0].reported_paid, 5000);
  assert.equal(result.enrollments[0].status, "pending");
});

test("refunded and failed receipts are excluded from outstanding partial payments", async () => {
  await addDp("refund", "refunded");
  await addDp("fail", "failed");
  await addDp("paid", "captured");
  const result = await page("half_paid");
  assert.equal(result.counts.half_paid, 1);
  assert.equal(result.totalOutstanding, 9000);
  assert.equal(result.urgentCount, 0);
  assert.equal(result.enrollments[0].id, "receipt:paid");
  assert.equal(result.enrollments[0].reported_paid, 1000);
});

test("saved course pricing survives catalogue changes; missing snapshots are never invented", async () => {
  await addDp();
  await db.exec(
    'ALTER TABLE public."Courses" ADD COLUMN price numeric DEFAULT 20000',
  );
  let row = (await page("half_paid")).enrollments[0];
  assert.equal(row.amount, 10000);
  assert.equal(row.reported_balance, 9000);
  await db.exec(
    "UPDATE public.funnel_instructor_shortages SET course_price=NULL",
  );
  row = (await page("half_paid")).enrollments[0];
  assert.equal(row.reported_balance, null);
  assert.equal(row.amount, null);
  await db.exec('ALTER TABLE public."Courses" DROP COLUMN price');
});

test("report works without the withdrawn operational handoff table", async () => {
  await addDp();
  await db.exec('ALTER TABLE public.dp_enrollment_links RENAME TO saved_legacy_links');
  try {
    await db.exec(dpMigration);
    const row = (await page("half_paid")).enrollments[0];
    assert.equal(row.reported_paid, 1000);
    assert.equal(row.reported_balance, 9000);
    assert.equal(row.row_kind, undefined);
    assert.equal(row.dp, undefined);
  } finally {
    await db.exec('ALTER TABLE public.saved_legacy_links RENAME TO dp_enrollment_links');
  }
});

test("DP reporting denies nonstaff and anonymous execution, masks phone server-side and preserves enrollment RLS", async () => {
  await addDp();
  await db.exec("SET test.phone='no'");
  let row = (await page("half_paid", 1, "8888888888")).enrollments[0];
  assert.equal(row.Learner.phone, null);
  assert.equal(row.Learner.masked_phone, "******8888");
  assert.ok(!JSON.stringify(row).includes("8888888888"));
  await db.exec("SET test.staff='no'");
  await assert.rejects(page("half_paid"), /permission required/);
  await assert.rejects(
    db.query("SELECT public.payment_tracker_dp_rows()"),
    /permission required/,
  );
  await db.exec(
    'SET test.staff=\'yes\'; GRANT SELECT ON public.enrollment,public.payment,public."Schedule",public."Learner",public."Courses" TO authenticated; ALTER TABLE public.enrollment ENABLE ROW LEVEL SECURITY;',
  );
  await add("private", "active", "full_paid");
  try {
    await db.exec("SET ROLE authenticated");
    const result = await page("half_paid");
    assert.equal(result.counts.full_paid, 0);
    assert.equal(result.counts.half_paid, 1);
    await assert.rejects(
      db.query("SELECT * FROM public.funnel_dp_payments"),
      /permission denied/,
    );
    await db.exec("RESET ROLE; SET ROLE anon");
    await assert.rejects(page("half_paid"), /permission denied/);
    await assert.rejects(
      db.query("SELECT public.payment_tracker_dp_rows()"),
      /permission denied/,
    );
  } finally {
    await db.exec(
      "RESET ROLE; ALTER TABLE public.enrollment DISABLE ROW LEVEL SECURITY;",
    );
  }
});
