// Offline only: node --test tests/trainer-reallocation/instructor-details.test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({ entryPoints: [fileURLToPath(new URL("../../src/components/instructor-zones/useReallocationInstructorDetails.ts", import.meta.url))], bundle: true, write: false, platform: "node", format: "esm", plugins: [{ name: "offline-profile", setup(b) {
  b.onResolve({ filter: /^(@tanstack\/react-query|@\/lib\/supabaseClient)$/ }, ({ path }) => ({ path, namespace: "mock" }));
  b.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: path.includes("react-query") ? "export const useQuery=options=>options;" : "export const supabase={from:table=>globalThis.__profileFrom(table)};", loader: "js" }));
} }] });
const { useReallocationInstructorDetails: options, isCurrentReplacementActive } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
const row = { id_instructor: "selected", address: "Registered address", latitude: "12.97", longitude: "77.59", radius: "3", areas: ["Area", null, 7], status: "active", enabled: true, unavailability: [] };
function client(response = { data: row, error: null }) {
  const calls = [];
  globalThis.__profileFrom = table => { const call = { table }; calls.push(call); return { select(v) { call.select=v;return this; }, eq(k,v) { call[k]=v;return this; }, abortSignal(v) { call.signal=v;return this; }, async maybeSingle() { return response; } }; };
  return calls;
}
test("profile lookup reads only the selected canonical ID and is account scoped", async () => {
  const calls = client(); const q=options("admin","selected",true);
  assert.deepEqual(q.queryKey,["trainer-reallocation-instructor-details","admin","selected"]);
  await q.queryFn({ signal:new AbortController().signal }); assert.equal(calls.length,1); assert.equal(calls[0].table,"Instructor");assert.equal(calls[0].id_instructor,"selected");
  assert.notEqual(calls[0].select,"*");assert.ok(calls[0].select.includes("unavailability"));assert.equal(q.placeholderData,undefined);assert.equal(q.retry,false);
});
test("closing detail, missing account and missing candidate disable profile reads",()=>{
  assert.equal(options("admin","selected",false).enabled,false); assert.equal(options(undefined,"selected",true).enabled,false);assert.equal(options("admin",undefined,true).enabled,false);
});
test("display numbers/areas normalize without altering the selected ID or eligibility",async()=>{
  client();const p=await options("admin","selected",true).queryFn({signal:new AbortController().signal});assert.equal(p.id_instructor,"selected");assert.equal(p.latitude,12.97);assert.equal(p.longitude,77.59);assert.equal(p.radius,3);assert.deepEqual(p.areas,["Area"]);assert.deepEqual(row.areas,["Area",null,7]);
});
for(const response of [{data:null,error:null},{data:{...row,id_instructor:"foreign"},error:null},{data:null,error:new Error("Read denied")}])test("missing, foreign or failed instructor detail cannot be shown as selected evidence",async()=>{
  client(response);await assert.rejects(options("admin","selected",true).queryFn({signal:new AbortController().signal}));
});
test("changing the selected instructor/account uses a different cache entry",()=>{
  assert.notDeepEqual(options("admin","selected",true).queryKey,options("admin","other",true).queryKey);assert.notDeepEqual(options("admin","selected",true).queryKey,options("other-admin","selected",true).queryKey);
});
test("caller cancellation reaches the selected profile lookup",async()=>{
  const calls=client();const controller=new AbortController();await options("admin","selected",true).queryFn({signal:controller.signal});controller.abort();assert.equal(calls[0].signal.aborted,true);
});
for(const status of ["on_break","inactive","suspended","offboarded","unknown"])test(`fresh ${status} metadata cannot authorize assignment`,()=>assert.equal(isCurrentReplacementActive({...row,status}),false));
test("active normalization and legacy enabled fallback use the existing policy",()=>{
  assert.equal(isCurrentReplacementActive({...row,status:" Active "}),true);assert.equal(isCurrentReplacementActive({...row,status:null,enabled:true}),true);assert.equal(isCurrentReplacementActive({...row,status:null,enabled:false}),false);assert.equal(isCurrentReplacementActive(undefined),false);
});
