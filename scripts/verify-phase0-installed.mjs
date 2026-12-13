// Read-only verification of the actual LOCAL installation and real UI reads.
// No dotenv, login/provider calls, customer writes, or scheduled execution.
import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { chromium } from "@playwright/test";
import {
  assertLocalDatabase,
  docker,
  LOCAL_DB,
  migrations,
  sql,
} from "./phase0-local.mjs";

const read = (body) => sql(LOCAL_DB, body, { readOnly: true, admin: true });
const json = (text) =>
  JSON.parse(text.split(/\r?\n/).find((s) => s.startsWith("{")));
assertLocalDatabase(LOCAL_DB);
const inventory = json(
  read(`SELECT jsonb_build_object(
 'ledger',(SELECT jsonb_object_agg(version,checksum) FROM phase0_local_migration_manifest WHERE kind='migration'),
 'history',(SELECT jsonb_agg(version ORDER BY version) FROM supabase_migrations.schema_migrations),
 'old_history',(SELECT details->'recorded_versions' FROM phase0_local_migration_manifest WHERE version='adopted-local-baseline'),
 'closeout_enabled',(SELECT value->'enabled' FROM app_settings WHERE key='phase0_closeout'),
 'active_jobs',(SELECT count(*) FROM cron.job WHERE active),
 'inactive_closeout_jobs',(SELECT count(*) FROM cron.job WHERE jobname='phase0-stale-class-closeout' AND NOT active),
 'integrity',(SELECT jsonb_object_agg(issue,total) FROM (SELECT issue,count(*) total FROM phase0_schedule_integrity_issues GROUP BY issue) q),
 'events',(SELECT count(*) FROM schedule_change_event),
 'runs',(SELECT count(*) FROM schedule_closeout_run));`),
);
assert.equal(inventory.closeout_enabled, false);
assert.equal(inventory.active_jobs, 0);
assert.equal(inventory.inactive_closeout_jobs, 1);
const files = migrations();
assert.equal(Object.keys(inventory.ledger).length, files.length);
for (const f of files) {
  const checksum = createHash("sha256")
    .update(
      readFileSync(`supabase/migrations/${f}`, "utf8").replace(/\r\n/g, "\n"),
    )
    .digest("hex");
  assert.equal(
    inventory.ledger[f],
    checksum,
    "Installed migration checksum differs",
  );
}
assert.deepEqual(
  inventory.history,
  [...inventory.old_history, ...files.map((f) => f.split("_")[0])].sort(),
);
read(`DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM unnest(ARRAY['schedule_change_event','schedule_slot_claim','schedule_request_execution','schedule_closeout_run','schedule_operations_alert','cancel_reasons']) name
  WHERE NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=name AND c.relrowsecurity)) THEN RAISE EXCEPTION 'Missing module RLS'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.schedule_change_event'::regclass AND attname='schedule_id' AND atttypid='bigint'::regtype) THEN RAISE EXCEPTION 'History identity mismatch'; END IF;
 IF (SELECT count(*) FROM pg_trigger WHERE tgrelid='public."Schedule"'::regclass AND tgname IN ('00_phase0_schedule_guard','phase0_schedule_after_change') AND tgenabled='O')<>2 THEN RAISE EXCEPTION 'Missing universal guards'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.schedule_slot_claim'::regclass AND conname='schedule_slot_claim_no_overlap' AND contype='x') THEN RAISE EXCEPTION 'Missing exclusion-backed claims'; END IF;
 IF has_table_privilege('authenticated','public.schedule_change_event','INSERT') OR has_table_privilege('service_role','public.schedule_change_event','UPDATE')
  OR has_function_privilege('anon','public.ops_apply_schedule_changes(jsonb,text,text,text,boolean)','EXECUTE')
  OR has_function_privilege('authenticated','public.close_out_stale_classes(timestamptz)','EXECUTE') THEN RAISE EXCEPTION 'Unsafe module grants'; END IF;
 IF NOT public.schedule_blocks_instructor('completed') OR public.schedule_blocks_instructor('missed') THEN RAISE EXCEPTION 'Outcome occupancy mismatch'; END IF;
END $$;`);
console.log(
  `PASS: actual local schema/checksums/history (${inventory.old_history.length} unchanged historical versions + ${files.length} new versions), guards and module permissions`,
);
console.log(
  `PASS: close-out disabled; cron inactive; integrity review: ${JSON.stringify(inventory.integrity)}`,
);

