// Run: node --test tests/zone-history.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const path = "../src/lib/sales-dashboard/zone-history-format.ts";
const source = readFileSync(new URL(path, import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const mod = { exports: {} };
vm.runInNewContext(outputText, { module: mod, exports: mod.exports });
const {
  HISTORY_ACTION_LABEL,
  actorRoleLabel,
  describeHistoryEntry,
  entityTypeLabel,
  formatPoint,
  formatRoughChange,
  formatVertexChange,
  isZoneHistoryAction,
} = mod.exports;

const entry = (over = {}) => ({
  id: "h1",
  zoneId: "z1",
  instructorId: "i1",
  entityType: "instructor_polygon",
  serviceAreaId: null,
  serviceAreaName: null,
  serviceAreaKind: null,
  action: "updated",
  actorId: "admin:a1",
  actorName: "Ravi",
  actorRole: "admin",
  source: "Zone Map",
  note: null,
  changedAt: "2026-11-25T10:00:00.000Z",
  vertexCount: null,
  previousVertexCount: null,
  isRough: null,
  previousIsRough: null,
  coordinates: null,
  previousCoordinates: null,
  ...over,
});

test("validates the five audit actions", () => {
  for (const a of ["created", "updated", "promoted", "demoted", "deleted"]) {
    assert.equal(isZoneHistoryAction(a), true, a);
    assert.equal(typeof HISTORY_ACTION_LABEL[a], "string");
  }
  assert.equal(isZoneHistoryAction("renamed"), false);
  assert.equal(isZoneHistoryAction(null), false);
});

test("vertex changes read as before → after", () => {
  assert.equal(formatVertexChange({ previousVertexCount: 6, vertexCount: 8 }), "6 → 8 vertices");
  assert.equal(formatVertexChange({ previousVertexCount: null, vertexCount: 6 }), "6 vertices");
  assert.equal(formatVertexChange({ previousVertexCount: 6, vertexCount: null }), "6 vertices deleted");
  assert.equal(formatVertexChange({ previousVertexCount: 6, vertexCount: 6 }), "6 vertices");
  assert.equal(formatVertexChange({ previousVertexCount: null, vertexCount: null }), "—");
});

test("rough/verified transitions are explicit", () => {
  assert.equal(formatRoughChange({ previousIsRough: true, isRough: false }), "Rough → Verified");
  assert.equal(formatRoughChange({ previousIsRough: false, isRough: true }), "Verified → Rough");
  assert.equal(formatRoughChange({ previousIsRough: true, isRough: true }), "Rough");
  assert.equal(formatRoughChange({ previousIsRough: false, isRough: false }), "Verified");
  assert.equal(formatRoughChange({ previousIsRough: null, isRough: false }), "Verified");
  assert.equal(formatRoughChange({ previousIsRough: null, isRough: null }), "");
});

test("actor roles are human-readable", () => {
  assert.equal(actorRoleLabel("admin"), "Admin");
  assert.equal(actorRoleLabel("user"), "Team member");
  assert.equal(actorRoleLabel("system"), "System");
  assert.equal(actorRoleLabel("unknown"), "Unknown");
  assert.equal(actorRoleLabel("something-else"), "Unknown");
});

test("entity type labels distinguish instructor areas from service areas", () => {
  assert.equal(entityTypeLabel("instructor_polygon"), "Instructor area");
  assert.equal(entityTypeLabel("service_area"), "Service area");
  assert.equal(entityTypeLabel("legacy-unknown"), "Instructor area");
});

test("describeHistoryEntry joins only meaningful parts", () => {
  assert.equal(
    describeHistoryEntry(entry({ previousVertexCount: 6, vertexCount: 8 })),
    "6 → 8 vertices · Instructor area",
  );
  assert.equal(
    describeHistoryEntry(
      entry({
        action: "promoted",
        previousVertexCount: 6,
        vertexCount: 6,
        previousIsRough: true,
        isRough: false,
      }),
    ),
    "6 vertices · Rough → Verified · Instructor area",
  );
  assert.equal(describeHistoryEntry(entry({})), "Instructor area");
  assert.equal(
    describeHistoryEntry(
      entry({
        entityType: "service_area",
        instructorId: null,
        serviceAreaId: "sa1",
        serviceAreaName: "Bengaluru",
        serviceAreaKind: "serviceable",
        previousVertexCount: 285,
        vertexCount: 300,
      }),
    ),
    "285 → 300 vertices · Service area",
  );
});

test("coordinates are formatted to 4 decimals", () => {
  assert.equal(formatPoint({ lat: 12.971599, lng: 77.594562 }), "12.9716, 77.5946");
  assert.equal(formatPoint(null), "");
});
