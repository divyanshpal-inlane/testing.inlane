import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "@playwright/test";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const result = await build({
  entryPoints: ["tests/phase0/ui-harness.tsx"],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  alias: { "@": path.resolve("src") },
  define: { "process.env.NODE_ENV": '"test"' },
  plugins: [
    {
      name: "no-real-clients",
      setup(b) {
        b.onResolve({ filter: /supabaseClient$/ }, () => ({
          path: "client",
          namespace: "mock",
        }));
        b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
          contents: `
 const reasons=[{code:"trainer_unavailable",display_name:"Trainer unavailable",category:"reassignment"},{code:"ops_reschedule",display_name:"Operational reschedule",category:"reschedule"}];
 export const supabase={from:(name)=>{if(name!=="cancel_reasons")throw new Error("Forbidden table");const q={select:()=>q,eq:()=>q,order:async()=>window.__phase0.catalogFailure?{data:null,error:{message:"missing schema"}}:{data:reasons,error:null}};return q},rpc:async(name,args)=>{window.__phase0.calls.push({name,args});if(name==="get_phase0_scheduling_health")return {data:{closeout_enabled:false,integrity_issues:{},alerts:[],runs:[]},error:null};if(name!=="ops_apply_schedule_changes")throw new Error("Forbidden RPC");return window.__phase0.reject?{data:null,error:{message:"Class changed. Refresh before retrying"}}:{data:[{id:42,calendar_uid:"kept",calendar_sequence:7}],error:null}}};
 `,
        }));
      },
    },
  ],
});
let browser;
before(async () => {
  const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  browser = await chromium.launch(
    existsSync(edge) ? { channel: "msedge" } : {},
  );
});
after(async () => {
  await browser?.close();
});
async function pageFor({ catalogFailure = false, reject = false } = {}) {
  const context = await browser.newContext();
  await context.route("**/*", (route) => route.abort());
  const page = await context.newPage();
  await page.setContent('<div id="root"></div>');
  await page.evaluate(
    (state) => {
      window.__phase0 = state;
    },
    { calls: [], catalogFailure, reject },
  );
  await page.addScriptTag({ content: result.outputFiles[0].text });
  await page.getByRole("button", { name: "Apply replacement" }).waitFor();
  return { context, page };
}
test("real reason/health components keep close-out disabled and require an explicit reassignment reason", async () => {
  const { context, page } = await pageFor();
  try {
    assert.equal(
      await page
        .getByRole("button", { name: "Apply replacement" })
        .isDisabled(),
      true,
    );
    assert.equal(
      await page.getByLabel("Responsible party").inputValue(),
      "unknown",
    );
    await page.getByText(/daily close-out disabled/).waitFor();
    assert.equal(
      await page
        .getByLabel("Change reason")
        .locator('option[value="ops_reschedule"]')
        .count(),
      0,
    );
    await page.getByLabel("Change reason").selectOption("trainer_unavailable");
    await page.getByLabel("Change context").fill("Review needed");
    await page.getByRole("button", { name: "Apply replacement" }).click();
    await page.getByLabel("Result").filter({ hasText: "kept" }).waitFor();
    const calls = await page.evaluate(() =>
      window.__phase0.calls.filter(
        (c) => c.name === "ops_apply_schedule_changes",
      ),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.p_responsible_party, "unknown");
    assert.equal(calls[0].args.p_reason_code, "trainer_unavailable");
    assert.equal(calls[0].args.p_automatic, true);
  } finally {
    await context.close();
  }
});
test("a missing catalog blocks selection rather than manufacturing reasons", async () => {
  const { context, page } = await pageFor({ catalogFailure: true });
  try {
    await page
      .getByRole("alert")
      .filter({ hasText: "Reason catalog unavailable" })
      .waitFor();
    assert.equal(await page.getByLabel("Change reason").isDisabled(), true);
    assert.equal(
      await page
        .getByRole("button", { name: "Apply replacement" })
        .isDisabled(),
      true,
    );
  } finally {
    await context.close();
  }
});
test("server conflict is surfaced by the actual Ops adapter, not shown as success", async () => {
  const { context, page } = await pageFor({ reject: true });
  try {
    await page.getByLabel("Change reason").selectOption("trainer_unavailable");
    await page.getByRole("button", { name: "Apply replacement" }).click();
    await page
      .getByLabel("Result")
      .filter({ hasText: "Class changed" })
      .waitFor();
    assert.equal(
      await page.getByLabel("Result").textContent(),
      "Class changed. Refresh before retrying",
    );
  } finally {
    await context.close();
  }
});
