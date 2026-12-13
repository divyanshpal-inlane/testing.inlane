// Render the actual tracker with read-only query fixtures. No browser, Supabase,
// credentials or network: only its data/auth/router boundaries are substituted.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
let Tracker;
before(async () => {
  const result = await build({
    entryPoints: [
      fileURLToPath(
        new URL("../../src/routes/admin/PaymentTracker.tsx", import.meta.url),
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
        name: "tracker-fixtures",
        setup(b) {
          b.onResolve(
            { filter: /^(@tanstack\/react-query|react-router-dom|@\/)/ },
            (args) => ({ path: args.path, namespace: "fixture" }),
          );
          b.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => {
            let contents;
            if (args.path === "@tanstack/react-query")
              contents = `export const keepPreviousData=x=>x; export const useQueryClient=()=>({}); export const useQuery=()=>({data:globalThis.__trackerFixture,isLoading:false,isFetching:false,isPlaceholderData:false,refetch:()=>{}});`;
            else if (args.path === "react-router-dom")
              contents = "export const useNavigate=()=>()=>{};";
            else if (args.path.endsWith("/useCanSeeCustomerPhone"))
              contents = "export const useCanSeeCustomerPhone=()=>false;";
            else if (args.path.endsWith("/phoneMasking"))
              contents =
                'export const maskPhoneNumber=p=>"******"+p.slice(-4);';
            else if (args.path.endsWith("/supabaseClient"))
              contents = "export const supabase={};";
            else if (args.path.endsWith("/use-toast"))
              contents = "export const useToast=()=>({toast:()=>{}});";
            else if (args.path.endsWith("/tabs"))
              contents = `import React from 'react'; const C=React.createContext('half_paid'); export const Tabs=({value,children})=>React.createElement(C.Provider,{value},children); export const TabsContent=({value,children})=>React.useContext(C)===value?React.createElement('section',null,children):null; export const TabsList=({children})=>React.createElement('nav',null,children); export const TabsTrigger=({children})=>React.createElement('button',null,children);`;
            else {
              const names = {
                badge: ["Badge"],
                button: ["Button"],
                card: ["Card", "CardContent", "CardHeader", "CardTitle"],
                input: ["Input"],
                select: [
                  "Select",
                  "SelectContent",
                  "SelectItem",
                  "SelectTrigger",
                  "SelectValue",
                ],
              }[args.path.split("/").at(-1)];
              if (!names)
                throw new Error(`Unexpected UI boundary ${args.path}`);
              contents =
                `import React from 'react';` +
                names
                  .map(
                    (name) =>
                      `export const ${name}=({children})=>React.createElement('div',null,children);`,
                  )
                  .join("\n");
            }
            return { contents, loader: "js" };
          });
        },
      },
    ],
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  Tracker = mod.exports.default;
});

function render(rows) {
  globalThis.__trackerFixture = {
    tab: "half_paid",
    enrollments: rows,
    topups: [],
    courseNames: [],
    counts: { half_paid: rows.length, full_paid: 0, pending: 0, topup: 0 },
    totalOutstanding: 5250,
    totalRevenue: 0,
    pendingAmount: 0,
    urgentCount: 1,
  };
  try {
    return renderToStaticMarkup(React.createElement(Tracker));
  } finally {
    delete globalThis.__trackerFixture;
  }
}
const receipt = {
  id: "receipt:1",
  Learner: { name: "Customer", phone: null, masked_phone: "******8888" },
  Courses: { name: "Beginner Course", total_lessons: 10, duration: 10 },
  created_at: "2026-12-10T00:00:00Z",
  amount: 10000,
  installment1_amount: 1000,
  installment2_amount: 9000,
  payment_status: "half_paid",
  reported_paid: 1000,
  reported_balance: 9000,
  reported_total_lessons: 10,
  reported_unlocked: 0,
  urgency_applicable: false,
  payment: {
    status: "completed",
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
  },
};

test("original tracker layout shows 1000 paid and 9000 balance without deposit-specific UI", () => {
  const html = render([
    receipt,
    {
      id: "half",
      status: "pending",
      payment_status: "half_paid",
      Learner: { name: "Half Customer", phone: "9999999999" },
      Courses: { name: "Course", duration: 10, total_lessons: 10 },
      unlocked_lessons: [1],
      amount: 10500,
      installment1_amount: 5250,
      installment2_amount: 5250,
      created_at: "2026-12-10T00:00:00Z",
    },
  ]);
  for (const text of [
    "Total Enrolled",
    "50% Payment - Pending Second Installment",
    "₹1,000",
    "₹9,000",
    "******8888",
    "Scheduling approval pending",
  ])
    assert.ok(html.includes(text), text);
  assert.equal(
    (html.match(/<nav>.*?<\/nav>/s)[0].match(/<button>/g) || []).length,
    4,
  );
  assert.equal(
    (html.match(/<thead>.*?<\/thead>/s)[0].match(/<th /g) || []).length,
    9,
  );
  for (const text of [
    "DP",
    "Down payment",
    "Payment type",
    "Create learner",
    "Link learner",
    "Razorpay test",
    "To confirm",
    "Balance pending",
    "8888888888",
    "9999999999",
  ])
    assert.ok(!html.includes(text), text);
});

test("missing saved course total shows an empty balance rather than inventing a payable amount", () => {
  const html = render([
    {
      ...receipt,
      amount: null,
      installment2_amount: null,
      reported_balance: null,
    },
  ]);
  assert.ok(html.includes("₹1,000"));
  assert.ok(!html.includes("₹9,000"));
  assert.ok(!html.includes("To confirm"));
});

test("an already linked course uses its agreed balance in the same ordinary columns", () => {
  const html = render([{ ...receipt, amount: 5000, reported_balance: 4000 }]);
  assert.ok(html.includes("₹4,000"));
  assert.ok(!html.includes("DP"));
});
