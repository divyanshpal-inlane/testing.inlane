// Run: node --test tests/uuid.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(
  new URL("../src/lib/uuid.ts", import.meta.url),
  "utf8",
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Load uuid() against a controlled `globalThis.crypto` (or none). */
function loadUuid(crypto) {
  const mod = { exports: {} };
  const sandbox = { module: mod, exports: mod.exports };
  if (crypto) sandbox.globalThis = { crypto };
  vm.runInNewContext(outputText, sandbox);
  return mod.exports.uuid;
}

test("uuid: uses crypto.randomUUID when available", () => {
  const calls = { n: 0 };
  const uuid = loadUuid({
    randomUUID() {
      calls.n++;
      return "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    },
  });
  assert.equal(uuid(), "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  assert.equal(calls.n, 1);
});

test("uuid: falls back to getRandomValues and yields a valid v4", () => {
  const uuid = loadUuid({
    getRandomValues(arr) {
      for (let i = 0; i < arr.length; i++) arr[i] = (i * 7 + 3) % 256;
      return arr;
    },
  });
  const id = uuid();
  assert.match(id, UUID_V4);
});

test("uuid: falls back to Math.random with no crypto at all", () => {
  const uuid = loadUuid(null);
  const ids = new Set();
  for (let i = 0; i < 200; i++) {
    const id = uuid();
    assert.match(id, UUID_V4, `bad uuid: ${id}`);
    ids.add(id);
  }
  // 200 random ids should be unique with overwhelming probability.
  assert.equal(ids.size, 200);
});

test("uuid: version and variant nibbles are correct across many samples", () => {
  const uuid = loadUuid(null);
  for (let i = 0; i < 100; i++) {
    const id = uuid();
    assert.equal(id[14], "4", `version nibble wrong in ${id}`);
    assert.ok("89ab".includes(id[19]), `variant nibble wrong in ${id}`);
  }
});
