// Offline only: node --test tests/scheduling/change-reason-order.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
const source = readFileSync(
  new URL(
    "../../src/components/scheduling/ScheduleChangeReason.tsx",
    import.meta.url,
  ),
  "utf8",
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    target: ts.ScriptTarget.ES2022,
  },
});
// Match the catalog's alphabetical display_name order. Freezing also checks
// that rendering does not reorder TanStack Query's shared cached array.
const catalog = Object.freeze(
  [
    {
      code: "learner_requested_reschedule",
      display_name: "Learner request",
      category: "reassignment",
    },
    {
      code: "ops_reschedule",
      display_name: "Operational reschedule",
      category: "reschedule",
    },
    {
      code: "reschedule_other",
      display_name: "Other",
      category: "reassignment",
    },
    {
      code: "payment_operational_hold",
      display_name: "Payment or operational hold",
      category: "reassignment",
    },
    {
      code: "stale_unstarted_class",
      display_name: "Scheduled class ended without a recorded start",
      category: "system",
    },
    {
      code: "trainer_unavailable",
      display_name: "Trainer unavailable",
      category: "reassignment",
    },
  ].map(Object.freeze),
);

function optionCodes(reassignment, data = catalog) {
  const exports = {};
  new Function("require", "exports", outputText)((name) => {
    if (name === "@tanstack/react-query")
      return { useQuery: () => ({ data, isLoading: false, error: null }) };
    if (name === "@/lib/supabaseClient")
      return {
        supabase: new Proxy(
          {},
          {
            get() {
              throw new Error("No database access allowed");
            },
          },
        ),
      };
    return require(name);
  }, exports);
  const html = renderToStaticMarkup(
    createElement(exports.ScheduleChangeReason, {
      value: { reasonCode: "", responsibleParty: "unknown" },
      onChange() {},
      reassignment,
    }),
  );
  const select = html.match(
    /<select[^>]*aria-label="Change reason"[^>]*>(.*?)<\/select>/s,
  );
  assert.ok(select);
  return [...select[1].matchAll(/<option[^>]*value="([^"]*)"/g)].map(
    (match) => match[1],
  );
}

test("reschedule and 10th lesson reasons put Other last without dropping existing reasons", () => {
  assert.deepEqual(optionCodes(false), [
    "",
    "learner_requested_reschedule",
    "ops_reschedule",
    "payment_operational_hold",
    "trainer_unavailable",
    "reschedule_other",
  ]);
});

test("Trainer Reallocation puts Other last and retains its category filter", () => {
  assert.deepEqual(optionCodes(true), [
    "",
    "learner_requested_reschedule",
    "payment_operational_hold",
    "trainer_unavailable",
    "reschedule_other",
  ]);
  assert.equal(catalog[2].code, "reschedule_other");
});

test("an unavailable catalog does not manufacture Other or other reasons", () => {
  assert.deepEqual(optionCodes(false, null), [""]);
  assert.deepEqual(optionCodes(true, []), [""]);
});
