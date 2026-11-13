/* eslint-env es2020 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
  entryPoints: [
    fileURLToPath(new URL("../../src/queries/preferences.ts", import.meta.url)),
  ],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "isolated-preference-cache",
      setup(build) {
        build.onResolve({ filter: /^@tanstack\/react-query$/ }, () => ({
          path: "query",
          namespace: "test",
        }));
        build.onResolve({ filter: /^@\/lib\/supabaseClient$/ }, () => ({
          path: "supabase",
          namespace: "test",
        }));
        build.onLoad({ filter: /.*/, namespace: "test" }, ({ path }) => ({
          loader: "js",
          contents:
            path === "query"
              ? `export const useMutation=o=>{globalThis.__preferenceMutation=o;return {};};
                 export const useQueryClient=()=>globalThis.__preferenceQueryClient;
                 export const useQuery=()=>{},useInfiniteQuery=()=>{},skipToken=Symbol();`
              : `export const supabase={from(){throw Error("No database access allowed");}};`,
        }));
      },
    },
  ],
});
const { useUpdatePreference } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("saving learner choices clears old replacement recommendations before active searches recheck", async () => {
  const calls = [];
  globalThis.__preferenceQueryClient = {
    invalidateQueries: (options) => {
      calls.push({ action: "invalidate", ...options });
      return Promise.resolve();
    },
    resetQueries: (options) => {
      calls.push({ action: "reset", ...options });
      return Promise.resolve();
    },
  };
  useUpdatePreference();
  await globalThis.__preferenceMutation.onSuccess(null, {
    learnerId: "learner",
  });
  assert.deepEqual(calls, [
    { action: "invalidate", queryKey: ["schedulePreferences", "learner"] },
    { action: "reset", queryKey: ["trainer-replacements"] },
  ]);
});
