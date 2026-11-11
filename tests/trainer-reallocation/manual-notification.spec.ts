import { expect, test } from "@playwright/test";

import { mockedMap, oldSlot } from "./coverage-helpers";

// Assigning a class never messages anyone. Operations sends (or retries) the
// two approved WhatsApp messages from the Reallocated list, per record. The
// mocked Edge mirrors the database claim: a recipient already Sent is never
// attempted again, whatever the browser does.
const sends = (requests: Record<string, unknown>[]) =>
  requests.filter((r) => r.action === "sendReassignmentNotifications");
async function openReallocated(
  page: import("@playwright/test").Page,
  options: Parameters<typeof mockedMap>[1] = {},
) {
  const requests = await mockedMap(page, {
    startPage: "schedule",
    getCoverageStage: () => "reallocated",
    ...options,
  });
  await page.getByTestId("global-reallocated").click();
  const pane = page.getByTestId("affected-learner-detail-pane");
  await expect(pane).toBeVisible();
  return { requests, pane };
}

test("every Reallocated record shows an enabled Send Notification button with both statuses Pending", async ({
  page,
}) => {
  const { requests, pane } = await openReallocated(page, { learnerCount: 3 });
  const records = pane.getByTestId("reallocated-record");
  await expect(records).toHaveCount(3);
  await expect(pane.getByTestId("send-notification-button")).toHaveCount(3);
  for (let n = 0; n < 3; n++) {
    const record = records.nth(n);
    const button = record.getByTestId("send-notification-button");
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
    await expect(button).toHaveText("Send Notification");
    await expect(record.getByTestId("record-notification-learner")).toHaveText(
      "Learner: Pending",
    );
    await expect(
      record.getByTestId("record-notification-instructor"),
    ).toHaveText("Replacement instructor: Pending");
    await expect(record.getByTestId("record-notification-overall")).toHaveText(
      "Pending",
    );
    // The rest of the record is intact.
    await expect(
      record.getByTestId("record-previous-instructor"),
    ).toBeVisible();
    await expect(record.getByTestId("reallocated-trainer-name")).toBeVisible();
    await expect(record.getByTestId("record-class")).toBeVisible();
    await expect(record.getByTestId("record-reason")).toBeVisible();
  }
  // Opening the list sends nothing by itself.
  expect(sends(requests)).toEqual([]);
});

test("Send Notification shows a loading state, blocks repeated clicks, then stays visible but disabled as Sent", async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const deliveries: string[] = [];
  const { requests, pane } = await openReallocated(page, {
    notificationGate: () => gate,
    onNotificationDelivery: (id, who) => deliveries.push(`${id}:${who}`),
  });
  const record = pane.getByTestId("reallocated-record");
  const button = record.getByTestId("send-notification-button");
  await button.click();
  await expect(button).toBeDisabled();
  await expect(button).toHaveText("Sending…");
  await expect(button).toHaveAttribute("aria-busy", "true");
  // Repeated clicks while sending cannot start another request.
  await button.click({ force: true, timeout: 500 }).catch(() => undefined);
  await button.dblclick({ force: true, timeout: 500 }).catch(() => undefined);
  await page.waitForTimeout(300);
  expect(sends(requests)).toHaveLength(1);
  release();
  await expect(button).toHaveText("Sent");
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute("data-state", "sent");
  await expect(record.getByTestId("record-notification-learner")).toHaveText(
    "Learner: Sent",
  );
  await expect(record.getByTestId("record-notification-instructor")).toHaveText(
    "Replacement instructor: Sent",
  );
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Sent",
  );
  await expect(
    record.getByTestId("record-notification-feedback"),
  ).toContainText(
    "Notifications sent to the learner and the replacement instructor",
  );
  expect(sends(requests)).toHaveLength(1);
  expect(sends(requests)[0]).toMatchObject({
    action: "sendReassignmentNotifications",
    scheduleId: oldSlot.id,
    eventId: `event-${oldSlot.id}`,
  });
  expect(deliveries).toEqual([
    `${oldSlot.id}:learner`,
    `${oldSlot.id}:instructor`,
  ]);
});

test("notification state persists across a page refresh and a disabled Sent button cannot resend", async ({
  page,
}) => {
  const deliveries: string[] = [];
  const { requests } = await openReallocated(page, {
    onNotificationDelivery: (id, who) => deliveries.push(`${id}:${who}`),
  });
  await page.getByTestId("send-notification-button").click();
  await expect(page.getByTestId("send-notification-button")).toHaveText("Sent");
  await page.reload();
  await page.getByRole("tab", { name: /^Reschedule Requests/ }).click();
  await page.getByTestId("global-reallocated").click();
  const record = page.getByTestId("reallocated-record");
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Sent",
  );
  const button = record.getByTestId("send-notification-button");
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
  await expect(button).toHaveText("Sent");
  await button.click({ force: true, timeout: 500 }).catch(() => undefined);
  expect(sends(requests)).toHaveLength(1);
  expect(deliveries).toHaveLength(2);
});

