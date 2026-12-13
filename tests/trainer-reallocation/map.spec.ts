import { expect, test } from "@playwright/test";

import {
  extraContext,
  learner,
  learnerId,
  mockedMap,
  oldSlot,
  replacement,
  ring,
  source,
} from "./coverage-helpers";

for (const hiddenStatus of ["suspended", "offboarded"])
  test(`Instructor Management hides ${hiddenStatus} filters and safely clears its old URL`, async ({
    page,
  }) => {
    await mockedMap(page);
    const calls: { method: string; status: string | null }[] = [];
    await page.route("**/rest/v1/Instructor?**", async (route) => {
      const url = new URL(route.request().url()),
        method = route.request().method();
      calls.push({ method, status: url.searchParams.get("status") });
      if (method === "HEAD")
        return route.fulfill({
          status: 200,
          headers: { "content-range": "*/0" },
          body: "",
        });
      if (method === "GET") return route.fulfill({ json: [] });
      throw Error("Instructor list must stay read-only");
    });
    await page.goto(`/admin/instructors?status=${hiddenStatus}&search=Sample`);
    await expect(
      page.getByRole("heading", { name: "Instructor Management", exact: true }),
    ).toBeVisible();
    for (const label of ["All", "Active", "On Break", "Inactive"])
      await expect(
        page.getByRole("button", { name: label, exact: true }),
      ).toBeVisible();
    for (const label of ["Suspended", "Offboarded"]) {
      await expect(
        page.getByRole("button", { name: label, exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", {
          name: new RegExp(`Load ${label} instructors`),
        }),
      ).toHaveCount(0);
    }
    await expect(
      page.getByRole("button", { name: "All", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(() => new URL(page.url()).searchParams.get("status"))
      .toBe(null);
    await expect(
      page.getByPlaceholder(
        "Search instructors by name, phone, car, or area...",
      ),
    ).toHaveValue("Sample");
    await expect
      .poll(() => calls.filter((c) => c.method === "HEAD").length)
      .toBe(4);
    expect(
      calls.some(
        (c) => c.status === "eq.suspended" || c.status === "eq.offboarded",
      ),
    ).toBe(false);
    await page.getByRole("button", { name: "Active", exact: true }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("status"))
      .toBe("active");
    await expect
      .poll(() =>
        calls.some((c) => c.method === "GET" && c.status === "eq.active"),
      )
      .toBe(true);
  });
test("Zone Map retains layers, selection and polygon editing without coverage queries", async ({
  page,
}) => {
  const requests = await mockedMap(page, { active: true });
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await expect(page.getByTestId("info-card")).toBeVisible();
  for (const name of [
    "Instructor areas",
    "Instructor markers",
    "Show Active instructors",
    "Show Inactive instructors",
  ]) {
    const control = page.getByRole("switch", { name, exact: true });
    await control.click();
    await expect(control).toHaveAttribute("aria-checked", "false");
    await control.click();
    await expect(control).toHaveAttribute("aria-checked", "true");
  }
  await page.getByLabel("Filter instructors").fill("Replacement");
  await expect(
    page.locator('button[title="Zoom to Unavailable"]'),
  ).toBeHidden();
  await page.getByLabel("Filter instructors").fill("");
  await page
    .getByLabel("Edit Unavailable service area", { exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Save area", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByTestId("global-learner-actions")).toHaveCount(0);
  await expect(page.getByTestId("info-card-affected-learners")).toHaveCount(0);
  await expect(page.getByTestId("info-card-bulk-reallocate")).toHaveCount(0);
  expect(
    requests.filter((r) =>
      ["affected", "search", "reschedule"].includes(String(r.action)),
    ),
  ).toHaveLength(0);
});

test("Zone Map keeps main's active-only default and can reveal permitted non-active statuses", async ({
  page,
}) => {
  const onBreak = extraContext(1, "on_break");
  const inactive = extraContext(2, "inactive");
  await mockedMap(page, {
    active: true,
    revealNonActiveMapStatuses: false,
    extraContexts: [onBreak, inactive],
  });
  await expect(
    page.getByRole("switch", { name: "Show Active instructors", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  for (const [label, context] of [
    ["On Break", onBreak],
    ["Inactive", inactive],
  ] as const) {
    const toggle = page.getByRole("switch", {
      name: `Show ${label} instructors`,
      exact: true,
    });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    const row = page.locator(
      `button[title="Zoom to ${context.instructor.name}"]`,
    );
    await expect(row).toHaveCount(0);
    await toggle.click();
    await expect(row).toBeVisible();
    await toggle.click();
    await expect(row).toHaveCount(0);
  }
});

test("Zone Map omits Suspended and Offboarded controls, rows and polygons without deleting their metadata", async ({
  page,
}) => {
  const suspended = extraContext(1, "suspended");
  const offboarded = extraContext(2, "offboarded");
  const requests = await mockedMap(page, {
    extraContexts: [suspended, offboarded],
    unmappedInstructorIds: [offboarded.instructor.id_instructor],
  });
  for (const label of ["Active", "On Break", "Inactive"]) {
    await expect(
      page.getByRole("switch", {
        name: `Show ${label} instructors`,
        exact: true,
      }),
    ).toBeVisible();
  }
  for (const label of ["Suspended", "Offboarded"]) {
    await expect(
      page.getByRole("switch", {
        name: `Show ${label} instructors`,
        exact: true,
      }),
    ).toHaveCount(0);
  }
  await expect(
    page.locator('button[title="Zoom to Global instructor 1"]'),
  ).toHaveCount(0);
  await expect(
    page.getByLabel("Draw Global instructor 2 service area", { exact: true }),
  ).toHaveCount(0);
  for (const status of ["suspended", "offboarded"]) {
    await page
      .getByRole("textbox", { name: "Filter instructors", exact: true })
      .fill(status);
    await expect(
      page.locator('button[title^="Zoom to Global instructor"]'),
    ).toHaveCount(0);
  }
  const snapshot = await page.evaluate(() =>
    (
      window as unknown as {
        __zoneState: () => {
          zones: { instructorId: string }[];
          roster: { instructorId: string }[];
        };
      }
    ).__zoneState(),
  );
  for (const context of [suspended, offboarded]) {
    expect(snapshot.zones.map((z) => z.instructorId)).not.toContain(
      context.instructor.id_instructor,
    );
    expect(snapshot.roster.map((i) => i.instructorId)).toContain(
      context.instructor.id_instructor,
    );
  }
  expect(requests).toHaveLength(0);
});

test("Schedule Management lists active learners even when they have no schedules", async ({
  page,
}) => {
  await mockedMap(page);
  await page.goto("/admin/schedules");
  await page.getByRole("tab", { name: /Active Learners/ }).click();
  await expect(
    page.getByText("Showing 1 of 1 learners", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(learner.name, { exact: true })).toBeVisible();
});

test("Schedule Management shows the active-list SQL error and Retry instead of zero learners", async ({
  page,
}) => {
  const requests = await mockedMap(page, { scheduleLearnersFailure: "once" });
  await page.goto("/admin/schedules");
  await page.getByRole("tab", { name: /Active Learners/ }).click();
  await expect(page.getByRole("alert")).toContainText(
    'column reference "phone" is ambiguous',
  );
  await expect(
    page.getByText("No learners found", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Showing 0 of 0 learners", { exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Retry loading learners" }).click();
  await expect(page.getByText(learner.name, { exact: true })).toBeVisible();
  expect(requests.filter((r) => r.action === "scheduleLearners")).toHaveLength(
    2,
  );
});

test("Schedule Management completed-list failures are also visible", async ({
  page,
}) => {
  await mockedMap(page, { scheduleLearnersFailure: "always" });
  await page.goto("/admin/schedules");
  await page.getByRole("tab", { name: /Completed Learners/ }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Unable to load completed learners.",
  );
  await expect(
    page.getByText("No completed learners found", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Retry loading learners" }),
  ).toBeVisible();
});

test("Make Rough Polygon still flips only is_rough on the existing row, with intercepted writes", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page
    .getByRole("button", { name: "Make Rough Polygon", exact: true })
    .click();
  await expect(
    page.getByText("Polygon demoted", { exact: true }),
  ).toBeVisible();
  expect(requests.filter((r) => r.action === "demotePolygon")).toEqual([
    { action: "demotePolygon", is_rough: true, rowId: "eq.zone-0" },
  ]);
  await expect(
    page.getByRole("button", { name: "Make normal polygon", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("switch", { name: "Show Rough Polygons", exact: true }),
  ).toHaveAttribute("aria-checked", "false");
});

test("trainer search supports source ID and status without changing polygon filters", async ({
  page,
}) => {
  await mockedMap(page);
  await page.getByLabel("Filter instructors", { exact: true }).fill(source);
  await expect(
    page.locator('button[title="Zoom to Unavailable"]'),
  ).toBeVisible();
  await expect(page.locator('button[title="Zoom to Replacement"]')).toHaveCount(
    0,
  );
  await page.getByLabel("Filter instructors", { exact: true }).fill("inactive");
  await expect(
    page.locator('button[title="Zoom to Unavailable"]'),
  ).toBeVisible();
  await page.getByLabel("Filter instructors", { exact: true }).fill("active");
  await expect(
    page.locator('button[title="Zoom to Replacement"]'),
  ).toBeVisible();
  await expect(page.locator('button[title="Zoom to Unavailable"]')).toHaveCount(
    0,
  );
});

test("merged map preserves separate Places behavior for header pin and sidebar filter", async ({
  page,
}) => {
  await mockedMap(page);
  const header = page.getByRole("textbox", {
    name: "Search an address",
    exact: true,
  });
  await expect(header).toHaveAttribute("data-test-places-attached", "true");
  await header.dispatchEvent("test-place-picked");
  await expect(page.getByTestId("pin-matches")).toContainText("Test address");
  await expect(page.getByTestId("location-filter-toggle")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await page.getByTestId("location-filter-toggle").click();
  const filter = page.getByRole("textbox", {
    name: "Search a location",
    exact: true,
  });
  await expect(filter).toHaveAttribute("data-test-places-attached", "true");
  await filter.dispatchEvent("test-place-picked");
  await expect(
    page.getByRole("button", { name: "Clear location filter" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear location filter" }).click();
  await expect(page.getByTestId("location-filter-toggle")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

test("notification history overlay opens in the map header and preserves search, selection and map instance", async ({
  page,
}) => {
  const requests = await mockedMap(page, { active: true });
  const historyReads: Record<string, unknown>[] = [];
  const records = Array.from({ length: 31 }, (_, index) => ({
    id: `history-${index}`,
    learner_id: index % 2 === 0 ? learnerId : null,
    instructor_id: index % 2 === 1 ? replacement : null,
    learner:
      index % 2 === 0 ? { id: learnerId, name: "History learner" } : null,
    instructor:
      index % 2 === 1
        ? { id_instructor: replacement, name: "History trainer" }
        : null,
    message_type:
      index % 2 === 0 ? "REASSIGNMENT_CUSTOMER" : "REASSIGNMENT_TRAINER",
    channel: "whatsapp",
    related_schedule_id: 101,
    schedule: {
      id: 101,
      date: oldSlot.date,
      start_time: oldSlot.start_time,
      end_time: oldSlot.end_time,
    },
    status: ["pending", "sent", "failed"][index % 3],
    created_at: "2030-01-01T10:00:00Z",
    sent_at: index % 3 === 1 ? "2030-01-01T10:01:00Z" : null,
    error_message: index % 3 === 2 ? "Synthetic provider failure" : null,
    provider_ref: index % 3 === 1 ? "synthetic-history-reference" : null,
  }));
  await page.route("**/functions/v1/notification-history", async (route) => {
    expect(route.request().method()).toBe("POST");
    const body = route.request().postDataJSON();
    historyReads.push(body);
    const rows = records.filter(
      (row) =>
        (body.status === "all" || row.status === body.status) &&
        (body.recipient === "all" ||
          (body.recipient === "learner"
            ? row.learner_id
            : row.instructor_id)) &&
        (!body.search ||
          (row.learner?.name ?? row.instructor?.name ?? "").includes(
            body.search,
          )),
    );
    await route.fulfill({
      json: {
        rows: rows.slice(body.page * 25, body.page * 25 + 25),
        page: body.page,
        page_size: 25,
        has_next: rows.length > body.page * 25 + 25,
      },
    });
  });
  const trigger = page.getByRole("button", {
    name: "Notification History",
    exact: true,
  });
  await expect(
    page
      .locator("header")
      .getByRole("button", { name: "Notification History", exact: true }),
  ).toBeVisible();
  expect(historyReads).toHaveLength(0);
  await page
    .getByLabel("Filter instructors", { exact: true })
    .fill("Unavailable");
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page
    .getByLabel("Search an address", { exact: true })
    .fill("12.02, 77.01");
  const originalMap = await page.evaluateHandle(() => window.__coverageMap);
  const addressBox = await page
    .getByLabel("Search an address", { exact: true })
    .boundingBox();
  const buttonBox = await trigger.boundingBox();
  expect(buttonBox!.x).toBeGreaterThanOrEqual(
    addressBox!.x + addressBox!.width,
  );
  await trigger.click();
  const dialog = page.getByRole("dialog", {
    name: "Notification History",
    exact: true,
  });
  await expect(dialog.getByRole("table")).toBeVisible();
  await expect(
    dialog.getByLabel("Notification history viewer", { exact: true }),
  ).toHaveCount(1);
  await expect(dialog.locator("tbody tr")).toHaveCount(25);
  for (const label of [
    "Message type",
    "Recipient",
    "Related class (IST)",
    "Status",
    "Created (IST)",
    "Sent (IST)",
    "Error",
    "Provider reference",
  ])
    await expect(
      dialog.getByRole("columnheader", { name: label, exact: true }),
    ).toBeVisible();
  await expect(
    dialog.getByText("Synthetic provider failure", { exact: true }).first(),
  ).toBeVisible();
  await expect(
    dialog.getByText("synthetic-history-reference", { exact: true }).first(),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await expect(dialog.locator("tbody tr")).toHaveCount(6);
  await dialog.getByLabel("Status", { exact: true }).selectOption("failed");
  await expect(dialog.locator("tbody tr")).toHaveCount(10);
  await dialog
    .getByLabel("Recipient type", { exact: true })
    .selectOption("instructor");
  await expect(dialog.locator("tbody tr")).toHaveCount(5);
  await dialog
    .getByLabel("Learner or instructor name, ID or phone", { exact: true })
    .fill("History trainer");
  await dialog.getByRole("button", { name: "Search", exact: true }).click();
  await expect.poll(() => historyReads.at(-1)?.search).toBe("History trainer");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page).toHaveURL(/\/admin\/instructor-zone-map$/);
  await expect(
    page.getByLabel("Search an address", { exact: true }),
  ).toHaveValue("12.02, 77.01");
  await expect(
    page.getByLabel("Filter instructors", { exact: true }),
  ).toHaveValue("Unavailable");
  await expect(page.getByTestId("info-card")).toContainText("Unavailable");
  expect(
    await page.evaluate(
      (original) => window.__coverageMap === original,
      originalMap,
    ),
  ).toBe(true);
  expect(
    requests.every((r) =>
      ["affected", "affectedBatch"].includes(String(r.action)),
    ),
  ).toBe(true);
  expect(historyReads.every((body) => !Object.hasOwn(body, "action"))).toBe(
    true,
  );
});

test("notification history overlay preserves unsaved polygon points and undo history", async ({
  page,
}) => {
  const requests = await mockedMap(page, { blankInstructor: true });
  await page.route("**/functions/v1/notification-history", (route) =>
    route.fulfill({
      json: { rows: [], page: 0, page_size: 25, has_next: false },
    }),
  );
  await page
    .getByLabel("Draw Hari_Janeesh service area", { exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => typeof window.__coverageMapClick))
    .toBe("function");
  await page.evaluate(() => window.__coverageMapClick?.(12.01, 77.01));
  await expect(page.getByTestId("zone-undo")).toBeEnabled();
  await expect(page.getByTestId("zone-edit-discard")).toBeEnabled();
  await page
    .getByRole("button", { name: "Notification History", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Notification History",
    exact: true,
  });
  await expect(
    dialog.getByText("No notifications match these filters.", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(
    page.getByText("Editing service area — Hari_Janeesh", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("zone-edit-discard")).toBeEnabled();
  await expect(page.getByTestId("zone-undo")).toBeEnabled();
  await page.getByTestId("zone-undo").click();
  await expect(page.getByTestId("zone-undo")).toBeDisabled();
  expect(
    requests.every((r) =>
      ["affected", "affectedBatch", "search"].includes(String(r.action)),
    ),
    JSON.stringify(requests),
  ).toBe(true);
});

test("notification history filters retain rows and keep modal geometry and scroll stable through delayed and empty results", async ({
  page,
}) => {
  await mockedMap(page, { active: true });
  const records = Array.from({ length: 31 }, (_, index) => ({
    id: `stable-history-${index}`,
    learner_id: index === 1 ? null : learnerId,
    instructor_id: index === 1 ? replacement : null,
    learner: index === 1 ? null : { id: learnerId, name: "History learner" },
    instructor:
      index === 1
        ? { id_instructor: replacement, name: "History trainer" }
        : null,
    message_type:
      index === 1 ? "REASSIGNMENT_TRAINER" : "REASSIGNMENT_CUSTOMER",
    channel: "whatsapp",
    related_schedule_id: 101,
    schedule: {
      id: 101,
      date: oldSlot.date,
      start_time: oldSlot.start_time,
      end_time: oldSlot.end_time,
    },
    status: index === 2 ? "failed" : index === 1 ? "sent" : "pending",
    created_at: "2030-01-01T10:00:00Z",
    sent_at: null,
    error_message: index === 2 ? "Synthetic provider failure" : null,
    provider_ref: null,
  }));
  let delay = false,
    pending = 0;
  let complete = () => {};
  await page.route("**/functions/v1/notification-history", async (route) => {
    const body = route.request().postDataJSON();
    if (delay) {
      pending++;
      await new Promise<void>((resolve) => {
        complete = resolve;
      });
      pending--;
    }
    const filtered = records.filter(
      (row) =>
        (body.status === "all" || row.status === body.status) &&
        (body.recipient === "all" ||
          (body.recipient === "learner" ? row.learner_id : row.instructor_id)),
    );
    await route.fulfill({
      json: {
        rows: filtered.slice(0, 25),
        page: 0,
        page_size: 25,
        has_next: filtered.length > 25,
      },
    });
  });
  await page
    .getByRole("button", { name: "Notification History", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Notification History",
    exact: true,
  });
  const results = dialog.getByRole("region", {
    name: "Notification results",
    exact: true,
  });
  await expect(dialog.locator("tbody tr")).toHaveCount(25);
  await page.evaluate(() => document.fonts.ready);
  await results.evaluate((element) => {
    element.scrollTop = 80;
  });
  const originalDialog = await dialog.elementHandle();
  const originalResults = await results.elementHandle();
  const originalTable = await dialog.getByRole("table").elementHandle();
  const frame = () =>
    page.evaluate(() => {
      const modal = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const viewer = document.querySelector<HTMLElement>(
        '[aria-label="Notification history viewer"]',
      )!;
      const region = document.querySelector<HTMLElement>(
        '[aria-label="Notification results"]',
      )!;
      const bounds = (element: HTMLElement) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      return {
        modal: bounds(modal),
        results: bounds(region),
        resultWidth: region.clientWidth,
        status: bounds(document.getElementById("status-filter")!),
        recipient: bounds(document.getElementById("recipient-filter")!),
        windowScroll: [window.scrollX, window.scrollY],
        modalScroll: modal.scrollTop,
        viewerScroll: viewer.scrollTop,
      };
    });
  try {
    for (const [label, value, oldCount, newCount] of [
      ["Status", "failed", 25, 1],
      ["Recipient type", "instructor", 1, 0],
    ] as const) {
      const control = dialog.getByLabel(label, { exact: true });
      await control.focus();
      const before = await frame();
      const scroll = await results.evaluate((element) => element.scrollTop);
      delay = true;
      await control.selectOption(value);
      await expect.poll(() => pending).toBe(1);
      await expect(
        dialog.getByText("Updating history…", { exact: true }),
      ).toBeVisible();
      await expect(dialog.locator("tbody tr")).toHaveCount(oldCount);
      await expect(
        dialog.getByText("Loading notification history…", { exact: true }),
      ).toHaveCount(0);
      await expect(
        dialog.getByRole("navigation", {
          name: "Notification history pages",
          exact: true,
        }),
      ).toBeVisible();
      expect(await frame()).toEqual(before);
      expect(await results.evaluate((element) => element.scrollTop)).toBe(
        scroll,
      );
      expect(
        await dialog.evaluate(
          (element, original) => element === original,
          originalDialog,
        ),
      ).toBe(true);
      expect(
        await results.evaluate(
          (element, original) => element === original,
          originalResults,
        ),
      ).toBe(true);
      expect(
        await dialog
          .getByRole("table")
          .evaluate((element, original) => element === original, originalTable),
      ).toBe(true);
      await expect(control).toBeFocused();
      delay = false;
      complete();
      await expect(
        dialog.getByText("Updating history…", { exact: true }),
      ).toHaveCount(0);
      await expect(dialog.locator("tbody tr")).toHaveCount(newCount);
      if (newCount === 0)
        await expect(
          dialog.getByText("No notifications match these filters.", {
            exact: true,
          }),
        ).toBeVisible();
      expect(await frame()).toEqual(before);
      expect(
        await dialog.evaluate(
          (element, original) => element === original,
          originalDialog,
        ),
      ).toBe(true);
      await expect(control).toBeFocused();
    }
  } finally {
    delay = false;
    complete();
  }
  await expect(page).toHaveURL(/\/admin\/instructor-zone-map$/);
});

test("notification history overlay fits mobile and denies unauthorized reads without leaving the map", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockedMap(page);
  await page.route("**/functions/v1/notification-history", (route) =>
    route.fulfill({
      status: 403,
      json: { error: "Trainer Operations access required" },
    }),
  );
  const trigger = page.getByRole("button", {
    name: "Notification History",
    exact: true,
  });
  await expect(trigger).toBeInViewport();
  await expect(
    page.getByLabel("Search an address", { exact: true }),
  ).toBeInViewport();
  await trigger.click();
  const dialog = page.getByRole("dialog", {
    name: "Notification History",
    exact: true,
  });
  await expect(dialog.getByRole("alert")).toContainText(
    "Trainer Operations access required",
  );
  await expect(dialog.getByRole("table")).toHaveCount(0);
  const bounds = await dialog.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await page.mouse.click(2, 2);
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/admin\/instructor-zone-map$/);
});

test("Zone Map keeps home-distance measurement after removing coverage navigation", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await page.locator('button[title="Zoom to Unavailable"]').click();
  await page.getByTestId("info-card-measure").click();
  await expect(page.getByTestId("measure-card")).toBeVisible();
  await expect(page.getByTestId("measure-from")).toContainText("Unavailable");
  const address = page
    .getByRole("banner")
    .getByRole("textbox", { name: "Search an address", exact: true });
  await expect(address).toHaveAttribute("data-test-places-attached", "true");
  await address.dispatchEvent("test-place-picked");
  await expect(page.getByTestId("measure-straight")).toContainText("km");
  await page.getByTestId("measure-close").click();
  await expect(page.getByTestId("measure-card")).toHaveCount(0);
  await expect(page.getByTestId("global-learner-actions")).toHaveCount(0);
  expect(requests).toHaveLength(0);
});

test("Zone Map service-area editor still opens and closes independently", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    serviceAreaRows: [
      {
        id: "service-test",
        kind: "serviceable",
        name: "Test white area",
        coordinates: ring,
      },
    ],
  });
  await page.getByTestId("service-area-edit-open").click();
  await expect(page.getByTestId("service-area-list")).toBeVisible();
  await expect(page.getByTestId("service-area-row-service-test")).toContainText(
    "Test white area",
  );
  await page.getByTestId("service-area-close").click();
  await expect(page.getByTestId("service-area-list")).toHaveCount(0);
  expect(requests).toHaveLength(0);
});
