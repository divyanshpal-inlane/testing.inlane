// Execute the real handlers with isolated dependencies. The database stub stops
// at payment insertion; no gateway or Supabase network calls are possible.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as staged from '../../supabase/functions/_shared/staged-payment.ts';

for (const gateway of ["create-razorpay-order", "process-payment"]) {
  const source = readFileSync(
    new URL(`../../supabase/functions/${gateway}/index.ts`, import.meta.url),
    "utf8",
  );
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  async function request(enrollmentId, available = true, saved = {}, body = {}) {
    let handler;
    let inserted;
    const filters = {};
    const client = {
      from(table) {
        const query = {
          select() {
            return query;
          },
          eq(key, value) {
            if (table === "enrollment") filters[key] = value;
            return query;
          },
          order() {
            return query;
          },
          limit() {
            return query;
          },
          insert(rows) {
            inserted = rows[0];
            return query;
          },
          single: async () =>
            table === "Learner"
              ? { data: { id: "learner" }, error: null }
              : {
                  data: null,
                  error: new Error("database validation boundary"),
                },
          maybeSingle: async () => ({
            data: available
              ? {
                  id: enrollmentId || "resolved-course",
                  learner_id: "learner",
                  course_id: "course",
                  ...saved,
                }
              : null,
            error: null,
          }),
        };
        return query;
      },
    };
    vm.runInNewContext(code, {
      exports: {},
      Response,
      console: { log() {}, error() {} },
      Deno: { env: { get: () => "test-only-placeholder" } },
      require(specifier) {
        if (specifier.includes("staged-payment")) return staged;
        if (specifier.includes("http/server"))
          return {
            serve: (fn) => {
              handler = fn;
            },
          };
        if (specifier.includes("supabase-js"))
          return { createClient: () => client };
        if (specifier.endsWith("licence.ts"))
          return { isLicenceEnrollment: () => false };
        throw new Error(`Unexpected dependency: ${specifier}`);
      },
    });
    const response = await handler(
      new Request("https://test.invalid", {
        method: "POST",
        body: JSON.stringify({
          learnerId: "learner",
          courseId: "course",
          paymentType: "course",
          installmentType: "full",
          amount: 4000,
          enrollmentId,
          ...body,
        }),
      }),
    );
    return { inserted, filters, body: await response.json() };
  }

  test(`${gateway}: explicit enrollment reaches database enrollment association`, async () => {
    const result = await request("selected-course");
    assert.equal(result.inserted.enrollment_id, "selected-course");
    assert.equal(result.filters.id, "selected-course");
    assert.equal(result.filters.learner_id, "learner");
    assert.equal(result.filters.course_id, "course");
    assert.match(result.body.error, /database validation boundary/);
  });

  test(`${gateway}: an older link without enrollment ID still reaches enrollment association`, async () => {
    const result = await request(undefined);
    assert.equal(result.inserted.enrollment_id, "resolved-course");
    assert.match(result.body.error, /database validation boundary/);
  });

  test(`${gateway}: mismatched enrollment is rejected before payment insertion`, async () => {
    const result = await request("wrong-course", false);
    assert.equal(result.inserted, undefined);
    assert.match(result.body.error, /selected course enrollment was not found/);
  });
  test(`${gateway}: a partial customer owes only the shortfall to 50%`, async () => {
    const saved = { payment_plan: 'staged', amount: 10000, amount_paid: 1000 };
    const valid = await request('course', true, saved, { amount: 4000, installmentType: 'first_half' });
    assert.equal(valid.inserted.amount,4000);
    const invalid = await request('course', true, saved, { amount: 5000, installmentType: 'first_half' });
    assert.equal(invalid.inserted,undefined);
    assert.match(invalid.body.error,/4000/);
    const wrongStage = await request('course',true,saved,{amount:9000,installmentType:'second_half'});
    assert.equal(wrongStage.inserted,undefined);
    assert.match(wrongStage.body.error,/refresh/);
    const full = await request('course',true,saved,{amount:9000,installmentType:'full'});
    assert.equal(full.inserted.amount,9000);
  });
}