// Use an EXISTING locally authorised identity, never invent a customer/admin.
// Claims and short-lived test JWTs stay in memory and are never printed/saved.
const actor = json(
  read(`DO $$ DECLARE candidate record; found boolean:=false; BEGIN
 FOR candidate IN SELECT DISTINCT u.id,u.phone FROM auth.users u JOIN "Admin" a ON a.id=u.id OR
  (length(regexp_replace(u.phone,'[^0-9]','','g'))>=10 AND right(regexp_replace(a.phone,'[^0-9]','','g'),10)=right(regexp_replace(u.phone,'[^0-9]','','g'),10)) LOOP
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',candidate.id,'phone',candidate.phone,'role','authenticated')::text,true);
  IF public.phase0_can_manage() THEN
   PERFORM set_config('phase0.probe_actor',jsonb_build_object('sub',candidate.id,'phone',candidate.phone,'role','authenticated')::text,true); found:=true; EXIT;
  END IF;
 END LOOP;
 IF NOT found THEN RAISE EXCEPTION 'No existing authorised local identity; actual API verification blocked'; END IF;
END $$;
SELECT current_setting('phase0.probe_actor');`),
);
assertLocalDatabase(LOCAL_DB);
const local = JSON.parse(docker(["inspect", LOCAL_DB]))[0];
const env = Object.fromEntries(
  local.Config.Env.map((s) => {
    const n = s.indexOf("=");
    return [s.slice(0, n), s.slice(n + 1)];
  }),
);
assert(env.JWT_SECRET, "Local signing material unavailable");
const gateway = JSON.parse(
  docker(["inspect", "supabase_kong_csnzgfzxnscumvjefpon"]),
)[0];
assert(
  gateway.State.Running && gateway.Config.Image.includes("supabase/kong"),
  "Unexpected local API gateway",
);
assert(
  gateway.NetworkSettings.Ports["8000/tcp"]?.some(
    (p) => p.HostPort === "54321",
  ),
  "Local API binding missing",
);
const gatewayEnv = Object.fromEntries(
  gateway.Config.Env.map((s) => {
    const n = s.indexOf("=");
    return [s.slice(0, n), s.slice(n + 1)];
  }),
);
let apiKey = gatewayEnv.SUPABASE_ANON_KEY;
if (!apiKey) {
  // Newer CLI gateways do not store key-auth consumers. Accept only the
  // explicitly LOCAL override, then verify its JWT against local DB material.
  // Never load the base .env or inherit a provider key from the host environment.
  const localOverride = readFileSync(".env.development.local", "utf8");
  const value = (name) =>
    localOverride
      .match(
        new RegExp(`^\\s*${name}\\s*=\\s*["']?([^"'\\r\\n]+)["']?\\s*$`, "m"),
      )?.[1]
      ?.trim();
  assert(
    ["http://127.0.0.1:54321", "http://localhost:54321"].includes(
      value("VITE_SUPABASE_URL"),
    ),
    "Override is not the verified local API",
  );
  apiKey = value("VITE_SUPABASE_ANON_KEY");
}
assert(apiKey, "Local gateway API key unavailable");
const keyParts = apiKey.split(".");
assert.equal(keyParts.length, 3, "Local API key is not a JWT");
assert.equal(
  createHmac("sha256", env.JWT_SECRET)
    .update(`${keyParts[0]}.${keyParts[1]}`)
    .digest("base64url"),
  keyParts[2],
  "Gateway key does not match verified local signing material",
);
assert.equal(
  JSON.parse(Buffer.from(keyParts[1], "base64url").toString()).role,
  "anon",
);
const now = Math.floor(Date.now() / 1000);
const header = Buffer.from(
  JSON.stringify({ alg: "HS256", typ: "JWT" }),
).toString("base64url");
const payload = Buffer.from(
  JSON.stringify({ ...actor, aud: "authenticated", iat: now, exp: now + 180 }),
).toString("base64url");
const unsigned = `${header}.${payload}`;
const token = `${unsigned}.${createHmac("sha256", env.JWT_SECRET).update(unsigned).digest("base64url")}`;
async function api(route, body) {
  assertLocalDatabase(LOCAL_DB);
  assert(
    [
      "/rest/v1/cancel_reasons?select=code,display_name,category&active=eq.true&order=category,display_name",
      "/rest/v1/rpc/get_phase0_scheduling_health",
    ].includes(route),
    "Read-only route allowlist violated",
  );
  const response = await fetch(`http://127.0.0.1:54321${route}`, {
    method: body === undefined ? "GET" : "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      apikey: apiKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(
    response.status,
    200,
    `Local read API returned HTTP ${response.status}`,
  );
  return response.json();
}
const reasons = await api(
  "/rest/v1/cancel_reasons?select=code,display_name,category&active=eq.true&order=category,display_name",
);
const health = await api("/rest/v1/rpc/get_phase0_scheduling_health", {});
assert.equal(reasons.length, 15);
assert.equal(health.closeout_enabled, false);
assert.deepEqual(health.integrity_issues, inventory.integrity);
console.log(
  "PASS: actual authenticated local PostgREST catalog and health RPC (read-only)",
);

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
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
      name: "allowlisted-local-read-client",
      setup(b) {
        b.onResolve({ filter: /supabaseClient$/ }, () => ({
          path: "client",
          namespace: "local-read",
        }));
        b.onLoad({ filter: /.*/, namespace: "local-read" }, () => ({
          contents: `
   export const supabase={from:(name)=>{if(name!=="cancel_reasons")throw new Error("Read-only allowlist");const q={select:()=>q,eq:()=>q,order:async()=>fetch("/reasons").then(r=>r.json())};return q},rpc:async(name)=>name==="get_phase0_scheduling_health"?fetch("/health").then(r=>r.json()):{data:null,error:{message:"Read-only local verification: writes blocked"}}};
  `,
        }));
      },
    },
  ],
});
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html");
      res.end(
        '<div id="root"></div><script>window.__phase0={calls:[]}</script><script src="/bundle.js"></script>',
      );
    } else if (req.url === "/bundle.js") {
      res.setHeader("Content-Type", "application/javascript");
      res.end(bundle.outputFiles[0].text);
    } else if (req.url === "/reasons" || req.url === "/health") {
      const data =
        req.url === "/reasons"
          ? await api(
              "/rest/v1/cancel_reasons?select=code,display_name,category&active=eq.true&order=category,display_name",
            )
          : await api("/rest/v1/rpc/get_phase0_scheduling_health", {});
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data, error: null }));
    } else {
      res.writeHead(403);
      res.end("Read-only allowlist");
    }
  } catch {
    res.writeHead(500);
    res.end("Local verification failed");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  const origin = `http://127.0.0.1:${server.address().port}`;
  const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  browser = await chromium.launch(
    existsSync(edge) ? { channel: "msedge" } : {},
  );
  const context = await browser.newContext();
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort(),
  );
  const page = await context.newPage();
  await page.goto(origin);
  await page.getByText(/daily close-out disabled/).waitFor();
  await page.getByLabel("Change reason").selectOption("trainer_unavailable");
  assert.equal(
    await page.getByLabel("Responsible party").inputValue(),
    "unknown",
  );
  await page.getByRole("button", { name: "Apply replacement" }).click();
  await page
    .getByLabel("Result")
    .filter({ hasText: "Read-only local verification: writes blocked" })
    .waitFor();
  console.log(
    "PASS: real reason/health components render actual local data; provider/network/write paths blocked",
  );
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
const after = json(
  read(
    "SELECT jsonb_build_object('events',(SELECT count(*) FROM schedule_change_event),'runs',(SELECT count(*) FROM schedule_closeout_run),'active_jobs',(SELECT count(*) FROM cron.job WHERE active),'closeout_enabled',(SELECT value->'enabled' FROM app_settings WHERE key='phase0_closeout'));",
  ),
);
assert.equal(after.events, inventory.events);
assert.equal(after.runs, inventory.runs);
assert.equal(after.active_jobs, 0);
assert.equal(after.closeout_enabled, false);
console.log(
  "PASS: verification caused no class/audit/close-out writes and enabled no jobs",
);
