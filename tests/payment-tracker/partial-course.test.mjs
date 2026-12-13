import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, after, beforeEach, test } from 'node:test';
import { stagedPaymentPlan, stagedExpectedAmount } from '../../supabase/functions/_shared/staged-payment.ts';
import { planManualPayment } from '../../supabase/functions/_shared/manual-payment.ts';
const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const db = new PGlite();
const course='10000000-0000-4000-8000-000000000001';
const lesson='10000000-0000-4000-8000-000000000002';
const migration = name => readFileSync(new URL('../../supabase/migrations/'+name,import.meta.url),'utf8');
before(async()=>{
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${course}'::uuid $$;
    CREATE FUNCTION current_staff_has_permission(text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE TABLE "Learner"(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text,email text,phone text,
      area text,pick_up_location text,address_lat numeric,address_lng numeric,needs_scheduling boolean,
      preferred_start_date date,"has_a_DL" boolean,created_at timestamptz DEFAULT now());
    CREATE TABLE "Courses"(id uuid PRIMARY KEY,name text,total_lessons integer,duration integer,price numeric);
    CREATE TABLE "Lesson"(id uuid PRIMARY KEY,course_id uuid REFERENCES "Courses",number integer);
    CREATE TABLE enrollment(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),learner_id uuid REFERENCES "Learner",
      course_id uuid REFERENCES "Courses",amount numeric,status text,payment_status text,payment_id uuid,
      installment_mode text,installment1_amount numeric,installment2_amount numeric,unlocked_lessons integer[],
      acquired_via_funnel boolean,case_type text,progress jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE payment(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),learner_id uuid REFERENCES "Learner",
      enrollment_id uuid REFERENCES enrollment,amount numeric,total_amount numeric,status text,
      email text,phone text,name text,payment_type text,installment_type text,gateway text,gateway_reference text UNIQUE,
      created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
    ALTER TABLE enrollment ADD FOREIGN KEY(payment_id) REFERENCES payment;
    CREATE TABLE reschedule_requests(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),learner_id uuid REFERENCES "Learner",
      enrollment_id uuid REFERENCES enrollment,payment_id uuid REFERENCES payment,type text,status text,amount numeric,lesson_ids text[]);
    CREATE TABLE "Schedule"(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),learner_id uuid REFERENCES "Learner",
      enrollment_id uuid REFERENCES enrollment,course_id uuid REFERENCES "Courses",lesson_id uuid REFERENCES "Lesson",
      status text,date date,start_time time,end_time time);
    CREATE TABLE funnel_instructor_shortages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),contact_name text,contact_email text,
      phone_normalized text,location_label text,latitude numeric,longitude numeric,course_id uuid,course_name text,
      course_price numeric,course_lessons integer,preferences jsonb,licence jsonb);
    CREATE TABLE funnel_dp_payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),shortage_id uuid REFERENCES funnel_instructor_shortages,
      amount numeric,status text,mode text DEFAULT 'gateway_test',payment_id text UNIQUE,order_id text,
      created_at timestamptz DEFAULT now(),paid_at timestamptz DEFAULT now());
    CREATE TABLE dp_enrollment_links(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),dp_payment_id uuid,
      enrollment_id uuid,learner_id uuid,course_total numeric,dp_credit numeric,balance_amount numeric);
    INSERT INTO "Courses" VALUES('${course}','Course',10,10,10000);
    INSERT INTO "Lesson" VALUES('${lesson}','${course}',1);
    INSERT INTO "Lesson" VALUES('10000000-0000-4000-8000-000000000003','${course}',2);
  `);
  await db.exec(migration('20261213090000_partial_course_payments.sql'));
  await db.exec(migration('20261213091000_partial_course_reporting.sql'));
  await db.exec(migration('20261213110000_partial_course_existing_enrollment.sql'));
});
beforeEach(async()=>{await db.exec('TRUNCATE "Learner",enrollment,payment,reschedule_requests,"Schedule",funnel_dp_payments,funnel_instructor_shortages,dp_enrollment_links CASCADE');});
after(()=>db.close());
async function capture({price=10000,phone='9999900011',status='captured'}={}){
  const s=(await db.query(`INSERT INTO funnel_instructor_shortages(contact_name,phone_normalized,location_label,
    course_id,course_price,course_lessons,preferences) VALUES('Customer',$1,'Pickup',$2,$3,10,
    '{"startDate":"2027-01-01","windows":[{"days":["mon"],"start":"09:00","end":"12:00"}]}') RETURNING id`,[phone,course,price])).rows[0];
  return (await db.query(`INSERT INTO funnel_dp_payments(shortage_id,amount,status,payment_id,order_id)
    VALUES($1,1000,$2,'pay_'||gen_random_uuid(),'order_'||gen_random_uuid()) RETURNING id`,[s.id,status])).rows[0].id;
}
async function state(id){return (await db.query(`SELECT e.*,p.enrollment_sync_error FROM funnel_dp_payments p
  LEFT JOIN enrollment e ON e.id=p.enrollment_id WHERE p.id=$1`,[id])).rows[0];}
async function pay(e,amount,status='completed'){
  return db.query(`INSERT INTO payment(learner_id,enrollment_id,amount,status,payment_type,installment_type)
    VALUES($1,$2,$3,$4,'course','first_half') RETURNING id`,[e.learner_id,e.id,amount,status]);
}
test('captured receipt becomes one normal learner, course, receipt and scheduling request',async()=>{
  const id=await capture();const e=await state(id);
  assert.equal(e.enrollment_sync_error,null);
  assert.equal(e.amount_paid,'1000.00'); assert.equal(e.installment2_amount,'9000');
  assert.equal(e.payment_status,'half_paid');assert.equal(e.status,'active');assert.deepEqual(e.unlocked_lessons,[]);
  assert.equal((await db.query('SELECT count(*) FROM reschedule_requests')).rows[0].count,1);
  await db.query('SELECT materialize_partial_course_payment($1)',[id]);
  await db.query("UPDATE funnel_dp_payments SET status='captured' WHERE id=$1",[id]);
  assert.equal((await db.query('SELECT count(*) FROM payment')).rows[0].count,1);
  assert.equal((await db.query('SELECT count(*) FROM enrollment')).rows[0].count,1);
  assert.equal((await db.query('SELECT count(*) FROM reschedule_requests')).rows[0].count,1);
  const report=(await db.query("SELECT get_payment_tracker_page() result")).rows[0].result;
  assert.equal(JSON.stringify(report).includes('receipt:'),false);
  assert.equal(report.enrollments.length,1);
  assert.equal(report.enrollments[0].reported_paid,1000);
  assert.equal(report.enrollments[0].reported_balance,9000);
  assert.equal(report.enrollments[0].reported_unlocked,0);
  assert.equal(report.counts.half_paid,1);
  assert.equal((await db.query('SELECT count(*) FROM learner_issue_customer_receipts()')).rows[0].count,0);
});
test('1000 + 4000 + 5000 unlocks zero, one, then every lesson; retries cannot over-credit',async()=>{
  const id=await capture();let e=await state(id);
  await pay(e,4000); e=await state(id);
  assert.equal(e.amount_paid,'5000.00');assert.deepEqual(e.unlocked_lessons,[1]);
  // Old callback updates cannot replace the cumulative balance or entitlement.
  await db.query("UPDATE enrollment SET unlocked_lessons='{1,2,3,4,5,6,7,8}',amount_paid=99999,installment1_amount=4000,installment2_amount=6000 WHERE id=$1",[e.id]);
  e=await state(id);assert.deepEqual(e.unlocked_lessons,[1]);assert.equal(e.installment2_amount,'5000');
  await pay(e,5000);e=await state(id);
  assert.equal(e.amount_paid,'10000.00');assert.equal(e.payment_status,'full_paid');assert.equal(e.unlocked_lessons.length,10);
  await db.query("UPDATE payment SET status='completed' WHERE id=$1",[id]);
  assert.equal((await state(id)).amount_paid,'10000.00');
});
test('cancelled and pending attempts do not change paid totals or hide the settled receipt',async()=>{
  const id=await capture();const e=await state(id);const pending=await pay(e,4000,'pending');
  await db.query("UPDATE enrollment SET payment_id=$2,installment_mode='full' WHERE id=$1",[e.id,pending.rows[0].id]);
  assert.equal((await state(id)).payment_id,id);
  await db.query("UPDATE payment SET status='cancelled' WHERE id=$1",[pending.rows[0].id]);
  assert.equal((await state(id)).amount_paid,'1000.00');
});
test('Ops can book before 50%, but cannot start first class until 50% or second until full',async()=>{
  const id=await capture();let e=await state(id);
  const s=(await db.query(`INSERT INTO "Schedule"(learner_id,enrollment_id,course_id,lesson_id,status)
    VALUES($1,$2,$3,$4,'booked') RETURNING id`,[e.learner_id,e.id,course,lesson])).rows[0].id;
  await assert.rejects(db.query(`UPDATE "Schedule" SET status='ongoing' WHERE id=$1`,[s]),/Payment required/);
  await pay(e,4000);
  await db.query(`UPDATE "Schedule" SET status='ongoing' WHERE id=$1`,[s]);
  await assert.rejects(db.query(`INSERT INTO "Schedule"(learner_id,enrollment_id,course_id,lesson_id,status)
    VALUES($1,$2,$3,'10000000-0000-4000-8000-000000000003','ongoing')`,[e.learner_id,e.id,course]),/Payment required/);
  await pay(e,5000);
  await db.query(`INSERT INTO "Schedule"(learner_id,enrollment_id,course_id,lesson_id,status)
    VALUES($1,$2,$3,'10000000-0000-4000-8000-000000000003','ongoing')`,[e.learner_id,e.id,course]);
});
test('existing +91 learner is reused without replacing profile details',async()=>{
  await db.exec(`INSERT INTO "Learner"(name,phone,pick_up_location) VALUES('Existing','+919999900011','Saved pickup')`);
  const id=await capture();assert.equal((await state(id)).enrollment_sync_error,null);
  const rows=(await db.query('SELECT * FROM "Learner"')).rows;
  assert.equal(rows.length,1);assert.equal(rows[0].name,'Existing');assert.equal(rows[0].pick_up_location,'Saved pickup');
});
test('missing saved price and ambiguous identities preserve receipts without partial provisioning',async()=>{
  const id=await capture({price:null});assert.match((await state(id)).enrollment_sync_error,/Saved course/);
  await db.exec(`INSERT INTO "Learner"(phone) VALUES('9999900011'),('+919999900011')`);
  const dup=await capture();assert.match((await state(dup)).enrollment_sync_error,/Multiple learners/);
  assert.equal((await db.query('SELECT count(*) FROM enrollment')).rows[0].count,0);
  assert.equal((await db.query("SELECT count(*) FROM funnel_dp_payments WHERE status='captured'")).rows[0].count,2);
});
test('saved price is retained and normal enrollments keep their existing behavior',async()=>{
  const id=await capture();const e=await state(id);
  await assert.rejects(db.query('UPDATE enrollment SET amount=15000 WHERE id=$1',[e.id]),/saved payment agreement/);
  assert.equal((await state(id)).amount,'10000');
  const ordinary=(await db.query(`INSERT INTO enrollment(learner_id,course_id,amount,status,payment_status,unlocked_lessons)
    VALUES($1,$2,6500,'active','half_paid','{1,2,3}') RETURNING id`,[e.learner_id,course])).rows[0].id;
  await db.query('UPDATE enrollment SET amount=7000 WHERE id=$1',[ordinary]);
  assert.deepEqual((await db.query('SELECT amount,unlocked_lessons FROM enrollment WHERE id=$1',[ordinary])).rows[0],{amount:'7000',unlocked_lessons:[1,2,3]});
});
test('shared checkout and manual-payment planning use shortfall to 50%, then outstanding balance',()=>{
  const e={payment_plan:'staged',amount:10000,amount_paid:1000};
  assert.equal(stagedExpectedAmount(e,'first_half'),4000);assert.equal(stagedExpectedAmount(e,'full'),9000);
  assert.throws(()=>stagedExpectedAmount(e,'second_half'),/refresh/);
  assert.equal(stagedExpectedAmount({...e,amount_paid:5000},'second_half'),5000);
  assert.equal(stagedPaymentPlan({...e,amount:5000}).nextAmount,1500);
  assert.equal(planManualPayment({...e,paymentStatus:'half_paid'},4000).ok,true);
  assert.equal(planManualPayment({...e,paymentStatus:'half_paid'},9000).ok,false);
  assert.equal(stagedPaymentPlan({amount:10000}),null);
});

test('an existing course is flagged rather than duplicated; existing captured receipts can be retried safely',async()=>{
  const id=await capture();const e=await state(id);
  const again=await capture();
  assert.match((await state(again)).enrollment_sync_error,/already has this course/);
  assert.equal((await db.query('SELECT count(*) FROM enrollment')).rows[0].count,1);
  await db.query('SELECT materialize_partial_course_payment($1)',[id]);
  assert.equal((await state(id)).id,e.id);
});

test('missing lesson catalogue rolls back provisioning but keeps captured payment',async()=>{
  const empty='20000000-0000-4000-8000-000000000001';
  await db.query('INSERT INTO "Courses"(id,name,total_lessons,duration) VALUES($1,\'Empty\',10,10)',[empty]);
  const s=(await db.query(`INSERT INTO funnel_instructor_shortages(phone_normalized,course_id,course_price,course_lessons)
    VALUES('9999900098',$1,10000,10) RETURNING id`,[empty])).rows[0].id;
  const p=(await db.query(`INSERT INTO funnel_dp_payments(shortage_id,amount,status,payment_id)
    VALUES($1,1000,'captured','pay_empty_course') RETURNING id`,[s])).rows[0].id;
  assert.match((await state(p)).enrollment_sync_error,/lesson records/);
  assert.equal((await db.query('SELECT count(*) FROM "Learner"')).rows[0].count,0);
  assert.equal((await db.query('SELECT count(*) FROM payment')).rows[0].count,0);
});

test('partial reversal in the payment ledger recalculates entitlement without creating a second request',async()=>{
  const id=await capture();const e=await state(id);
  const second=(await pay(e,4000)).rows[0].id;
  assert.deepEqual((await state(id)).unlocked_lessons,[1]);
  await db.query("UPDATE payment SET status='refunded' WHERE id=$1",[second]);
  assert.deepEqual((await state(id)).unlocked_lessons,[]);
  assert.equal((await state(id)).amount_paid,'1000.00');
  assert.equal((await db.query('SELECT count(*) FROM reschedule_requests')).rows[0].count,1);
});

test('migration replay is idempotent and cannot duplicate previously converted money',async()=>{
  const id=await capture();
  await db.exec(migration('20261213090000_partial_course_payments.sql'));
  assert.equal((await state(id)).amount_paid,'1000.00');
  assert.equal((await db.query('SELECT count(*) FROM payment')).rows[0].count,1);
  assert.equal((await db.query('SELECT count(*) FROM reschedule_requests')).rows[0].count,1);
});

test('an unpaid enrollment for the same course is adopted, so the DP customer appears like a half-paid customer',async()=>{
  await db.exec(migration('20261213110000_partial_course_existing_enrollment.sql'));
  const l=(await db.query(`INSERT INTO "Learner"(name,phone,needs_scheduling) VALUES('Existing','9999900011',false) RETURNING id`)).rows[0].id;
  const e=(await db.query(`INSERT INTO enrollment(learner_id,course_id,amount,status,payment_status,progress)
    VALUES($1,$2,10000,'pending','pending','{"type":"course"}') RETURNING id`,[l,course])).rows[0].id;
  const id=await capture();const row=await state(id);
  assert.equal(row.enrollment_sync_error,null);
  assert.equal(row.id,e,'the existing enrollment is reused, not duplicated');
  assert.equal((await db.query('SELECT count(*) FROM enrollment')).rows[0].count,1);
  assert.equal(row.payment_plan,'staged');assert.equal(row.status,'active');
  assert.equal(row.amount,'10000');assert.equal(row.amount_paid,'1000.00');
  assert.equal(row.installment2_amount,'9000');assert.equal(row.payment_status,'half_paid');
  assert.deepEqual(row.unlocked_lessons,[]);
  assert.equal((await db.query('SELECT count(*) FROM payment')).rows[0].count,1);
  const request=(await db.query('SELECT learner_id,enrollment_id,type,status FROM reschedule_requests')).rows;
  assert.equal(request.length,1);assert.equal(request[0].learner_id,l);assert.equal(request[0].enrollment_id,e);
  assert.equal((await db.query('SELECT needs_scheduling FROM "Learner" WHERE id=$1',[l])).rows[0].needs_scheduling,true);
  const report=(await db.query('SELECT get_payment_tracker_page() result')).rows[0].result;
  assert.equal(report.enrollments.length,1);
  assert.equal(report.enrollments[0].reported_paid,1000);
  assert.equal(report.enrollments[0].reported_balance,9000);
});

test('a receipt already credited by the legacy handoff goes to manual review, not a second credit',async()=>{
  await db.exec(migration('20261213110000_partial_course_existing_enrollment.sql'));
  const l=(await db.query(`INSERT INTO "Learner"(name,phone,needs_scheduling) VALUES('Existing','9999900011',true) RETURNING id`)).rows[0].id;
  const e=(await db.query(`INSERT INTO enrollment(learner_id,course_id,amount,status,payment_status,progress)
    VALUES($1,$2,10000,'active','pending','{"type":"course"}') RETURNING id`,[l,course])).rows[0].id;
  const id=await capture({status:'created'});
  await db.query(`INSERT INTO dp_enrollment_links(dp_payment_id,enrollment_id,learner_id,course_total,dp_credit,balance_amount)
    VALUES($1,$2,$3,10000,1000,9000)`,[id,e,l]);
  await db.query("UPDATE funnel_dp_payments SET status='captured' WHERE id=$1",[id]);
  const row=await state(id);
  assert.equal(row.enrollment_sync_error,'Existing credited enrollment requires review before conversion');
  assert.equal(row.id,null,'the receipt is not adopted onto the credited enrollment');
  assert.equal((await db.query('SELECT count(*) FROM payment')).rows[0].count,0,'no second credit is inserted');
  assert.equal((await db.query('SELECT count(*) FROM reschedule_requests')).rows[0].count,0);
  assert.equal((await db.query('SELECT amount_paid FROM enrollment WHERE id=$1',[e])).rows[0].amount_paid,null);
});

test('column correction retries only affected receipts and leaves prior enrollments/credit safeguards intact',async()=>{
  const converted=await capture();
  const previousEnrollment=(await state(converted)).id;
  const duplicate=await capture();
  const duplicateError=(await state(duplicate)).enrollment_sync_error;
  const sql=migration('20261213090000_partial_course_payments.sql');
  const start=sql.indexOf('CREATE OR REPLACE FUNCTION public.materialize_partial_course_payment(');
  const end=sql.indexOf('REVOKE ALL ON FUNCTION public.materialize_partial_course_payment',start);
  await db.exec(sql.slice(start,end).replace('preferred_start_date,"has_a_DL"','preferred_start_date,has_a_DL'));
  const broken=await capture({phone:'9999900033'});
  assert.equal((await state(broken)).enrollment_sync_error,'column "has_a_dl" of relation "Learner" does not exist');
  assert.equal((await state(broken)).id,null);
  await db.exec(migration('20261213092000_fix_partial_course_learner_column.sql'));
  assert.ok((await state(broken)).id);
  assert.equal((await state(broken)).enrollment_sync_error,null);
  assert.equal((await state(broken)).amount_paid,'1000.00');
  assert.equal((await state(converted)).id,previousEnrollment);
  assert.equal((await state(duplicate)).enrollment_sync_error,duplicateError);
  await db.exec(migration('20261213092000_fix_partial_course_learner_column.sql'));
  assert.equal((await db.query('SELECT count(*) FROM payment')).rows[0].count,2);
  assert.equal((await db.query('SELECT count(*) FROM reschedule_requests')).rows[0].count,2);
});
