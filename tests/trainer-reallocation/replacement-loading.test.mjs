/* eslint-env es2020 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../../src/components/instructor-zones/useTrainerCoverage.ts",
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "isolated-search-scheduler",
      setup(build) {
        build.onResolve(
          {
            filter:
              /^(react|@tanstack\/react-query|@\/lib\/trainer-reallocation\/(client|coverage-loader))$/,
          },
          ({ path }) => ({ path, namespace: "mock" }),
        );
        build.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
          loader: "js",
          contents: path.endsWith("/client")
            ? "export const trainerRequest=(...args)=>globalThis.__replacementTransport(...args);"
            : path.endsWith("/coverage-loader")
              ? "export const fetchCoverage=()=>{throw Error('Unexpected discovery');};"
              : "export const useMemo=()=>{throw Error('Unexpected render');}; export const useQueries=useMemo;",
        }));
      },
    },
  ],
});
const { replacementQueryOptions, prioritizeReplacementSearch } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const search = (id, signal = new AbortController().signal) =>
  replacementQueryOptions(id).queryFn({ signal });

test("selected class moves to the front of the existing search queue without duplicating its request", async () => {
  const calls = [],
    releases = new Map();
  globalThis.__replacementTransport = (body) => {
    calls.push(body.scheduleId);
    return new Promise((resolve) =>
      releases.set(body.scheduleId, () => resolve({ candidates: [] })),
    );
  };
  const pending = Array.from({ length: 10 }, (_, i) => search(i + 1));
  await nextTurn();
  assert.deepEqual(calls, [1, 2, 3, 4]);
  prioritizeReplacementSearch(10);
  releases.get(1)();
  await nextTurn();
  assert.deepEqual(calls, [1, 2, 3, 4, 10]);
  releases.get(2)();
  releases.get(3)();
  releases.get(4)();
  releases.get(10)();
  await nextTurn();
  for (const id of [5, 6, 7, 8]) releases.get(id)();
  await nextTurn();
  releases.get(9)();
  await Promise.all(pending);
  assert.equal(new Set(calls).size, 10);
  assert.equal(calls.length, 10);
});

test("cancelled queued classes are removed immediately and cannot delay later searches", async () => {
  const calls = [],
    releases = [];
  globalThis.__replacementTransport = (body) => {
    calls.push(body.scheduleId);
    return new Promise((resolve) =>
      releases.push(() => resolve({ candidates: [] })),
    );
  };
  const active = [1, 2, 3, 4].map((id) => search(id));
  const controller = new AbortController();
  const queued = search(5, controller.signal);
  const rejected = assert.rejects(queued, { name: "AbortError" });
  controller.abort();
  await rejected;
  await nextTurn();
  for (const release of releases) release();
  await Promise.all(active);
  assert.deepEqual(calls, [1, 2, 3, 4]);
});
