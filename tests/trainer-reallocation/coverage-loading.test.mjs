/* eslint-env es2020 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  setImmediate as nextTurn,
  setTimeout as wait,
} from "node:timers/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../../src/lib/trainer-reallocation/coverage-loader.ts",
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  plugins: [
    {
      name: "isolated-coverage-transport",
      setup(build) {
        build.onResolve({ filter: /^\.\/client$/ }, () => ({
          path: "client",
          namespace: "mock",
        }));
        build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
          contents:
            "export const trainerRequest=(...args)=>globalThis.__coverageTransport(...args);",
          loader: "js",
        }));
      },
    },
  ],
});
const { fetchCoverage } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const data = (id) => ({
  instructor: { id_instructor: id },
  learners: [],
  cases: [],
  history: [],
});
const response = (body) => ({
  results: body.instructorIds.map((id) => ({
    instructorId: id,
    data: data(id),
  })),
});

test("143 instructors use 12 bounded HTTP batches, preserving every instructor identity", async () => {
  const calls = [];
  let active = 0,
    peak = 0;
  globalThis.__coverageTransport = async (body) => {
    calls.push(body);
    active++;
    peak = Math.max(peak, active);
    await nextTurn();
    active--;
    return response(body);
  };
  const ids = Array.from({ length: 143 }, (_, i) => `instructor-${i}`);
  const results = await Promise.all(ids.map((id) => fetchCoverage(id)));
  assert.equal(calls.length, 12);
  assert.equal(peak, 2);
  assert.ok(
    calls.every(
      (body) =>
        body.action === "affectedBatch" && body.instructorIds.length <= 12,
    ),
  );
  assert.deepEqual(
    results.map((result) => result.instructor.id_instructor),
    ids,
  );
});

test("polls firing in separate timer tasks still share the HTTP batch", async () => {
  const calls = [];
  globalThis.__coverageTransport = async (body) => {
    calls.push(body);
    return response(body);
  };
  const pending = [fetchCoverage("a")];
  await wait(1);
  pending.push(fetchCoverage("b"));
  await wait(1);
  pending.push(fetchCoverage("c"));
  await Promise.all(pending);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].instructorIds, ["a", "b", "c"]);
});

test("out-of-order responses are joined by instructor identity, not response position", async () => {
  globalThis.__coverageTransport = async (body) => ({
    results: response(body).results.reverse(),
  });
  const results = await Promise.all([fetchCoverage("a"), fetchCoverage("b")]);
  assert.deepEqual(results, [data("a"), data("b")]);
});

test("a failed member does not discard healthy members; retry reads only the failed instructor", async () => {
  const calls = [];
  globalThis.__coverageTransport = async (body) => {
    calls.push(body);
    return {
      results: body.instructorIds.map((id) =>
        id === "bad"
          ? { instructorId: id, error: "Coverage temporarily unavailable" }
          : { instructorId: id, data: data(id) },
      ),
    };
  };
  const [good, bad] = await Promise.allSettled([
    fetchCoverage("good"),
    fetchCoverage("bad"),
  ]);
  assert.equal(good.status, "fulfilled");
  assert.equal(bad.status, "rejected");
  assert.match(bad.reason.message, /temporarily unavailable/);
  globalThis.__coverageTransport = async (body) => {
    calls.push(body);
    return response(body);
  };
  assert.deepEqual(await fetchCoverage("bad"), data("bad"));
  assert.deepEqual(
    calls.map((body) => body.instructorIds),
    [["good", "bad"], ["bad"]],
  );
});

for (const result of [[], [{ instructorId: "a", data: data("wrong") }]])
  test(`missing or misidentified responses fail closed: ${JSON.stringify(result)}`, async () => {
    globalThis.__coverageTransport = async () => ({ results: result });
    await assert.rejects(fetchCoverage("a"), /could not be loaded/);
  });

test("already-aborted and queued-aborted members never reach the endpoint", async () => {
  const calls = [];
  globalThis.__coverageTransport = async (body) => {
    calls.push(body);
    return response(body);
  };
  const first = new AbortController();
  first.abort();
  await assert.rejects(fetchCoverage("closed", first.signal), {
    name: "AbortError",
  });
  const second = new AbortController();
  const waiting = fetchCoverage("waiting", second.signal);
  const rejected = assert.rejects(waiting, { name: "AbortError" });
  second.abort();
  await rejected;
  await wait(15);
  assert.equal(calls.length, 0);
});

test("cancelling one member does not abort the other instructors sharing its request", async () => {
  let release, signal;
  globalThis.__coverageTransport = (body, value) => {
    signal = value;
    return new Promise((resolve) => {
      release = () => resolve(response(body));
    });
  };
  const controller = new AbortController();
  const closed = fetchCoverage("closed", controller.signal);
  const healthy = fetchCoverage("healthy");
  const rejected = assert.rejects(closed, { name: "AbortError" });
  await wait(15);
  controller.abort();
  await rejected;
  assert.equal(signal.aborted, false);
  release();
  assert.deepEqual(await healthy, data("healthy"));
});

test("duplicate observers share one instructor identity within the HTTP batch", async () => {
  globalThis.__coverageTransport = async (body) => {
    assert.deepEqual(body.instructorIds, ["same"]);
    return response(body);
  };
  assert.deepEqual(
    await Promise.all([fetchCoverage("same"), fetchCoverage("same")]),
    [data("same"), data("same")],
  );
});

test("closing every batch owner aborts its shared request and frees the network slot", async () => {
  let signal;
  globalThis.__coverageTransport = (_body, value) => {
    signal = value;
    return new Promise((_resolve, reject) =>
      value.addEventListener(
        "abort",
        () => reject(new DOMException("View closed", "AbortError")),
        { once: true },
      ),
    );
  };
  const a = new AbortController(),
    b = new AbortController();
  const first = assert.rejects(fetchCoverage("a", a.signal), {
    name: "AbortError",
  });
  const second = assert.rejects(fetchCoverage("b", b.signal), {
    name: "AbortError",
  });
  await wait(15);
  a.abort();
  assert.equal(signal.aborted, false);
  b.abort();
  await Promise.all([first, second]);
  assert.equal(signal.aborted, true);
  globalThis.__coverageTransport = async (body) => response(body);
  assert.deepEqual(await fetchCoverage("next"), data("next"));
});

test("a failed batch releases its network slot and later discovery still succeeds", async () => {
  globalThis.__coverageTransport = async () => {
    throw Error("Worker unavailable");
  };
  await assert.rejects(fetchCoverage("a"), /Worker unavailable/);
  globalThis.__coverageTransport = async (body) => response(body);
  assert.deepEqual(await fetchCoverage("next"), data("next"));
});
