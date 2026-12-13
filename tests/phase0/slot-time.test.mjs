// Offline only: node --test tests/phase0/slot-time.test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(
      new URL("../../src/lib/scheduling/slot-time.ts", import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const { slotHasPassed } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);
// 2026-11-14 11:20 IST == 05:50 UTC
const NOW = Date.parse("2026-11-14T05:50:00Z");

test("a slot earlier today (IST) has passed; a later one has not", () => {
  assert.equal(slotHasPassed("2026-11-14", "07:00:00", NOW), true);
  assert.equal(slotHasPassed("2026-11-14", "11:00", NOW), true);
  assert.equal(
    slotHasPassed("2026-11-14", "11:20:00", NOW),
    true,
    "starting right now counts as started (database uses <= now)",
  );
  assert.equal(slotHasPassed("2026-11-14", "11:30:00", NOW), false);
  assert.equal(slotHasPassed("2026-11-14", "20:00:00", NOW), false);
});

test("whole days before and after", () => {
  assert.equal(slotHasPassed("2026-11-13", "23:30:00", NOW), true);
  assert.equal(slotHasPassed("2026-11-15", "00:00:00", NOW), false);
});

test("India time is used, not the viewer's time zone", () => {
  // 11:20 IST. In UTC the clock reads 05:50, so a naive 06:00 comparison would call 06:00 IST 'future'.
  assert.equal(slotHasPassed("2026-11-14", "06:00:00", NOW), true);
  // 22:00 IST is still later than now even though 22:00 < now would be false in any zone ahead of IST.
  assert.equal(slotHasPassed("2026-11-14", "22:00:00", NOW), false);
});

test("missing or malformed input never claims the slot has passed", () => {
  assert.equal(slotHasPassed(undefined, "07:00:00", NOW), false);
  assert.equal(slotHasPassed("2026-11-14", null, NOW), false);
  assert.equal(slotHasPassed("not-a-date", "07:00:00", NOW), false);
  assert.equal(slotHasPassed("", "", NOW), false);
});
