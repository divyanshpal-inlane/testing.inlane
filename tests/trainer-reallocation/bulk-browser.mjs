// Shared actual-component browser bundle. HTTP, auth and backend are supplied
// explicitly by each test; either synthetic JS or the network=none real DB/API.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
export async function bulkBrowserBundle() {
  const output = await build({
    entryPoints: ["tests/trainer-reallocation/bulk-harness.tsx"],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": path.resolve("src") },
    resolveExtensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"],
    define: { "process.env.NODE_ENV": '"test"', "import.meta.env": "{}" },
    plugins: [
      {
        name: "only-explicit-local-io",
        setup(api) {
          api.onResolve({ filter: /supabaseClient$/ }, () => ({
            path: "client",
            namespace: "bulk",
          }));
          api.onResolve({ filter: /auth-context$/ }, () => ({
            path: "auth",
            namespace: "bulk",
          }));
          api.onResolve({ filter: /queries\/adminPermissions$/ }, () => ({
            path: "permissions",
            namespace: "bulk",
          }));
          api.onResolve({ filter: /queries\/userManagement$/ }, () => ({
            path: "member",
            namespace: "bulk",
          }));
          api.onLoad({ filter: /.*/, namespace: "bulk" }, ({ path: name }) => ({
            contents:
              name === "client"
                ? `export const supabase={functions:{invoke:async(_name,{body})=>{const result=await window.__bulkAPI(body);return result.status>=400?{error:{context:new Response(JSON.stringify(result.body),{status:result.status})}}:{data:result.body};}}};`
                : name === "auth"
                  ? "export const useAuth=()=>({user:window.__bulkState.user});"
                  : name === "permissions"
                    ? "export const useHasPermission=(key)=>({hasPermission:window.__bulkState.permissions.includes(key),isSuperAdmin:window.__bulkState.superAdmin,isLoading:false});export const useCurrentAdmin=()=>({data:null,isLoading:false});"
                    : "export const useCurrentUser=()=>({data:null,isLoading:false});",
          }));
        },
      },
    ],
  });
  return output.outputFiles[0].text;
}
export function bulkFixtureCss() {
  // Same essential Dialog/flex/scroll geometry as Tailwind. Real-map tests also
  // exercise the production CSS bundle. No external fonts/scripts/stylesheets.
  return `<style>*,*:before,*:after{box-sizing:border-box}body{margin:0;font:14px Arial}button,select,input,textarea{font:inherit}button{padding:6px;margin:3px}button:disabled{opacity:.5}textarea{width:100%;min-height:50px}select{max-width:100%}[role=dialog]{position:fixed;top:5vh;left:5vw;width:90vw;height:90vh;max-height:90vh;display:flex;flex-direction:column;background:white;border:1px solid #ccc;padding:16px;overflow:hidden}[role=dialog]>header,[role=dialog]>footer,[role=dialog]>div.shrink-0{flex-shrink:0}[aria-label="Bulk reallocation rows"]{min-height:0;flex:1;overflow-y:scroll}[data-testid=bulk-row]{border:1px solid #ccc;padding:12px;margin:8px 0}[data-testid=bulk-review]>div{padding:8px;border:1px solid #ccc}p{margin:6px 0}h2,h3{margin:6px 0}label{display:block}fieldset{border:0;padding:0;min-width:0}[data-radix-popper-content-wrapper]{z-index:100}</style>`;
}
export const componentSource = () =>
  readFileSync(
    "src/components/instructor-zones/BulkReallocationWorkspace.tsx",
    "utf8",
  );
