// Exercise the shared completion code without credentials or external calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../../supabase/functions/_shared/complete-payment.ts', import.meta.url), 'utf8');
const module = { exports: {} };
const licenceModule = { exports: {} };
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../../supabase/functions/_shared/licence.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports: licenceModule.exports });
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
  exports: module.exports,
  require: () => licenceModule.exports,
  console,
  Date,
});
const { completePayment } = module.exports;

async function exercise({ installment = 'second_half', status = 'completed', enrollmentStatus = 'full_paid', unlocked = [1], licence = false, staged = false } = {}) {
  const payment = { id: 'payment', learner_id: 'learner', enrollment_id: 'enrollment', payment_type: 'course', installment_type: installment, status };
  const enrollment = { id: 'enrollment', learner_id: 'learner', case_type: licence ? 'rto_only' : 'classes_only', course_id: licence ? null : 'course', payment_id: 'payment', payment_status: enrollmentStatus, status: 'active', unlocked_lessons: unlocked, progress: {} };
  if (staged) enrollment.payment_plan = 'staged';
  let patch = null;
  let messages = 0;
  const client = {
    functions: { invoke: async () => { messages++; return { data: {}, error: null }; } },
    from(table) {
      let mutation;
      const q = {
        select() { return q; }, eq() { return q; }, neq() { return q; }, in() { return q; },
        order() { return q; }, limit() { return q; },
        update(value) { mutation = value; return q; },
        single: async () => ({ data: payment, error: null }),
        maybeSingle: async () => ({ data: table === 'enrollment' ? enrollment : { total_lessons: 10, duration: 10 }, error: null }),
        then(resolve, reject) {
          if (table === 'enrollment' && mutation) {
            patch = JSON.parse(JSON.stringify(mutation));
            // Fresh completion has further operational effects, outside this test.
            if (status !== 'completed') return Promise.reject(new Error('enrollment saved')).then(resolve, reject);
          }
          return Promise.resolve({ data: table === 'payment' && mutation ? [{ id: 'payment' }] : [], error: null }).then(resolve, reject);
        },
      };
      return q;
    },
  };
  if (status === 'completed' || staged) await completePayment(client, 'payment', 'pay_reference');
  else await assert.rejects(completePayment(client, 'payment', 'pay_reference'), /enrollment saved/);
  return { patch, messages };
}

test('second-installment retry repairs incomplete lesson access without sending messages', async () => {
  const result = await exercise();
  assert.deepEqual(result.patch.unlocked_lessons, Array.from({ length: 10 }, (_, i) => i + 1));
  assert.equal(result.messages, 0);
});
test('fresh second installment unlocks all lessons even if status was already full_paid', async () => {
  const result = await exercise({ status: 'pending' });
  assert.equal(result.patch.payment_status, 'full_paid');
  assert.equal(result.patch.unlocked_lessons.length, 10);
});
test('first-installment retry preserves the website one-lesson entitlement', async () => {
  assert.equal((await exercise({ installment: 'first_half', enrollmentStatus: 'half_paid' })).patch, null);
});
test('completed licence-only payments never acquire phantom classes on retry', async () => {
  assert.equal((await exercise({ licence: true, unlocked: [] })).patch, null);
});
test('fully repaired payment replay does not rewrite the enrollment', async () => {
  assert.equal((await exercise({ unlocked: Array.from({ length: 10 }, (_, i) => i + 1) })).patch, null);
});

test('cumulative course callbacks and retries retain database-derived payment/access state', async () => {
  for (const status of ['pending','completed']) {
    for (const installment of ['first_half','second_half','full']) {
      const result = await exercise({status, installment, staged:true, enrollmentStatus:'half_paid', unlocked:[]});
      assert.equal(result.patch,null);
    }
  }
});