test("learner succeeds and instructor fails: Partially Sent, retry sends ONLY the instructor and never the learner again", async ({
  page,
}) => {
  let failing: ("learner" | "instructor")[] = ["instructor"];
  const deliveries: string[] = [];
  const { requests, pane } = await openReallocated(page, {
    getNotificationFailures: () => failing,
    onNotificationDelivery: (_id, who) => deliveries.push(who),
  });
  const record = pane.getByTestId("reallocated-record");
  const button = record.getByTestId("send-notification-button");
  await button.click();
  await expect(record.getByTestId("record-notification-learner")).toHaveText(
    "Learner: Sent",
  );
  await expect(record.getByTestId("record-notification-instructor")).toHaveText(
    "Replacement instructor: Failed",
  );
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Partially Sent",
  );
  await expect(button).toBeEnabled();
  await expect(button).toHaveText("Retry pending/failed notification");
  await expect(
    record.getByTestId("record-notification-feedback"),
  ).toContainText("Replacement instructor: delivery failed. Learner: sent");
  expect(deliveries).toEqual(["learner", "instructor"]);
  failing = [];
  await button.click();
  await expect(button).toHaveText("Sent");
  await expect(button).toBeDisabled();
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Sent",
  );
  // The retry delivered only the instructor message.
  expect(deliveries).toEqual(["learner", "instructor", "instructor"]);
  expect(sends(requests)).toHaveLength(2);
});

test("both notifications fail: overall Failed, the button stays enabled and retry attempts both", async ({
  page,
}) => {
  let failing: ("learner" | "instructor")[] = ["learner", "instructor"];
  const deliveries: string[] = [];
  const { pane } = await openReallocated(page, {
    getNotificationFailures: () => failing,
    onNotificationDelivery: (_id, who) => deliveries.push(who),
  });
  const record = pane.getByTestId("reallocated-record");
  const button = record.getByTestId("send-notification-button");
  await button.click();
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Failed",
  );
  await expect(button).toBeEnabled();
  await expect(button).toHaveText("Retry failed notifications");
  await expect(
    record.getByTestId("record-notification-feedback"),
  ).toContainText("Retry sends only the failed notifications");
  failing = [];
  await button.click();
  await expect(button).toHaveText("Sent");
  expect(deliveries).toEqual([
    "learner",
    "instructor",
    "learner",
    "instructor",
  ]);
});

test("a record whose learner was already sent shows Partially Sent and retries only the pending instructor", async ({
  page,
}) => {
  const deliveries: string[] = [];
  const { pane } = await openReallocated(page, {
    initialNotifications: { learner: "sent", instructor: "pending" },
    onNotificationDelivery: (_id, who) => deliveries.push(who),
  });
  const record = pane.getByTestId("reallocated-record");
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Partially Sent",
  );
  const button = record.getByTestId("send-notification-button");
  await expect(button).toHaveText("Retry pending/failed notification");
  await button.click();
  await expect(button).toHaveText("Sent");
  expect(deliveries).toEqual(["instructor"]);
});

test("records that are already fully Sent keep a visible disabled Sent button on every record", async ({
  page,
}) => {
  const { requests, pane } = await openReallocated(page, {
    learnerCount: 2,
    initialNotifications: { learner: "sent", instructor: "sent" },
  });
  const buttons = pane.getByTestId("send-notification-button");
  await expect(buttons).toHaveCount(2);
  for (let n = 0; n < 2; n++) {
    await expect(buttons.nth(n)).toBeVisible();
    await expect(buttons.nth(n)).toBeDisabled();
    await expect(buttons.nth(n)).toHaveText("Sent");
  }
  expect(sends(requests)).toEqual([]);
});

test("a record already being sent by another user shows Sending and a disabled button", async ({
  page,
}) => {
  const { pane } = await openReallocated(page, {
    initialNotifications: { learner: "sending", instructor: "sending" },
  });
  const button = pane.getByTestId("send-notification-button");
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
  await expect(button).toHaveText("Sending…");
  await expect(pane.getByTestId("record-notification-learner")).toHaveText(
    "Learner: Sending",
  );
});

test("sending one record does not change another record's status or button", async ({
  page,
}) => {
  const { requests, pane } = await openReallocated(page, { learnerCount: 2 });
  const records = pane.getByTestId("reallocated-record");
  await records.first().getByTestId("send-notification-button").click();
  await expect(
    records.first().getByTestId("send-notification-button"),
  ).toHaveText("Sent");
  await expect(
    records.nth(1).getByTestId("send-notification-button"),
  ).toHaveText("Send Notification");
  await expect(
    records.nth(1).getByTestId("send-notification-button"),
  ).toBeEnabled();
  expect(sends(requests)).toHaveLength(1);
});

