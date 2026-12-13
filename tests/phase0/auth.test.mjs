// Real AuthProvider + real shared Supabase SDK + actual Ops adapter.
// Every HTTP request is intercepted; all identities/tokens are synthetic.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import { chromium } from "@playwright/test";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const actor = "00000000-0000-4000-8000-000000000001",
  goId = "00000000-0000-4000-8000-000000000999";
const token = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: actor, role: "authenticated", aud: "authenticated", exp: 4102444800 })).toString("base64url")}.synthetic-signature`;
const user = {
  id: actor,
  phone: "910000000001",
  aud: "authenticated",
  role: "authenticated",
  user_metadata: { user_role: "admin" },
  app_metadata: {},
  created_at: "2035-01-01T00:00:00Z",
};
const session = {
  access_token: token,
  refresh_token: "synthetic-refresh",
  token_type: "bearer",
  expires_in: 999999,
  expires_at: 4102444800,
  user,
};
const result = await build({
  entryPoints: ["tests/phase0/auth-harness.tsx"],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  alias: { "@": path.resolve("src") },
  define: {
    "process.env.NODE_ENV": '"test"',
    "import.meta.env.VITE_SUPABASE_URL": '"http://127.0.0.1:54321"',
    "import.meta.env.VITE_SUPABASE_ANON_KEY": '"synthetic-anon"',
    "import.meta.env.VITE_SUPABASE_SERVICE_ROLE_KEY": '"synthetic-service"',
    "import.meta.env.VITE_BACKEND_API": '"http://127.0.0.1:8080/v1"',
  },
  plugins: [
    {
      name: "no-providers",
      setup(b) {
        b.onResolve({ filter: /featureFlagService$/ }, () => ({
          path: "flags",
          namespace: "mock",
        }));
        b.onResolve({ filter: /shadowAuth$/ }, () => ({
          path: "shadow",
          namespace: "mock",
        }));
        b.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
          contents:
            args.path === "flags"
              ? 'export const isFeatureEnabled=async name=>name==="use_go_auth"&&window.__goEnabled;'
              : "export const triggerShadowAuth=()=>{};",
        }));
      },
    },
  ],
});
let browser, server, origin;
before(async () => {
  server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<div id="root"></div>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch(
    existsSync("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
      ? { channel: "msedge" }
      : {},
  );
});
after(async () => {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
});
async function probe(mode) {
  const context = await browser.newContext();
  const calls = [];
  await context.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.origin === origin) return route.continue();
    const body = req.postDataJSON?.();
    calls.push({
      path: url.pathname,
      search: url.search,
      headers: req.headers(),
      body,
    });
    if (url.pathname === "/v1/auth/login")
      return route.fulfill({
        status: mode === "go-fallback" ? 503 : 200,
        json:
          mode === "go-fallback"
            ? { message: "local test unavailable" }
            : {
                accessToken: "synthetic-go",
                refreshToken: "synthetic-refresh",
                supabaseAccessToken: mode === "go-no-token" ? "" : token,
                supabaseUserId: actor,
                user: {
                  id: goId,
                  phone: "910000000001",
                  role: mode === "go-role-mismatch" ? "learner" : "admin",
                  status: "active",
                },
              },
      });
    if (url.pathname === "/auth/v1/token") {
      if (url.search.includes("refresh_token") && mode !== "go-refresh")
        return route.fulfill({
          status: 400,
          json: { message: "Synthetic refresh rejected" },
        });
      return route.fulfill({ json: session });
    }
    if (url.pathname === "/auth/v1/signup")
      return route.fulfill({
        status: 400,
        json: { message: "Synthetic auto-registration denied" },
      });
    if (url.pathname === "/auth/v1/logout") return route.fulfill({ json: {} });
    if (url.pathname === "/auth/v1/user") return route.fulfill({ json: user });
    if (url.pathname === "/rest/v1/rpc/ops_apply_schedule_changes") {
      const authorised = req.headers().authorization === `Bearer ${token}`;
      return route.fulfill({
        status: authorised ? 200 : 403,
        json: authorised
          ? [{ id: 42 }]
          : { code: "42501", message: "Scheduling permission required" },
      });
    }
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate((go) => (window.__goEnabled = go), mode !== "supabase");
  await page.addScriptTag({ content: result.outputFiles[0].text });
  await page.getByRole("button", { name: "Login", exact: true }).waitFor();
  await page.getByRole("button", { name: "Login", exact: true }).click();
  return { context, page, calls };
}
for (const mode of ["supabase", "go-refresh", "go-inject", "go-fallback"])
  test(`actual ${mode} auth transports Supabase actor UUID to the audited RPC, not the Go internal ID`, async () => {
    const p = await probe(mode);
    try {
      await p.page
        .getByLabel("Result")
        .filter({ hasText: "logged in" })
        .waitFor();
      await p.page
        .getByRole("button", { name: "Apply audited change" })
        .click();
      await p.page
        .getByLabel("Result")
        .filter({ hasText: "committed" })
        .waitFor();
      const r = p.calls.filter((c) =>
        c.path.endsWith("ops_apply_schedule_changes"),
      );
      assert.equal(r.length, 1);
      assert.equal(r[0].headers.authorization, `Bearer ${token}`);
      assert.equal(r[0].body.p_actor, undefined);
      assert.equal(await p.page.getByLabel("Actor").textContent(), actor);
      assert(
        !p.calls.some(
          (c) => c.headers.authorization === "Bearer synthetic-service",
        ),
      );
    } finally {
      await p.context.close();
    }
  });
test("Go-only account lacking a Supabase session cannot authorise the new Ops RPC (compatibility blocker, no authority invented)", async () => {
  const p = await probe("go-no-token");
  try {
    await p.page
      .getByLabel("Result")
      .filter({ hasText: "logged in" })
      .waitFor();
    await p.page.getByRole("button", { name: "Apply audited change" }).click();
    await p.page
      .getByLabel("Result")
      .filter({ hasText: "permission rejected" })
      .waitFor();
    const r = p.calls.find((c) =>
      c.path.endsWith("ops_apply_schedule_changes"),
    );
    assert.equal(r.headers.authorization, "Bearer synthetic-anon");
  } finally {
    await p.context.close();
  }
});
test("Go role mismatch is rejected before tokens are persisted or an Ops call is made", async () => {
  const p = await probe("go-role-mismatch");
  try {
    await p.page
      .getByLabel("Result")
      .filter({ hasText: "Invalid role" })
      .waitFor();
    assert.equal(
      await p.page.evaluate(() => localStorage.getItem("go_access_token")),
      null,
    );
    assert(!p.calls.some((c) => c.path.endsWith("ops_apply_schedule_changes")));
  } finally {
    await p.context.close();
  }
});
