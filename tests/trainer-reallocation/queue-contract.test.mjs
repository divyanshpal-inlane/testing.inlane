// node --test tests/trainer-reallocation/queue-contract.test.mjs
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, now } from "./fixtures.mjs";

const rules = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const read = (path) => readFileSync(path, "utf8");

test("shared learner controls expose exactly the four supported lists", () => {
  const panel = read(
    "src/components/instructor-zones/TrainerReallocationPanel.tsx",
  );
  const views = panel.slice(
    panel.indexOf("export const TRAINER_LEARNER_VIEWS = ["),
    panel.indexOf("] as const;"),
  );
  assert.deepEqual(
    [...views.matchAll(/value: "([^"]+)"/g)].map((m) => m[1]),
    ["affected", "pending", "reallocated", "no_replacement"],
  );
});

test("discovery and queue rows do not produce a separate learner-risk projection", () => {
  const c = context();
  const affected = rules.affectedLearners(
    {
      instructor: c.instructors[0],
      learners: [c.learner],
      schedules: c.schedules,
      leaves: [],
      history: [],
    },
    now,
  );
  assert.equal(affected.learners.length, 1);
  assert.equal("stuck" in affected, false);
  const [row] = rules.coverageQueueRows([affected]);
  assert.equal("stuck" in row, false);
  assert.equal(
    affected.learners[0].reallocationStatus,
    "Reallocation Required",
  );
  for (const name of [
    "isStuckCase",
    "isStuckLearner",
    "canonicalStuckLearnerIds",
  ])
    assert.equal(name in rules, false, name);
});

test("original migrations define no removed learner-risk functions, settings, triggers or seed data", () => {
  const dir = "supabase/migrations/";
  for (const name of readdirSync(dir).filter((name) => name.endsWith(".sql")))
    assert.doesNotMatch(
      read(dir + name),
      /trainer_coverage_stuck|stuck_risk_window_hours|stuck_no_class_threshold_days|'stuck'/i,
      name,
    );
  const policy = read(dir + "20261021140000_phase1_stuck_and_sla.sql");
  assert.match(policy, /reschedule_search_window_days/);
  assert.match(policy, /repeated_reschedule_trigger/);
  assert.match(policy, /trainer_caused_miss_trigger/);
  assert.doesNotMatch(policy, /DROP FUNCTION|CREATE.*TRIGGER|DELETE FROM/i);
});
