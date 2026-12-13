import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
let View;
const receipt = {
  id: "deposit",
  amount: 1000,
  amount_paid: 1000,
  course_total: 10000,
  balance: 9000,
  status: "captured",
  paid_at: "2026-12-12T10:00:00Z",
  payment_id: "pay_example",
  order_id: "order_example",
  course_name: "Beginner",
  location: "BTM",
};
const customer = {
  id: "receipt:identity",
  name: "New Customer",
  phone: "******3210",
  email: "test@example.com",
  area: "BTM",
  receipt_only: true,
  receipts: [receipt],
  enrollment: [],
  payment: [],
};
before(async () => {
  const result = await build({
    entryPoints: [
      fileURLToPath(
        new URL(
          "../../src/routes/admin/LearnerIssueFixer.tsx",
          import.meta.url,
        ),
      ),
    ],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    packages: "external",
    external: ["react", "react/*"],
    plugins: [
      {
        name: "ui-boundaries",
        setup(b) {
          b.onResolve(
            { filter: /^(@\/|lucide-react|react-router-dom)/ },
            (args) =>
              args.path.endsWith("/CustomerPaymentReceipts")
                ? {
                    path: fileURLToPath(
                      new URL(
                        "../../src/components/admin/learner/CustomerPaymentReceipts.tsx",
                        import.meta.url,
                      ),
                    ),
                  }
                : { path: args.path, namespace: "fixture" },
          );
          b.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => {
            let contents;
            if (args.path === "@/queries/learner")
              contents = `module.exports={LEARNER_ISSUE_PAGE_SIZE:15,useLearnersWithIssues:()=>({data:{learners:globalThis.issueCustomers,totalCount:globalThis.issueCustomers.length},refetch:()=>{}}),useLearnerWithIssuesAdmin:()=>({data:globalThis.issueSelected,refetch:()=>{}}),useLearnerSchedulesAdmin:args=>{globalThis.issueScheduleArgs=args;return {data:[]}},useUpdatePaymentAdmin:()=>({}),useUpdateEnrollmentAdmin:()=>({}),useCreatePaymentAdmin:()=>({})};`;
            else if (args.path.endsWith('/use-toast'))
              contents = `module.exports={useToast:()=>({toast:()=>{}})};`;
            else if (args.path.endsWith('/ManualPaymentDialog'))
              contents = `module.exports={ManualPaymentDialog:()=>null};`;
            else if (args.path.endsWith("/tabs"))
              contents = `const R=require('react'),C=({children})=>R.createElement('div',null,children); module.exports={Tabs:C,TabsList:C,TabsTrigger:({children,disabled})=>R.createElement('button',{disabled},children),TabsContent:({children,value})=>value===globalThis.issueTab?R.createElement('div',null,children):null};`;
            else if (args.path.endsWith("/input"))
              contents = `module.exports={Input:props=>require('react').createElement('input',props)};`;
            else if (
              args.path.includes("/ui/") ||
              args.path === "react-router-dom"
            )
              contents = `const R=require('react'),C=({children})=>R.createElement('div',null,children); module.exports=Object.fromEntries('Link Badge Card CardContent CardHeader CardTitle Checkbox Dialog DialogContent DialogFooter DialogHeader DialogTitle DialogDescription DialogTrigger Label ScrollArea Select SelectContent SelectItem SelectTrigger SelectValue Textarea'.split(' ').map(k=>[k,C])); module.exports.Button=({children,disabled})=>R.createElement('button',{disabled},children);`;
            else if (args.path === "lucide-react")
              contents = `module.exports=Object.fromEntries('AlertTriangle ArrowLeft CheckCircle ChevronRight Copy FileSignature History Link2 Loader2 Lock MessageCircle RefreshCw Save Search Send Trash2 Upload Wrench'.split(' ').map(k=>[k,()=>null]));`;
            else contents = `module.exports=new Proxy({},{get:()=>()=>null});`;
            return { contents };
          });
        },
      },
    ],
  });
  const mod = { exports: {} };
  const injectedRequire = (name) =>
    name === "react"
      ? {
          ...React,
          useState: (initial) => [
            initial === null ? "receipt:identity" : initial,
            () => {},
          ],
          useEffect: () => {},
          useMemo: (fn) => fn(),
        }
      : require(name);
  new Function("require", "module", "exports", result.outputFiles[0].text)(
    injectedRequire,
    mod,
    mod.exports,
  );
  View = mod.exports.default;
});
function render(tab = "payment", selected = customer) {
  globalThis.issueTab = tab;
  globalThis.issueSelected = selected;
  globalThis.issueCustomers = [
    {
      id: "normal",
      name: "Normal Learner",
      phone: "9999999999",
      area: "BTM",
      signature_storage_path: "signed",
      enrollment: [],
      payment: [],
      receipts: [],
    },
    selected,
  ];
  return renderToStaticMarkup(React.createElement(View));
}
test("normal sidebar contains the paid customer without a separate down-payment button", () => {
  const html = render();
  assert.ok(html.includes("Normal Learner"));
  assert.ok(html.includes("New Customer"));
  assert.ok(!html.includes("Down payments"));
  assert.ok(html.includes("Learners (2)"));
});
test("existing Payment tab displays paid, total, remaining and references without account mutations", () => {
  const html = render();
  for (const text of [
    "PARTIALLY PAID",
    "Amount Paid:",
    "₹1,000",
    "Total Amount:",
    "₹10,000",
    "Remaining Amount:",
    "₹9,000",
    "pay_example",
    "order_example",
  ])
    assert.ok(html.includes(text), text);
  assert.ok(!html.includes("Record Cash Payment"));
  assert.ok(!html.includes("NO PAYMENT"));
  assert.ok(!html.includes("Missing Enrollment"));
  assert.equal(globalThis.issueScheduleArgs.learnerId, undefined);
});
test("existing Learner tab displays customer details", () => {
  const html = render("learner");
  for (const value of [
    "Personal details",
    "New Customer",
    "test@example.com",
    "BTM",
    "******3210",
  ])
    assert.ok(html.includes(value), value);
  assert.ok(!html.includes("Remaining Amount:"));
});
test("unknown saved price is explicit rather than invented", () => {
  const html = render("payment", {
    ...customer,
    receipts: [{ ...receipt, course_total: null, balance: null }],
  });
  assert.ok(html.includes("Not recorded"));
  assert.ok(!html.includes("₹9,000"));
});

test('converted customers show cumulative paid/balance and use normal Record payment without overwriting the receipt',()=>{
  const html=render('payment',{
    ...customer,receipt_only:false,receipts:[],
    enrollment:[{id:'course',payment_id:'receipt',payment_plan:'staged',amount:10000,amount_paid:1000,
      payment_status:'half_paid',unlocked_lessons:[],progress:{total_hours:10},Courses:{name:'Beginner',total_lessons:10}}],
    payment:[{id:'receipt',amount:1000,total_amount:10000,status:'completed',gateway_reference:'pay_captured',created_at:'2026-12-12T10:00:00Z'}]
  });
  for(const text of ['Paid: ₹1000','Balance: ₹9000','Record payment · ₹4000','pay_captured']) assert.ok(html.includes(text),text);
  assert.ok(!html.includes('Mark Remaining Paid'));
  assert.ok(!html.includes('Record Cash Payment'));
});