test("a rejected request (e.g. messaging disabled) is explained, changes no status and stays retryable", async ({
  page,
}) => {
  let rejection: string | null =
    "WhatsApp sending is disabled in this environment. Nothing was sent and the notification status is unchanged.";
  const { pane } = await openReallocated(page, {
    getNotificationRejection: () => rejection,
  });
  const record = pane.getByTestId("reallocated-record");
  const button = record.getByTestId("send-notification-button");
  await button.click();
  await expect(
    record.getByTestId("record-notification-feedback"),
  ).toContainText("disabled in this environment");
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Pending",
  );
  await expect(button).toBeEnabled();
  await expect(button).toHaveText("Send Notification");
  rejection = null;
  await button.click();
  await expect(button).toHaveText("Sent");
});

// ---------------------------------------------------------------------------
// Stalled Sending recovery (a worker crashed or hung: no result after 10 minutes)
// ---------------------------------------------------------------------------
test("a stalled Sending record shows a stalled status and an enabled retry button for every such record", async ({
  page,
}) => {
  const { requests, pane } = await openReallocated(page, {
    learnerCount: 2,
    initialNotifications: { learner: "stalled", instructor: "stalled" },
  });
  const records = pane.getByTestId("reallocated-record");
  await expect(records).toHaveCount(2);
  for (let n = 0; n < 2; n++) {
    const record = records.nth(n);
    await expect(record.getByTestId("record-notification-learner")).toHaveText(
      "Learner: Sending stalled — retry available",
    );
    await expect(
      record.getByTestId("record-notification-instructor"),
    ).toHaveText("Replacement instructor: Sending stalled — retry available");
    await expect(record.getByTestId("record-notification-overall")).toHaveText(
      "Pending",
    );
    const button = record.getByTestId("send-notification-button");
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
    await expect(button).toHaveText("Retry stalled notification");
    await expect(button).toHaveAttribute("data-state", "retry");
    // Operations can see when the abandoned claim started.
    await expect(
      record.getByTestId("record-notification-learner"),
    ).toHaveAttribute("title", /Started .*No result after 10 minutes/);
  }
  expect(sends(requests)).toEqual([]);
});

test("retrying a stalled record sends only the stalled recipient and never resends the Sent one", async ({
  page,
}) => {
  const deliveries: string[] = [];
  const { requests, pane } = await openReallocated(page, {
    initialNotifications: { learner: "sent", instructor: "stalled" },
    onNotificationDelivery: (_id, who) => deliveries.push(who),
  });
  const record = pane.getByTestId("reallocated-record");
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Partially Sent",
  );
  const button = record.getByTestId("send-notification-button");
  await expect(button).toHaveText("Retry stalled notification");
  await button.click();
  await expect(button).toHaveText("Sent");
  await expect(button).toBeDisabled();
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Sent",
  );
  expect(deliveries).toEqual(["instructor"]);
  expect(sends(requests)).toHaveLength(1);
});

test("a stalled record whose delivery is already confirmed is closed as Sent and explained, not resent", async ({
  page,
}) => {
  const deliveries: string[] = [];
  const { pane } = await openReallocated(page, {
    initialNotifications: { learner: "stalled", instructor: "stalled" },
    getNotificationReconciled: () => ["learner", "instructor"],
    onNotificationDelivery: (_id, who) => deliveries.push(who),
  });
  const record = pane.getByTestId("reallocated-record");
  await record.getByTestId("send-notification-button").click();
  await expect(record.getByTestId("send-notification-button")).toHaveText(
    "Sent",
  );
  await expect(
    record.getByTestId("record-notification-feedback"),
  ).toContainText("already confirmed in the notification log");
  expect(deliveries).toEqual([]);
});

test("an unconfirmed delivery stays Sending (never Failed) with a disabled button and a clear explanation", async ({
  page,
}) => {
  const { pane } = await openReallocated(page, {
    getNotificationUnconfirmed: () => ["learner"],
  });
  const record = pane.getByTestId("reallocated-record");
  const button = record.getByTestId("send-notification-button");
  await button.click();
  await expect(record.getByTestId("record-notification-learner")).toHaveText(
    "Learner: Sending",
  );
  await expect(record.getByTestId("record-notification-instructor")).toHaveText(
    "Replacement instructor: Sent",
  );
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Partially Sent",
  );
  await expect(button).toBeDisabled();
  await expect(button).toHaveText("Sending…");
  await expect(
    record.getByTestId("record-notification-feedback"),
  ).toContainText("delivery is not confirmed yet");
  await expect(record.getByText("Failed")).toHaveCount(0);
});

test("a fresh Sending record next to a stalled one is not retryable until the fresh claim resolves", async ({
  page,
}) => {
  const { requests, pane } = await openReallocated(page, {
    initialNotifications: { learner: "sending", instructor: "stalled" },
  });
  const button = pane.getByTestId("send-notification-button");
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
  await expect(button).toHaveText("Sending…");
  expect(sends(requests)).toEqual([]);
});
