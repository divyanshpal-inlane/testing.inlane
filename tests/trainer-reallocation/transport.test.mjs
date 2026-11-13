/* eslint-env es2020 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const buildOptions = {
  entryPoints: [
    fileURLToPath(
      new URL("../../src/lib/trainer-reallocation/client.ts", import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  define: { "import.meta.env.VITE_SUPABASE_URL": '"http://127.0.0.1:54321"' },
  plugins: [
    {
      name: "mock-local-transport",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/supabaseClient$/ }, () => ({
          path: "client",
          namespace: "mock",
        }));
        build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
          contents:
            "export const supabase={functions:{invoke:(...args)=>globalThis.__trainerTransport(...args)}};",
          loader: "js",
        }));
      },
    },
  ],
};
const bundle = await build(buildOptions);
const { trainerRequest } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

for (const [url, expected] of [
  ["http://127.0.0.1:54321", true],
  ["http://localhost:54321", true],
  ["http://[::1]:54321", true],
  ["https://csnzgfzxnscumvjefpon.supabase.co", false],
  ["https://localhost.example.com", false],
  ["", false],
]) {
  test(`local database notice is ${expected ? "enabled" : "hidden"} for ${url || "an unset endpoint"}`, async () => {
    const result = await build({
      ...buildOptions,
      define: { "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(url) },
    });
    const client = await import(
      `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
    );
    assert.equal(client.usesLocalTrainerData, expected);
  });
}

test("successful list requests pass their source and cancellation signal to the existing endpoint", async () => {
  globalThis.__trainerTransport = async (name, options) => {
    assert.equal(name, "trainer-reallocation");
    assert.deepEqual(options.body, {
      action: "affected",
      instructorId: "source",
    });
    assert.ok(options.signal instanceof AbortSignal);
    return { data: { learners: [] }, error: null };
  };
  assert.deepEqual(
    await trainerRequest({ action: "affected", instructorId: "source" }),
    { learners: [] },
  );
});
test("a stalled SDK request times out, signals cancellation, and does not block subsequent loads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  globalThis.__trainerTransport = (_name, options) => {
    signal = options.signal;
    return new Promise(() => {});
  };
  const pending = trainerRequest({ action: "affected" });
  const rejected = assert.rejects(pending, /timed out.*Retry/);
  t.mock.timers.tick(20001);
  await rejected;
  assert.equal(signal.aborted, true);
  globalThis.__trainerTransport = async () => ({
    data: { learners: ["loaded"] },
  });
  assert.deepEqual(await trainerRequest({ action: "affected" }), {
    learners: ["loaded"],
  });
});
test("closing a view immediately cancels a stalled request instead of retaining a queue slot", async () => {
  const controller = new AbortController();
  let signal;
  globalThis.__trainerTransport = (_name, options) => {
    signal = options.signal;
    return new Promise(() => {});
  };
  const pending = trainerRequest({ action: "affected" }, controller.signal);
  const rejected = assert.rejects(pending, { name: "AbortError" });
  controller.abort();
  await rejected;
  assert.equal(signal.aborted, true);
});
test("already-closed queued requests never invoke the endpoint", async () => {
  const controller = new AbortController();
  controller.abort();
  globalThis.__trainerTransport = () => {
    throw Error("must not be invoked");
  };
  await assert.rejects(
    trainerRequest({ action: "affected" }, controller.signal),
    { name: "AbortError" },
  );
});
for (const status of [502, 503, 504])
  test(`worker ${status} reports a load failure, not an empty learner list`, async () => {
    globalThis.__trainerTransport = async () => ({
      error: {
        message: "Worker startup failed",
        context: new Response(
          JSON.stringify({ message: "Worker startup failed" }),
          { status },
        ),
      },
    });
    await assert.rejects(
      trainerRequest({ action: "affected" }),
      /Local Edge Function worker is unavailable/,
    );
  });
test("backend permission/setup failures remain visible instead of being converted to empty data", async () => {
  globalThis.__trainerTransport = async () => ({
    error: {
      message: "HTTP error",
      context: new Response(
        JSON.stringify({ error: "Admin/Support access required" }),
        { status: 403 },
      ),
    },
  });
  await assert.rejects(
    trainerRequest({ action: "affected" }),
    /Admin\/Support access required/,
  );
});
