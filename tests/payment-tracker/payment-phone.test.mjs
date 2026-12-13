import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const root = new URL("../../", import.meta.url);
const source = readFileSync(
  new URL("src/components/payment/paymentPhone.ts", root),
  "utf8",
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext },
});
const { paymentPhoneFromQuery } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`
);

for (const [query, expected] of [
  ["phone=+919999999999", "+919999999999"],
  ["phone=%2B919999999999", "+919999999999"],
  ["phone=9999999999", "9999999999"],
  ["phone=919999999999", "919999999999"],
  ["phone=+14155552671", "+14155552671"],
  ["phone=%209999999999%20", "9999999999"],
  ["phone=", ""],
  ["", null],
]) {
  test(`payment lookup preserves the intended phone: ${query || "missing"}`, () => {
    const value = new URLSearchParams(query).get("phone");
    assert.equal(paymentPhoneFromQuery(value), expected);
  });
}

test("generated payment links preserve phone and enrollment/type parameters", () => {
  const files = [
    "src/routes/home.tsx",
    "src/routes/reminder_full_payment.tsx",
    "src/routes/schedule.tsx",
    "src/routes/admin/schedules.tsx",
    "src/components/payment/PaymentStatusCard.tsx",
    "src/components/lesson/plan.tsx",
    "src/components/admin/learner/additionalServices.ts",
    "src/components/admin/learner/enrollmentActions.ts",
    "src/components/admin/learner/sendPaymentLink.ts",
  ];
  let checked = 0;
  for (const file of files) {
    const code = readFileSync(new URL(file, root), "utf8");
    const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (
        ts.isTemplateExpression(node) &&
        node.getText(ast).includes("/payment?phone=")
      ) {
        for (const phone of ["+919999999999", "9999999999", "919999999999"]) {
          const url = runInNewContext(node.getText(ast), {
            learner: { phone },
            phone,
            args: { phone },
            BASE_URL: "https://example.test",
            e: { id: "enrollment-1" },
            enrollment: { id: "enrollment-1" },
            enrollmentId: "enrollment-1",
            type: "demo",
            typeParam: "&type=demo",
            topupHours: 2,
            topupTotalClasses: 2,
            paymentAmount: 500,
            encodeURIComponent,
          });
          const params = new URL(url, "https://example.test").searchParams;
          assert.equal(params.get("phone"), phone, file);
          assert.equal(paymentPhoneFromQuery(params.get("phone")), phone, file);
          if (node.getText(ast).includes("&enrollment=")) {
            assert.equal(params.get("enrollment"), "enrollment-1", file);
          }
          if (
            node.getText(ast).includes("&type=demo") ||
            node.getText(ast).includes("typeParam")
          ) {
            assert.equal(params.get("type"), "demo", file);
          }
          if (node.getText(ast).includes("&type=topup")) {
            assert.equal(params.get("type"), "topup", file);
            assert.equal(params.get("hours"), "2", file);
          }
        }
        checked++;
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  assert.equal(checked, 17);
});
