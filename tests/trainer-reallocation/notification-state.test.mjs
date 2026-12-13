// Offline only: node --test tests/trainer-reallocation/notification-state.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";

const bundle = await bundleRules();
const {
  describeNotificationOutcome,
  normalizeNotificationState,
  normalizeNotificationStates,
  notificationButtonState,
  overallNotificationStatus,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle).toString("base64")}`
);
const states = (learner, instructor) => ({ learner, instructor });

test("recipient states normalise to pending | sending | sent | failed (legacy skipped is pending)", () => {
  for (const value of ["sent", "sending", "failed", "pending"])
    assert.equal(normalizeNotificationState(value), value);
  for (const value of ["skipped", "", null, undefined, 3, "SENT", "delivered"])
    assert.equal(normalizeNotificationState(value), "pending");
  assert.deepEqual(
    normalizeNotificationStates(null),
    states("pending", "pending"),
  );
  assert.deepEqual(
    normalizeNotificationStates({
      learner: "sent",
      instructor: "skipped",
      extra: "sent",
    }),
    states("sent", "pending"),
  );
});

for (const [learner, instructor, overall] of [
  ["pending", "pending", "pending"],
  ["sending", "sending", "pending"],
  ["sending", "failed", "pending"],
  ["pending", "failed", "pending"],
  ["failed", "pending", "pending"],
  ["failed", "failed", "failed"],
  ["sent", "pending", "partially_sent"],
  ["sent", "failed", "partially_sent"],
  ["sent", "sending", "partially_sent"],
  ["pending", "sent", "partially_sent"],
  ["failed", "sent", "partially_sent"],
  ["sent", "sent", "sent"],
])
  test(`overall status: learner ${learner} + instructor ${instructor} = ${overall}`, () =>
    assert.equal(
      overallNotificationStatus(states(learner, instructor)),
      overall,
    ));

for (const [learner, instructor, kind, label, enabled] of [
  ["pending", "pending", "send", "Send Notification", true],
  ["failed", "failed", "retry", "Retry failed notifications", true],
  ["pending", "failed", "retry", "Retry failed notifications", true],
  ["sent", "pending", "retry", "Retry pending/failed notification", true],
  ["sent", "failed", "retry", "Retry pending/failed notification", true],
  ["failed", "sent", "retry", "Retry pending/failed notification", true],
  ["sent", "sent", "sent", "Sent", false],
  ["sending", "pending", "sending", "Sending…", false],
  ["sent", "sending", "sending", "Sending…", false],
])
  test(`button: ${learner}/${instructor} -> ${label} (${enabled ? "enabled" : "disabled"})`, () => {
    const button = notificationButtonState(states(learner, instructor), false);
    assert.equal(button.kind, kind);
    assert.equal(button.label, label);
    assert.equal(button.enabled, enabled);
    assert.equal(button.loading, kind === "sending");
  });

test("a request in flight always shows the loading, disabled state, whatever the stored state", () => {
  for (const [a, b] of [
    ["pending", "pending"],
    ["sent", "pending"],
    ["failed", "failed"],
    ["sent", "sent"],
  ]) {
    const button = notificationButtonState(states(a, b), true);
    assert.deepEqual(
      [button.kind, button.enabled, button.loading],
      ["sending", false, true],
    );
  }
});

test("the button object always exists: Sent is a visible disabled state, never absent", () => {
  const sent = notificationButtonState(states("sent", "sent"), false);
  assert.ok(sent.label.length > 0);
  assert.equal(sent.enabled, false);
});

test("operator feedback describes exactly what this request did", () => {
  assert.deepEqual(
    describeNotificationOutcome(states("sent", "sent"), [
      "learner",
      "instructor",
    ]),
    {
      tone: "success",
      message:
        "Notifications sent to the learner and the replacement instructor.",
    },
  );
  assert.equal(
    describeNotificationOutcome(states("sent", "sent"), []).tone,
    "info",
  );
  assert.match(
    describeNotificationOutcome(states("sent", "failed"), [
      "learner",
      "instructor",
    ]).message,
    /Replacement instructor: delivery failed\. Learner: sent\. Retry sends only the failed notification\./,
  );
  assert.match(
    describeNotificationOutcome(states("failed", "failed"), [
      "learner",
      "instructor",
    ]).message,
    /Learner and Replacement instructor: delivery failed\. Retry sends only the failed notifications\./,
  );
  assert.equal(
    describeNotificationOutcome(states("sending", "pending"), []).tone,
    "info",
  );
  assert.equal(
    describeNotificationOutcome(states("failed", "failed"), [
      "learner",
      "instructor",
    ]).tone,
    "error",
  );
});

test("stalled is a valid recipient state that is not final: it counts as not yet sent", () => {
  assert.equal(normalizeNotificationState("stalled"), "stalled");
  assert.deepEqual(
    normalizeNotificationStates({ learner: "stalled", instructor: "sent" }),
    states("stalled", "sent"),
  );
  assert.equal(
    overallNotificationStatus(states("stalled", "stalled")),
    "pending",
  );
  assert.equal(
    overallNotificationStatus(states("stalled", "failed")),
    "pending",
  );
  assert.equal(
    overallNotificationStatus(states("stalled", "sent")),
    "partially_sent",
  );
});

for (const [learner, instructor] of [
  ["stalled", "stalled"],
  ["stalled", "pending"],
  ["stalled", "failed"],
  ["stalled", "sent"],
  ["sent", "stalled"],
  ["failed", "stalled"],
])
  test(`stalled recovery: ${learner}/${instructor} keeps an enabled retry button`, () => {
    const button = notificationButtonState(states(learner, instructor), false);
    assert.deepEqual(
      [button.kind, button.label, button.enabled, button.loading],
      ["retry", "Retry stalled notification", true, false],
    );
  });

test("a fresh Sending claim still disables the button even next to a stalled one; an in-flight request always does", () => {
  for (const [a, b] of [
    ["sending", "stalled"],
    ["stalled", "sending"],
    ["sending", "sending"],
  ]) {
    const button = notificationButtonState(states(a, b), false);
    assert.deepEqual(
      [button.kind, button.enabled, button.loading],
      ["sending", false, true],
    );
  }
  const inFlight = notificationButtonState(states("stalled", "stalled"), true);
  assert.deepEqual([inFlight.kind, inFlight.enabled], ["sending", false]);
});

test("Sent is never retryable, and a Sent recipient next to a stalled one does not change that rule", () => {
  const done = notificationButtonState(states("sent", "sent"), false);
  assert.deepEqual([done.kind, done.enabled], ["sent", false]);
  assert.equal(
    overallNotificationStatus(states("sent", "stalled")),
    "partially_sent",
  );
});

test("feedback explains unconfirmed, reconciled and stalled outcomes without implying a resend", () => {
  const unconfirmed = describeNotificationOutcome(
    states("sending", "pending"),
    ["learner"],
    {
      unconfirmed: ["learner"],
    },
  );
  assert.equal(unconfirmed.tone, "info");
  assert.match(
    unconfirmed.message,
    /Learner: delivery is not confirmed yet\. It stays Sending/,
  );
  assert.match(unconfirmed.message, /will not be resent/);
  const reconciled = describeNotificationOutcome(states("sent", "sent"), [], {
    reconciled: ["learner", "instructor"],
  });
  assert.equal(reconciled.tone, "success");
  assert.match(
    reconciled.message,
    /already confirmed in the notification log, so it was not sent again/,
  );
  const stalled = describeNotificationOutcome(states("stalled", "sent"), []);
  assert.equal(stalled.tone, "error");
  assert.match(stalled.message, /still stalled/);
  // Unchanged behaviour without extras.
  assert.equal(
    describeNotificationOutcome(states("sent", "sent"), []).message,
    "Already sent. Nothing was sent again.",
  );
});
