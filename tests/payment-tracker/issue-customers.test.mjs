import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
const { PGlite } = await import(
  process.env.PGLITE_MODULE || "@electric-sql/pglite"
);
const db = new PGlite();
const read = (name) =>
  readFileSync(
    new URL(`../../supabase/migrations/${name}`, import.meta.url),
    "utf8",
  );
const migration = read("20261212160000_learner_issue_customers.sql");
before(async () => {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT CASE WHEN current_setting('test.anonymous',true)='yes' THEN NULL ELSE '00000000-0000-4000-8000-000000000001'::uuid END $$;
    CREATE FUNCTION public.current_staff_has_permission(p text) RETURNS boolean LANGUAGE sql AS $$ SELECT CASE WHEN p='learner_issue_fixer' THEN current_setting('test.staff',true)='yes' WHEN p='view_unmasked_customer_phone_numbers' THEN current_setting('test.phone',true)='yes' ELSE false END $$;
    CREATE TABLE public."Learner"(id text PRIMARY KEY,name text,phone text,email text,area text,created_at timestamptz DEFAULT now(),signature_storage_path text,"LL_result" boolean,"LL_received" boolean,"DL_result" boolean,"DL_received" boolean);
    CREATE TABLE public."Courses"(id text PRIMARY KEY,name text);
    CREATE TABLE public.enrollment(id text PRIMARY KEY,learner_id text,course_id text,payment_id text,status text,payment_status text,amount numeric,installment1_amount numeric,installment2_amount numeric,progress jsonb DEFAULT '{}',unlocked_lessons integer[],created_at timestamptz DEFAULT now());
    CREATE TABLE public.payment(id text PRIMARY KEY,learner_id text,status text,amount numeric,created_at timestamptz DEFAULT now());
    CREATE TABLE public.funnel_instructor_shortages(id text PRIMARY KEY,contact_name text,contact_email text,phone_normalized text,location_label text,course_name text,course_price numeric);
    CREATE TABLE public.funnel_dp_payments(id text PRIMARY KEY,shortage_id text,amount numeric,status text,mode text,payment_id text,order_id text,paid_at timestamptz,created_at timestamptz DEFAULT now());
    REVOKE ALL ON public.funnel_dp_payments,public.funnel_instructor_shortages FROM PUBLIC,authenticated;
    GRANT SELECT ON public."Learner",public.enrollment,public.payment,public."Courses" TO authenticated;
  `);
  // Reproduce development: the older issue-filter RPC is NOT installed.
  await db.exec(migration);
  await db.exec(read("20261212170000_fix_issue_customer_filter_dependency.sql"));
  await db.exec(read("20261212180000_fix_optional_learner_issue_fields.sql"));
});
beforeEach(async () => {
  await db.exec(`RESET ROLE; SET test.staff='yes'; SET test.phone='no'; SET test.anonymous='no';
    ALTER TABLE public."Learner" DISABLE ROW LEVEL SECURITY;
    TRUNCATE public."Learner",public.enrollment,public.payment,public."Courses",public.funnel_dp_payments,public.funnel_instructor_shortages;
    DROP TABLE IF EXISTS public.dp_enrollment_links;`);
});
after(async () => db.close());
async function learner(id = "learner", phone = "+919876543210") {
  await db.query(
    `INSERT INTO public."Learner"(id,name,phone,area,signature_storage_path) VALUES($1,$1,$2,'BTM','signed')`,
    [id, phone],
  );
}
async function receipt(id = "deposit", phone = "9876543210", total = 10000) {
  await db.query(
    "INSERT INTO public.funnel_instructor_shortages VALUES($1,'New Customer','test@example.com',$2,'BTM Layout','Beginner',$3)",
    [id, phone, total],
  );
  await db.query(
    "INSERT INTO public.funnel_dp_payments VALUES($1,$1,1000,'captured','gateway_test',$2,$3,now(),now())",
    [id, `pay_${id}`, `order_${id}`],
  );
}
async function page({ search = "", page = 1, filter = "all", id = null } = {}) {
  return (
    await db.query(
      "SELECT public.get_learner_issue_customers($1,$2,$3,$4) AS result",
      [search, page, filter, id],
    )
  ).rows[0].result;
}
test("one paginated list contains normal learners and receipt-only customers with correct amounts", async () => {
  await learner("normal", "9999999999");
  await receipt();
  const result = await page();
  assert.equal(result.totalCount, 2);
  const customer = result.learners.find((c) => c.receipt_only);
  assert.equal(customer.name, "New Customer");
  assert.equal(customer.area, "BTM Layout");
  assert.deepEqual(customer.enrollment, []);
  assert.deepEqual(customer.payment, []);
  assert.equal(customer.receipts[0].amount_paid, 1000);
  assert.equal(customer.receipts[0].course_total, 10000);
  assert.equal(customer.receipts[0].balance, 9000);
  assert.deepEqual((await page({ id: customer.id })).learners, [customer]);
  assert.equal(
    (await db.query('SELECT count(*) FROM public."Learner"')).rows[0].count,
    1,
  );
});
test("same phone attaches receipts to a single existing learner without duplicating or writing credit", async () => {
  await learner();
  await receipt();
  let result = await page();
  assert.equal(result.totalCount, 1);
  assert.equal(result.learners[0].id, "learner");
  assert.equal(result.learners[0].receipt_only, false);
  assert.equal(result.learners[0].receipts.length, 1);
  await receipt("second");
  result = await page();
  assert.equal(result.totalCount, 1);
  assert.equal(result.learners[0].receipts.length, 2);
  assert.equal(
    (await db.query("SELECT count(*) FROM public.enrollment")).rows[0].count,
    0,
  );
});
test("duplicate learner phone numbers are not arbitrarily assigned a receipt", async () => {
  await learner("first");
  await learner("second");
  await receipt();
  const result = await page();
  assert.equal(result.totalCount, 3);
  assert.equal(result.learners.filter((c) => c.receipt_only).length, 1);
  assert.ok(
    result.learners
      .filter((c) => !c.receipt_only)
      .every((c) => c.receipts.length === 0),
  );
});
test("receipt-only customers with the same phone share one entry; search supports names, location and formatted full phone", async () => {
  await receipt();
  await receipt("second");
  for (const search of [
    "",
    "New Customer",
    "BTM",
    "+91 98765 43210",
    "pay_deposit",
    "Beginner",
  ]) {
    const result = await page({ search });
    assert.equal(result.totalCount, 1, search);
    assert.equal(result.learners[0].receipts.length, 2);
  }
  assert.equal((await page({ search: "no match" })).totalCount, 0);
});
test("counts and paging include both kinds; no false issue flags for receipt-only customers", async () => {
  for (let i = 0; i < 17; i++)
    await learner(`learner-${i}`, `90000000${String(i).padStart(2, "0")}`);
  await receipt();
  const first = await page(),
    second = await page({ page: 2 });
  assert.equal(first.totalCount, 18);
  assert.equal(first.learners.length, 15);
  assert.equal(second.learners.length, 3);
  assert.equal(
    new Set([...first.learners, ...second.learners].map((c) => c.id)).size,
    18,
  );
  assert.equal((await page({ filter: "no-issues" })).totalCount, 18);
  assert.equal((await page({ filter: "has-issues" })).totalCount, 0);
  await db.exec(
    `UPDATE public."Learner" SET signature_storage_path=NULL WHERE id='learner-1'`,
  );
  assert.equal((await page({ filter: "learner" })).learners[0].id, "learner-1");
});
test("optional saved credit includes settled course payments in paid and remaining totals", async () => {
  await learner();
  await receipt();
  await db.exec(`CREATE TABLE public.dp_enrollment_links(dp_payment_id text,enrollment_id text,learner_id text,course_total numeric);
    INSERT INTO public.dp_enrollment_links VALUES('deposit','course-enrollment','learner',10000);
    INSERT INTO public.payment(id,learner_id,status,amount) VALUES('balance','learner','completed',9000);
    INSERT INTO public.enrollment(id,learner_id,payment_id,amount,payment_status,status) VALUES('course-enrollment','learner','balance',9000,'full_paid','active');`);
  const entry = (await page()).learners[0].receipts[0];
  assert.equal(entry.amount_paid, 10000);
  assert.equal(entry.balance, 0);
});
test("missing saved total is unknown, never replaced with today's course price", async () => {
  await receipt("unknown", "9876543210", null);
  const entry = (await page()).learners[0].receipts[0];
  assert.equal(entry.course_total, null);
  assert.equal(entry.balance, null);
  assert.equal(entry.amount_paid, 1000);
});
test("permissions, masked phone and existing learner RLS remain enforced", async () => {
  await learner();
  await receipt();
  await db.exec(
    `ALTER TABLE public."Learner" ENABLE ROW LEVEL SECURITY; SET ROLE authenticated`,
  );
  const result = await page({ search: "9876543210" });
  assert.equal(result.totalCount, 1);
  assert.equal(result.learners[0].receipt_only, true);
  assert.equal(result.learners[0].phone, "******3210");
  assert.ok(!JSON.stringify(result).includes("9876543210"));
  await assert.rejects(
    db.query("SELECT * FROM public.funnel_dp_payments"),
    /permission denied/,
  );
  await db.exec("SET test.staff='no'");
  await assert.rejects(page(), /permission required/);
  await db.exec("SET test.staff='yes'; SET test.anonymous='yes'");
  await assert.rejects(page(), /permission required/);
  await db.exec("RESET ROLE; SET ROLE anon");
  await assert.rejects(page(), /permission denied/);
  await db.exec("RESET ROLE");
});
test("new migration retires the separate endpoint and can be applied repeatedly", async () => {
  await db.exec(read("20261212150000_learner_issue_dp_receipts.sql"));
  await db.exec(migration);
  await db.exec(read("20261212170000_fix_issue_customer_filter_dependency.sql"));
  await db.exec(read("20261212180000_fix_optional_learner_issue_fields.sql"));
  await db.exec(migration);
  await db.exec(read("20261212170000_fix_issue_customer_filter_dependency.sql"));
  await db.exec(read("20261212180000_fix_optional_learner_issue_fields.sql"));
  const { rows } = await db.query(
    "SELECT to_regprocedure('public.get_learner_issue_dp_payments(text,integer)') AS retired",
  );
  assert.equal(rows[0].retired, null);
});

test("development schema without DL_received still lists and filters customers", async () => {
  await learner(); await receipt();
  await db.exec('ALTER TABLE public."Learner" DROP COLUMN "DL_received"');
  try {
    await db.exec('UPDATE public."Learner" SET "DL_result"=true');
    assert.equal((await page()).totalCount, 1);
    assert.equal((await page({ filter: "no-issues" })).totalCount, 1);
    assert.equal((await page({ filter: "learner" })).totalCount, 0);
    assert.equal((await page()).learners[0].receipts[0].balance, 9000);
  } finally {
    await db.exec('ALTER TABLE public."Learner" ADD COLUMN "DL_received" boolean');
  }
});

test("all optional signature/licence fields can be absent without blocking the list", async () => {
  await learner(); await receipt();
  await db.exec('ALTER TABLE public."Learner" DROP COLUMN signature_storage_path, DROP COLUMN "LL_result", DROP COLUMN "LL_received", DROP COLUMN "DL_result", DROP COLUMN "DL_received"');
  try {
    assert.equal((await page()).totalCount, 1);
    assert.equal((await page({ filter: "no-issues" })).totalCount, 1);
    assert.equal((await page({ filter: "has-issues" })).totalCount, 0);
  } finally {
    await db.exec('ALTER TABLE public."Learner" ADD COLUMN signature_storage_path text, ADD COLUMN "LL_result" boolean, ADD COLUMN "LL_received" boolean, ADD COLUMN "DL_result" boolean, ADD COLUMN "DL_received" boolean');
  }
});

test("licence issue filters still work when the fields are present", async () => {
  await learner();
  await db.exec('UPDATE public."Learner" SET "DL_result"=true,"DL_received"=false');
  assert.equal((await page({ filter: "learner" })).totalCount, 1);
  assert.equal((await page({ filter: "no-issues" })).totalCount, 0);
  await db.exec('UPDATE public."Learner" SET "DL_received"=true');
  assert.equal((await page({ filter: "learner" })).totalCount, 0);
  assert.equal((await page({ filter: "no-issues" })).totalCount, 1);
});
