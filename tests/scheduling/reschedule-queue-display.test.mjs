import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(
  new URL("../../src/lib/scheduling-requests.ts", import.meta.url),
  "utf8",
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const module = { exports: {} };
new Function("exports", outputText)(module.exports);
const { uniqueRescheduleQueueRequests } = module.exports;
const row = (id, learner_id, lesson_ids, extra = {}) => ({
  id,
  learner_id,
  lesson_ids,
  type: "reschedule",
  status: "pending",
  created_at: null,
  ...extra,
});

test("identical pending sets show once across pages, keeping newest input without mutation", () => {
  const rows = [
    row("newest", "learner", ["b", "a"]),
    row("older", "learner", ["a", "b", "a"]),
  ];
  const before = structuredClone(rows);
  assert.deepEqual(uniqueRescheduleQueueRequests(rows), [rows[0]]);
  assert.deepEqual(rows, before);
});

test("different learners, distinct sets and partially overlapping batches remain separate", () => {
  const rows = [
    row("a", "one", ["a"]),
    row("b", "two", ["a"]),
    row("c", "one", ["b"]),
    row("d", "one", ["a", "b"]),
  ];
  assert.deepEqual(uniqueRescheduleQueueRequests(rows), rows);
});

test("other request types, terminal rows and empty lesson sets are never collapsed", () => {
  for (const extra of [{ type: "new" }, { status: "completed" }]) {
    const rows = [row("a", "one", ["a"], extra), row("b", "one", ["a"], extra)];
    assert.deepEqual(uniqueRescheduleQueueRequests(rows), rows);
  }
  const empty = [row("a", "one", []), row("b", "one", [])];
  assert.deepEqual(uniqueRescheduleQueueRequests(empty), empty);
});
