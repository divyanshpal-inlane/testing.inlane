import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const compiled = await build({
  entryPoints: ["src/lib/learnerSignup.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const { ensureSignupLearner } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`
);

function world(rows = [], { lookupError = false, insertError = false } = {}) {
  const calls = [];
  const client = createClient("https://example.supabase.co", "synthetic-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        calls.push({
          method: init.method,
          url,
          body: init.body,
          headers: init.headers,
        });
        if (init.method === "GET") {
          assert.equal(
            url.searchParams.get("phone"),
            "in.(9999900002,919999900002,+919999900002)",
          );
          return new Response(
            JSON.stringify(lookupError ? { message: "lookup denied" } : rows),
            {
              status: lookupError ? 403 : 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return new Response(
          insertError ? JSON.stringify({ message: "insert denied" }) : null,
          {
            status: insertError ? 403 : 201,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    },
  });
  return { client, calls };
}
for (const phone of ["9999900002", "919999900002", "+919999900002"]) {
  test(`signup reuses the paid learner stored as ${phone} without overwriting it`, async () => {
    const w = world([
      { id: "paid-learner", phone, onboarding_completed: true },
    ]);
    await ensureSignupLearner(w.client, "+919999900002", "New name");
    assert.equal(w.calls.length, 1);
    assert.equal(w.calls[0].method, "GET");
  });
}
test("new signup still creates an E.164 learner, using ignore-duplicate upsert", async () => {
  const w = world();
  await ensureSignupLearner(w.client, "+919999900002", "New learner");
  assert.equal(w.calls.length, 2);
  assert.equal(w.calls[1].method, "POST");
  assert.deepEqual(JSON.parse(w.calls[1].body), {
    phone: "+919999900002",
    name: "New learner",
    onboarding_completed: false,
  });
  assert.equal(w.calls[1].url.searchParams.get("on_conflict"), "phone");
  assert.match(
    new Headers(w.calls[1].headers).get("Prefer"),
    /resolution=ignore-duplicates/,
  );
});
test("lookup failures stop signup preparation without inserting a duplicate", async () => {
  const w = world([], { lookupError: true });
  await assert.rejects(
    ensureSignupLearner(w.client, "+919999900002"),
    /Unable to check/,
  );
  assert.equal(w.calls.length, 1);
});
test("existing duplicates are reported rather than silently choosing an account", async () => {
  const w = world([{ id: "paid-learner" }, { id: "empty-duplicate" }]);
  await assert.rejects(
    ensureSignupLearner(w.client, "+919999900002"),
    /More than one learner/,
  );
  assert.equal(w.calls.length, 1);
});
test("creation failures are surfaced before attempting auth signup", async () => {
  const w = world([], { insertError: true });
  await assert.rejects(
    ensureSignupLearner(w.client, "+919999900002"),
    /Unable to prepare/,
  );
});

test("admin creation also rejects a learner already stored with +91", async () => {
  const source = readFileSync("supabase/functions/create-learner-and-enrollment/index.ts", "utf8");
  const start = source.indexOf("  const { data: existingLearner, error: checkError }");
  const end = source.indexOf("  // Create learner entry", start);
  assert.ok(start >= 0 && end > start);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const checkExisting = new AsyncFunction("supabase", "phone", source.slice(start, end));
  const w = world([{ id: "existing-plus91-learner" }]);
  await assert.rejects(checkExisting(w.client, "9999900002"), /Learner already registered/);
  assert.equal(w.calls.length, 1);
});
