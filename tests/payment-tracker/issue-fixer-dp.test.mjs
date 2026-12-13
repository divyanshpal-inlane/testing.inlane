import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";

const { PGlite } = await import(
  process.env.PGLITE_MODULE || "@electric-sql/pglite"
);
const db = new PGlite();
const migration = readFileSync(
  new URL(
    "../../supabase/migrations/20261212150000_learner_issue_dp_receipts.sql",
    import.meta.url,
  ),
  "utf8",
);
before(async () => {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
      SELECT CASE WHEN current_setting('test.anonymous',true)='yes' THEN NULL
      ELSE '00000000-0000-4000-8000-000000000001'::uuid END $$;
    CREATE FUNCTION public.current_staff_has_permission(p text) RETURNS boolean LANGUAGE sql AS $$
      SELECT CASE WHEN p='learner_issue_fixer' THEN current_setting('test.permission',true)='yes'
        WHEN p='view_unmasked_customer_phone_numbers' THEN current_setting('test.phone',true)='yes'
        ELSE false END $$;
    CREATE TABLE public.funnel_instructor_shortages(id text PRIMARY KEY,contact_name text,contact_email text,phone_normalized text,location_label text,course_name text);
    CREATE TABLE public.funnel_dp_payments(id text PRIMARY KEY,shortage_id text,amount numeric,status text,mode text,payment_id text,order_id text,paid_at timestamptz,created_at timestamptz DEFAULT now());
    REVOKE ALL ON public.funnel_dp_payments,public.funnel_instructor_shortages FROM PUBLIC,authenticated;
  `);
  await db.exec(migration);
});
beforeEach(async () => {
  await db.exec(
    "RESET ROLE; TRUNCATE public.funnel_dp_payments,public.funnel_instructor_shortages; SET test.permission='yes'; SET test.phone='no'; SET test.anonymous='no';",
  );
});
after(async () => db.close());
async function add(id = "receipt", status = "captured") {
  await db.query(
    "INSERT INTO public.funnel_instructor_shortages VALUES($1,'Test Customer','test@example.com','9876543210','BTM Layout','Beginner')",
    [id],
  );
  await db.query(
    "INSERT INTO public.funnel_dp_payments VALUES($1,$1,1000,$2,'gateway_test',$3,$4,now(),now())",
    [id, status, `pay_${id}`, `order_${id}`],
  );
}
async function page(search = "", p = 1) {
  return (
    await db.query(
      "SELECT public.get_learner_issue_dp_payments($1,$2) AS value",
      [search, p],
    )
  ).rows[0].value;
}
test("DP-only customer is visible without Learner, enrollment or legacy handoff tables", async () => {
  await add();
  const before = (
    await db.query(
      "SELECT row_to_json(p) AS row FROM public.funnel_dp_payments p",
    )
  ).rows;
  const result = await page();
  assert.equal(result.totalCount, 1);
  assert.equal(result.receipts[0].amount, 1000);
  assert.equal(result.receipts[0].name, "Test Customer");
  assert.equal(result.receipts[0].course_name, "Beginner");
  assert.equal(result.receipts[0].payment_id, "pay_receipt");
  assert.deepEqual(
    (
      await db.query(
        "SELECT row_to_json(p) AS row FROM public.funnel_dp_payments p",
      )
    ).rows,
    before,
  );
});
test("literal searches support customer name, formatted phone, location, course and gateway references", async () => {
  await add();
  for (const search of [
    "Customer",
    "+91 98765 43210",
    "BTM",
    "beginner",
    "pay_receipt",
    "order_receipt",
  ])
    assert.equal((await page(search)).totalCount, 1, search);
  for (const search of ["%", "' OR true --", "unknown", "_"])
    assert.equal(
      (await page(search)).totalCount,
      search === "_" ? 1 : 0,
      search,
    );
});
test("pagination is stable and counts the entire result", async () => {
  for (let i = 0; i < 17; i++) await add(`receipt-${i}`);
  const first = await page(),
    second = await page("", 2);
  assert.equal(first.totalCount, 17);
  assert.equal(first.receipts.length, 15);
  assert.equal(second.receipts.length, 2);
  assert.equal(
    new Set([...first.receipts, ...second.receipts].map((r) => r.id)).size,
    17,
  );
  assert.deepEqual((await page("", 0)).receipts, first.receipts);
  assert.equal((await page("", 3)).receipts.length, 0);
});
test("failed/pending payments are excluded and recorded refunds remain explicitly identifiable", async () => {
  for (const status of ["captured", "refunded", "failed", "created"])
    await add(status, status);
  await add("missing-reference");
  await db.exec(
    "UPDATE public.funnel_dp_payments SET payment_id=NULL WHERE id='missing-reference'",
  );
  const result = await page();
  assert.equal(result.totalCount, 2);
  assert.deepEqual(result.receipts.map((r) => r.status).sort(), [
    "captured",
    "refunded",
  ]);
});
test("staff permission and phone visibility are enforced server-side without ledger grants", async () => {
  await add();
  await db.exec("SET ROLE authenticated");
  let result = await page("9876543210");
  assert.equal(result.receipts[0].phone, null);
  assert.equal(result.receipts[0].masked_phone, "******3210");
  assert.ok(!JSON.stringify(result).includes("9876543210"));
  await assert.rejects(
    db.query("SELECT * FROM public.funnel_dp_payments"),
    /permission denied/,
  );
  await db.exec("SET test.phone='yes'");
  assert.equal((await page()).receipts[0].phone, "9876543210");
  await db.exec("SET test.permission='no'");
  await assert.rejects(page(), /Learner Issue Fixer permission required/);
  await db.exec("SET test.permission='yes'; SET test.anonymous='yes'");
  await assert.rejects(page(), /Learner Issue Fixer permission required/);
  await db.exec("RESET ROLE; SET ROLE anon");
  await assert.rejects(page(), /permission denied/);
  await db.exec("RESET ROLE");
});
test("migration can be reapplied without changing receipts", async () => {
  await add();
  await db.exec(migration);
  assert.equal((await page()).totalCount, 1);
});
