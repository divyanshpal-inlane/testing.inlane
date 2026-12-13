import { expect, test } from "@playwright/test";

import {
  extraContext,
  learner,
  learnerId,
  mockedMap,
  openLearnerView,
  searchableLearnerSections,
  writesOf,
} from "./coverage-helpers";

// The previous standalone dashboard/overview is no longer routed. These tests
// cover its replacement: four collapsible sections in the request sidebar.
const openRequests: typeof mockedMap = (page, options = {}) =>
  mockedMap(page, { ...options, startPage: "schedule" });

const requestFixture = (index: number) => ({
  id: `30000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  learner_id: learnerId,
  enrollment_id: null,
  type: "reschedule",
  status: "pending",
  lesson_ids: [],
  created_at: "2030-01-01T00:00:00Z",
  Learner: {
    ...learner,
    name: `Request learner ${index + 1}`,
    phone: "910000000000",
  },
});

test("only the original five main tabs remain and coverage sits below reschedule requests", async ({
  page,
}) => {
  const requests = await openRequests(page, {
    schedulingRequests: [requestFixture(0), requestFixture(1)],
  });
  await expect(
    page.getByRole("tab", { name: "Trainer Reallocation", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("tablist").first().getByRole("tab")).toHaveCount(
    5,
  );
  const sidebar = page.getByTestId("reschedule-sidebar");
  await expect(
    sidebar.getByText("Request learner 1", { exact: true }),
  ).toBeVisible();
  const list = await page.getByTestId("reschedule-request-list").boundingBox();
  const coverage = await page
    .getByTestId("trainer-reallocation-sidebar")
    .boundingBox();
  expect(coverage.y).toBeGreaterThanOrEqual(list.y + list.height);
  await expect(
    sidebar.getByTestId("global-learner-actions").getByRole("button"),
  ).toHaveCount(4);
  await expect(page.getByTestId("instructor-overview")).toHaveCount(0);
  await expect(page.getByTestId("trainer-reallocation-tab")).toHaveCount(0);
  await expect(page.getByTestId("reallocation-sidebar-content")).toHaveCount(0);
  for (const [value] of searchableLearnerSections)
    await expect(page.getByTestId(`global-${value}`)).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  expect(writesOf(requests)).toHaveLength(0);
});

test("main's counters, resolved-today drilldown and request selection coexist with reallocation", async ({
  page,
}) => {
  const requests = await openRequests(page, {
    schedulingRequests: [requestFixture(0)],
    requestStats: { new_today: 3, new_pending: 2, new_resolved_today: 1 },
    resolvedTodayRequests: [
      {
        id: "resolved-synthetic-request",
        learner_id: learnerId,
        updated_at: "2030-01-01T10:00:00Z",
        Learner: { name: "Synthetic resolved learner", phone: "910000000000" },
      },
    ],
  });
  await expect(
    page.getByText("New requests today", { exact: true }).locator(".."),
  ).toHaveText("New requests today3");
  await expect(
    page.getByText("New requests pending", { exact: true }).locator(".."),
  ).toHaveText("New requests pending2");
  await page.getByRole("button", { name: /Resolved today/ }).click();
  const dialog = page.getByRole("dialog", { name: "Resolved today (1)" });
  await expect(dialog.getByText("Synthetic resolved learner")).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  const sidebar = page.getByTestId("reschedule-sidebar");
  await sidebar.getByRole("button", { name: "Select", exact: true }).click();
  const checkbox = sidebar.getByRole("checkbox", {
    name: "Select reschedule request for Request learner 1",
  });
  await checkbox.check();
  await expect(
    sidebar.getByRole("button", { name: "Mark as Completed", exact: true }),
  ).toBeEnabled();
  await openLearnerView(page, "global-affected");
  // Affected Learners lists in the right pane; the request selection survives.
  await expect(
    page
      .getByTestId("affected-learner-detail-pane")
      .getByTestId("trainer-learner-row"),
  ).toHaveCount(1);
  await expect(checkbox).toBeChecked();
  expect(writesOf(requests)).toHaveLength(0);
});

test("each selected learner list appears after all four controls, never between them", async ({
  page,
}) => {
  const requests = await openRequests(page);
  for (const [value, label] of searchableLearnerSections) {
    await page.getByTestId(`global-${value}`).click();
    await expect(page.getByTestId(`global-${value}`)).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    if (value === "reallocated" || value === "affected") {
      // Affected and Reallocated have no dropdown: they open in the right pane.
      await expect(
        page.getByTestId("reallocation-sidebar-content"),
      ).toHaveCount(0);
      await expect(
        page
          .getByTestId("affected-learner-detail-pane")
          .getByRole("region", { name: label, exact: true }),
      ).toBeVisible();
    } else {
      const content = await page
        .getByTestId("reallocation-sidebar-content")
        .boundingBox();
      const last = await page
        .getByTestId("global-no_replacement")
        .boundingBox();
      expect(content.y).toBeGreaterThanOrEqual(last.y + last.height);
      await expect(
        page.getByRole("region", { name: label, exact: true }),
      ).toBeVisible();
    }
    for (const [other] of searchableLearnerSections)
      if (other !== value)
        await expect(page.getByTestId(`global-${other}`)).toHaveAttribute(
          "aria-expanded",
          "false",
        );
    await expect(
      page.getByTestId("global-learner-actions").getByRole("button"),
    ).toHaveCount(4);
  }
  expect(writesOf(requests)).toHaveLength(0);
  await test.info().attach("reschedule-request-sidebar", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

test("the selected dropdown and its panel Close button both collapse the content", async ({
  page,
}) => {
  await openRequests(page);
  const affected = page.getByTestId("global-affected");
  await affected.click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await affected.click();
  await expect(page.getByTestId("reallocation-sidebar-content")).toHaveCount(0);
  await affected.click();
  await page
    .getByRole("button", { name: "Close Affected Learners", exact: true })
    .click();
  await expect(affected).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("reallocation-sidebar-content")).toHaveCount(0);
});

test("leaving and reopening Reschedule Requests starts with all sections closed", async ({
  page,
}) => {
  await openRequests(page);
  await page.getByTestId("global-affected").click();
  await page.getByRole("tab", { name: /^Active Learners/ }).click();
  await expect(page.getByTestId("trainer-reallocation-sidebar")).toHaveCount(0);
  await page.getByRole("tab", { name: /^Reschedule Requests/ }).click();
  await expect(page.getByTestId("global-affected")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(page.getByTestId("reallocation-sidebar-content")).toHaveCount(0);
});

test("large request lists scroll independently so the four learner controls remain reachable", async ({
  page,
}) => {
  await openRequests(page, {
    schedulingRequests: Array.from({ length: 20 }, (_, i) => requestFixture(i)),
  });
  const list = page.getByTestId("reschedule-request-list");
  await expect(
    list.getByText("Request learner 20", { exact: true }),
  ).toHaveCount(1);
  const size = await list.evaluate((el) => ({
    height: el.clientHeight,
    scroll: el.scrollHeight,
  }));
  expect(size.height).toBeLessThanOrEqual(288);
  expect(size.scroll).toBeGreaterThan(size.height);
  await page.getByTestId("global-affected").click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
});

test("instructor filtering includes only affected owners and keeps global counts unchanged", async ({
  page,
}) => {
  const empty = extraContext(2, "active");
  empty.learners = [];
  const requests = await openRequests(page, {
    learnerCount: 2,
    extraContexts: [extraContext(1), empty],
  });
  await page.getByTestId("global-affected").click();
  const filter = page.getByRole("combobox", { name: "Filter by Instructor:" });
  await expect(filter).toContainText("All Instructors");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(3);
  await filter.click();
  await expect(page.getByRole("option")).toHaveText([
    "All Instructors",
    "Global instructor 1 (1)",
    "Unavailable (2)",
  ]);
  await page
    .getByRole("option", { name: "Global instructor 1 (1)", exact: true })
    .click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "Global learner 1",
  );
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (3)",
  );
  await page
    .getByRole("button", { name: "Show all instructors", exact: true })
    .click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(3);
  expect(writesOf(requests)).toHaveLength(0);
});

test("a pending learner uses the detail pane without fabricating a reschedule request", async ({
  page,
}) => {
  const requests = await openRequests(page);
  const detail = page.getByTestId("reschedule-request-detail");
  await expect(
    detail.getByRole("heading", { name: "Select a Learner", exact: true }),
  ).toBeVisible();
  await openLearnerView(page, "global-pending");
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("reallocation-learner-detail")).toBeVisible();
  await expect(detail).toBeHidden();
  await expect(page.getByTestId("affected-learner-detail-pane")).toBeVisible();
  await page
    .getByRole("button", { name: "Back to Reallocation Pending", exact: true })
    .click();
  await expect(
    detail.getByRole("heading", { name: "Select a Learner", exact: true }),
  ).toBeVisible();
  expect(writesOf(requests)).toHaveLength(0);
});

test("notification history lives in the Reallocated pane, stays lazy and preserves the open section", async ({
  page,
}) => {
  const requests = await openRequests(page, {
    getCoverageStage: () => "reallocated",
  });
  const reads: unknown[] = [];
  await page.route("**/functions/v1/notification-history", async (route) => {
    reads.push(route.request().postDataJSON());
    await route.fulfill({
      json: { rows: [], page: 0, page_size: 25, has_next: false },
    });
  });
  await expect(
    page.getByRole("button", { name: "Notification History", exact: true }),
  ).toHaveCount(0);
  await page.getByTestId("global-reallocated").click();
  await page
    .getByRole("searchbox", { name: "Search learner name" })
    .fill("Affected");
  expect(reads).toHaveLength(0);
  await page
    .getByRole("button", { name: "Notification History", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Notification History",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect.poll(() => reads.length).toBe(1);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByTestId("global-reallocated")).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(
    page.getByRole("searchbox", { name: "Search learner name" }),
  ).toHaveValue("Affected");
  expect(writesOf(requests)).toHaveLength(0);
});

test("the compact sidebar stays within a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await openRequests(page);
  for (const [value] of searchableLearnerSections) {
    const box = await page.getByTestId(`global-${value}`).boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  await page.getByTestId("global-affected").click();
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  const box = await panel.boundingBox();
  expect(box.x + box.width).toBeLessThanOrEqual(390);
});

test("roster failures remain retryable instead of showing false zero learner counts", async ({
  page,
}) => {
  await openRequests(page, { rosterFailure: true });
  await page.getByTestId("global-affected").click();
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(panel.getByRole("alert")).toContainText("Local roster failed", {
    timeout: 15000,
  });
  await expect(
    panel.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (—)",
  );
});
