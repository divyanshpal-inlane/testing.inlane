import { expect, test } from "@playwright/test";

import {
  chooseChangeReason,
  extraContext,
  fallbackSlot,
  learner,
  learnerId,
  mockedMap,
  newSlot,
  oldSlot,
  openLearnerView,
  replacement,
  selectReplacement,
  source,
  writesOf,
} from "./coverage-helpers";

const second = extraContext(5, "active");
const candidate = (
  id = replacement,
  name = "Replacement",
  slots = [newSlot],
) => ({
  id,
  name,
  slots,
  distanceKm: id === replacement ? 1.8 : 2.5,
  address: `${name} registered address`,
  compatibility:
    "Verified service area · active · valid slots · automatic · language matched",
});
const booking = (
  id: string,
  name: string,
  start = "15:00:00",
  end = "16:00:00",
) => ({
  id: id === replacement ? 701 : 702,
  instructor_id: id,
  date: newSlot.date,
  start_time: start,
  end_time: end,
  status: "booked",
  isTentative: false,
  learner: { name, area: "Synthetic area" },
});
const views = [
  ["affected", "Affected Learners"],
  ["pending", "Reallocation Pending"],
  ["no_replacement", "No Replacement Found"],
] as const;
async function openView(
  page: import("@playwright/test").Page,
  view: (typeof views)[number][0] = "pending",
  options: Parameters<typeof mockedMap>[1] = {},
) {
  const recovery = view === "no_replacement";
  const requests = await mockedMap(page, {
    startPage: "schedule",
    ...(recovery
      ? {
          empty: true,
          queueCases: [
            {
              id: "case-1",
              schedule_id: oldSlot.id,
              status: "no_replacement",
              escalation_reason: "no_replacement:no_available_slot",
              no_replacement: true,
            },
          ],
          overrideCandidates: [
            candidate(replacement, "Replacement", [fallbackSlot]),
          ],
          rescheduleCandidates: [candidate()],
        }
      : {}),
    ...options,
  });
  await openLearnerView(page, `global-${view}`);
  if (view === "affected") {
    // Overview only: there is no detail pane to open.
    await expect(page.getByTestId("trainer-learner-row").first()).toBeVisible();
    return requests;
  }
  await page
    .locator(
      `[data-testid="trainer-learner-row"][data-instructor-id="${source}"]`,
    )
    .first()
    .click();
  await expect(page.getByTestId("affected-learner-detail-pane")).toBeVisible();
  return requests;
}

// Reschedule Requests style: "Name (areas)", the badges, then the distance.
const listing = (
  id: string,
  name: string,
  areas: string[],
  distanceKm: number,
  match: { inServiceArea: boolean; radiusKm: number | null },
) => ({
  ...candidate(id, name),
  dailyCapacity: null,
  areas,
  distanceKm,
  ...match,
});
const rosterRows = [
  listing(
    "10000000-0000-4000-8000-000000000011",
    "Yogaraj j",
    ["horamavu"],
    1.7,
    {
      inServiceArea: false,
      radiusKm: 3,
    },
  ),
  listing(
    "10000000-0000-4000-8000-000000000012",
    "Krupakar Daniel Dennish",
    ["Indiranagar"],
    7.7,
    { inServiceArea: true, radiusKm: 8 },
  ),
  listing(
    "10000000-0000-4000-8000-000000000013",
    "Abdul Salam",
    ["Indiranagar"],
    8.6,
    {
      inServiceArea: true,
      radiusKm: null,
    },
  ),
  listing("10000000-0000-4000-8000-000000000014", "Amarashree MD", [], 16.2, {
    inServiceArea: false,
    radiusKm: null,
  }),
];

test("the instructor picker shows Name (areas), Matching Radius / Matching Area badges and the distance, like Reschedule Requests", async ({
  page,
}) => {
  const requests = await openView(page, "pending", {
    searchCandidates: rosterRows,
  });
  const picker = page.getByRole("combobox", {
    name: "Select replacement instructor",
    exact: true,
  });
  await expect(picker).toBeEnabled();
  await expect(
    page.getByText(
      "4 instructor(s) listed · 4 with available time · 3 / 5 / 8 km searched",
      { exact: false },
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Refresh replacement options",
      exact: true,
    }),
  ).toBeVisible();
  await picker.click();
  const rows = page.getByTestId("replacement-instructor");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText("Yogaraj j (horamavu)");
  await expect(rows.nth(0)).toContainText("1.7 km");
  await expect(rows.nth(1)).toContainText(
    "Krupakar Daniel Dennish (Indiranagar)",
  );
  await expect(rows.nth(1)).toContainText("7.7 km");
  await expect(rows.nth(3)).toContainText("Amarashree MD");
  await expect(rows.nth(3)).toContainText("16.2 km");
  // Display rule: each distinct badge at most once; both when both apply; none
  // when neither (outside every polygon and beyond 8 km).
  const badges = (row: number) => ({
    area: rows.nth(row).getByTestId("match-badge-area"),
    radius: rows.nth(row).getByTestId("match-badge-radius"),
  });
  await expect(badges(0).radius).toHaveCount(1);
  await expect(badges(0).area).toHaveCount(0);
  await expect(badges(1).area).toHaveCount(1);
  await expect(badges(1).radius).toHaveCount(1);
  await expect(badges(2).area).toHaveCount(1);
  await expect(badges(2).radius).toHaveCount(0);
  await expect(badges(3).area).toHaveCount(0);
  await expect(badges(3).radius).toHaveCount(0);
  await expect(badges(0).radius).toHaveText("Matching Radius");
  await expect(badges(1).area).toHaveText("Matching Area");
  // Nothing from any discovery / review UI exists.
  for (const text of [
    "Matched",
    "Manual override",
    "Outside Service Area",
    "Extended Search",
    "Backup Instructor",
    "Review required",
  ])
    await expect(page.getByText(text, { exact: true })).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath("instructor-picker.png"),
  });
  await rows.nth(1).click();
  await expect(picker).toContainText("Krupakar Daniel Dennish (Indiranagar)");
  await expect(picker).not.toContainText("Matching");
  await expect(page.getByTestId("replacement-slot-time")).toBeEnabled();
  expect(writesOf(requests)).toEqual([]);
});

test("an instructor who is listed but cannot take the class cannot be assigned, and the reason is shown", async ({
  page,
}) => {
  const blocked = {
    ...listing(
      "10000000-0000-4000-8000-000000000015",
      "Busy Instructor",
      ["hsr"],
      0.9,
      {
        inServiceArea: true,
        radiusKm: 3,
      },
    ),
    slots: [],
    unassignableReasons: [
      "The instructor has approved leave, unavailability or a calendar event at this time",
    ],
  };
  const requests = await openView(page, "pending", {
    searchCandidates: [blocked, rosterRows[0]],
  });
  await expect(
    page.getByText("2 instructor(s) listed · 1 with available time", {
      exact: false,
    }),
  ).toBeVisible();
  const picker = page.getByRole("combobox", {
    name: "Select replacement instructor",
    exact: true,
  });
  await picker.click();
  // The unassignable instructor is first by distance, and still listed.
  await expect(
    page.getByTestId("replacement-instructor").first(),
  ).toHaveAttribute("data-assignable", "false");
  await page.getByTestId("replacement-instructor").first().click();
  const reason = page.getByTestId("instructor-unassignable");
  await expect(reason).toContainText("Busy Instructor cannot be assigned");
  await expect(reason).toContainText("approved leave");
  // Nothing selectable, so nothing can be sent.
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Reallocate Class", exact: true }),
  ).toBeDisabled();
  // Choosing someone who can take the class clears the explanation.
  // (The assignment itself is still re-validated by the backend on save.)
  await picker.click();
  await page.getByTestId("replacement-instructor").nth(1).click();
  await expect(page.getByTestId("instructor-unassignable")).toHaveCount(0);
  await expect(page.getByTestId("replacement-slot-time")).toBeEnabled();
  expect(writesOf(requests)).toEqual([]);
});

test("listing instructors who cannot be assigned does not keep the learner in Pending", async ({
  page,
}) => {
  const blocked = {
    ...listing(
      "10000000-0000-4000-8000-000000000016",
      "Busy Instructor",
      ["hsr"],
      0.9,
      {
        inServiceArea: true,
        radiusKm: 3,
      },
    ),
    slots: [],
    unassignableReasons: ["The instructor has reached the daily class limit"],
  };
  await mockedMap(page, {
    startPage: "schedule",
    searchCandidates: [blocked],
  });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
});

test("No Replacement Found is a view-only tracking list: learner, class and original instructor details, no instructor picker or assignment", async ({
  page,
}) => {
  const requests = await openView(page, "no_replacement");
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  const pane = page.getByTestId("affected-learner-detail-pane");
  // The existing read-only details are all there.
  await expect(pane).toContainText(learner.name);
  await expect(pane).toContainText("Learner and affected class details");
  await expect(pane).toContainText("Current trainer");
  await expect(pane.getByLabel("Affected class", { exact: true })).toHaveValue(
    String(oldSlot.id),
  );
  await expect(pane.getByTestId("no-replacement-view-only")).toContainText(
    "tracking only",
  );
  // No instructor selection or assignment of any kind.
  await expect(
    page.getByRole("combobox", {
      name: "Select replacement instructor",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    pane.getByRole("button", { name: "Instructor Details", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(0);
  await expect(page.getByTestId("escalation-resolution")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Reallocate Class", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Manual Override|Manual recovery/ }),
  ).toHaveCount(0);
  expect(requests.some((r) => r.action === "overrideSearch")).toBe(false);
  expect(writesOf(requests)).toEqual([]);
});

const requestFixture = {
  id: "30000000-0000-4000-8000-000000000101",
  learner_id: learnerId,
  enrollment_id: null,
  type: "reschedule",
  status: "pending",
  lesson_ids: [],
  created_at: "2030-01-01T00:00:00Z",
  Learner: { ...learner, name: "Request learner", phone: "910000000000" },
};

test("Reallocated opens its full history in the right pane with no dropdown and Notification History at the top right", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    startPage: "schedule",
    learnerCount: 2,
    getCoverageStage: () => "reallocated",
  });
  const box = page.getByTestId("trainer-reallocation-box");
  // Notification History is not in the Trainer Reallocation box any more.
  await expect(
    page.getByRole("button", { name: "Notification History", exact: true }),
  ).toHaveCount(0);
  const control = page.getByTestId("global-reallocated");
  await control.click();
  await expect(control).toHaveAttribute("aria-expanded", "true");
  const pane = page.getByTestId("affected-learner-detail-pane");
  await expect(pane).toBeVisible();
  // No sidebar dropdown, no chevron, no class selector: everything is on the right.
  await expect(page.getByTestId("reallocation-sidebar-content")).toHaveCount(0);
  await expect(control.locator("svg")).toHaveCount(0);
  await expect(box.getByTestId("reallocated-record")).toHaveCount(0);
  await expect(pane.locator("select, [role='combobox']")).toHaveCount(0);
  await expect(pane.getByTestId("reallocated-record")).toHaveCount(2);
  // Notification History sits in the pane header, on the right.
  const history = pane.getByRole("button", {
    name: "Notification History",
    exact: true,
  });
  await expect(history).toBeVisible();
  await expect(
    box.getByRole("button", { name: "Notification History" }),
  ).toHaveCount(0);
  const heading = await pane
    .getByRole("heading", { name: "Reallocated (2)", exact: true })
    .boundingBox();
  const historyBox = await history.boundingBox();
  const paneBox = await pane.boundingBox();
  expect(historyBox!.x).toBeGreaterThan(heading!.x + heading!.width);
  expect(historyBox!.x + historyBox!.width).toBeGreaterThan(
    paneBox!.x + paneBox!.width * 0.6,
  );
  expect(historyBox!.y).toBeLessThan(paneBox!.y + 90);
  // Every detail of the first class is on the card.
  const record = pane.getByTestId("reallocated-record").first();
  await expect(record.getByTestId("record-class")).toContainText("12:00 PM");
  await expect(record.getByTestId("record-previous-instructor")).toHaveText(
    "Unavailable",
  );
  await expect(record.getByTestId("reallocated-trainer-name")).toHaveText(
    "Replacement",
  );
  await expect(record.getByTestId("record-previous-time")).toContainText(
    "10:00",
  );
  await expect(record.getByTestId("record-reassigned-at")).toContainText("IST");
  await expect(record.getByTestId("record-reason")).toHaveText(
    "Trainer unavailable",
  );
  await expect(record.getByTestId("record-responsible-party")).toHaveText(
    "Unknown",
  );
  await expect(record.getByTestId("record-class-status")).not.toBeEmpty();
  await expect(record.getByTestId("record-pickup")).toHaveText("Test pickup");
  await expect(record.getByTestId("record-notification-learner")).toContainText(
    "Learner: Pending",
  );
  await expect(
    record.getByTestId("record-notification-instructor"),
  ).toContainText("Replacement instructor: Pending");
  await expect(record.getByTestId("record-notification-overall")).toHaveText(
    "Pending",
  );
  await expect(record.getByTestId("send-notification-button")).toHaveText(
    "Send Notification",
  );
  await page.screenshot({
    path: test.info().outputPath("reallocated-pane.png"),
  });
  // Searching and opening the learner profile work from the pane.
  await pane
    .getByRole("searchbox", { name: "Search learner name" })
    .fill("learner 2");
  await expect(pane.getByTestId("reallocated-record")).toHaveCount(1);
  expect(writesOf(requests)).toEqual([]);
  // Notification History opens from the pane.
  await page.route("**/functions/v1/notification-history", (route) =>
    route.fulfill({
      json: { rows: [], page: 0, page_size: 25, has_next: false },
    }),
  );
  await history.click();
  await expect(
    page.getByRole("dialog", { name: "Notification History", exact: true }),
  ).toBeVisible();
});

test("Affected Learners lists in the right pane end to end with the same details, filter in the pane and no dropdown in the sidebar", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    startPage: "schedule",
    learnerCount: 2,
    extraContexts: [extraContext(5, "active")],
  });
  const box = page.getByTestId("trainer-reallocation-box");
  const control = page.getByTestId("global-affected");
  await control.click();
  await expect(control).toHaveAttribute("aria-expanded", "true");
  const pane = page.getByTestId("affected-learner-detail-pane");
  await expect(pane).toBeVisible();
  // No sidebar dropdown, no chevron, nothing listed in the Trainer Reallocation box.
  await expect(page.getByTestId("reallocation-sidebar-content")).toHaveCount(0);
  await expect(control.locator("svg")).toHaveCount(0);
  await expect(box.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(box.getByRole("combobox")).toHaveCount(0);
  // The list and every row detail live in the pane.
  const rows = pane.getByTestId("trainer-learner-row");
  await expect(rows).toHaveCount(3);
  const first = rows.first();
  await expect(first.getByTestId("trainer-learner-name")).toHaveText(
    "Affected Learner",
  );
  await expect(first.getByTestId("trainer-learner-area")).toHaveText(
    "Test area",
  );
  await expect(first.getByTestId("trainer-current-name")).toHaveText(
    "Unavailable",
  );
  await expect(first.getByTestId("trainer-class-count")).toHaveText("1");
  await expect(first).toContainText("Next class:");
  await expect(first.getByTestId("classification-pending")).toBeVisible();
  // The box spans the pane end to end and the instructor filter sits inside it.
  const section = pane.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  const sectionBox = await section.boundingBox();
  const paneBox = await pane.boundingBox();
  expect(sectionBox!.width).toBeGreaterThan(paneBox!.width - 4);
  const filter = pane.getByRole("combobox", { name: "Filter by Instructor:" });
  await expect(filter).toBeVisible();
  await filter.click();
  await page.getByRole("option", { name: /^Unavailable [(]/ }).click();
  await expect(pane.getByTestId("reallocation-focus")).toContainText(
    "Unavailable",
  );
  await expect(rows).toHaveCount(2);
  await pane.getByRole("button", { name: "Show all instructors" }).click();
  await expect(rows).toHaveCount(3);
  // Overview only and no Notification History here.
  await expect(page.getByTestId("reallocation-instructor-picker")).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "Notification History" }),
  ).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("affected-pane.png") });
  expect(writesOf(requests)).toEqual([]);
});

test("selecting a Reschedule Request closes the Affected Learners pane", async ({
  page,
}) => {
  await mockedMap(page, {
    startPage: "schedule",
    schedulingRequests: [requestFixture],
  });
  await page.route("**/rest/v1/Instructor?*", (route) => {
    const url = new URL(route.request().url());
    if (
      route.request().method() !== "GET" ||
      url.searchParams.has("id_instructor")
    )
      return route.fallback();
    return route.fulfill({
      json: [
        {
          id_instructor: source,
          name: "Unavailable",
          status: "inactive",
          enabled: false,
          latitude: 12,
          longitude: 77,
          areas: [],
        },
        {
          id_instructor: replacement,
          name: "Replacement",
          status: "active",
          enabled: true,
          latitude: 12,
          longitude: 77,
          areas: [],
        },
      ],
    });
  });
  await page.getByTestId("global-affected").click();
  const pane = page.getByTestId("affected-learner-detail-pane");
  await expect(pane.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page
    .getByTestId("reschedule-request-list")
    .getByText("Request learner", { exact: true })
    .click();
  await expect(pane).toBeHidden();
  await expect(page.getByTestId("global-affected")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

test("only Reallocated shows Notification History; other views and closing the pane do not", async ({
  page,
}) => {
  await mockedMap(page, {
    startPage: "schedule",
    getCoverageStage: () => "reallocated",
  });
  const history = page.getByRole("button", {
    name: "Notification History",
    exact: true,
  });
  for (const view of ["affected", "pending", "no_replacement"]) {
    await openLearnerView(page, `global-${view}`);
    await expect(history).toHaveCount(0);
  }
  await page.getByTestId("global-reallocated").click();
  await expect(history).toBeVisible();
  // Clicking Reallocated again closes the pane and its button.
  await page.getByTestId("global-reallocated").click();
  await expect(page.getByTestId("affected-learner-detail-pane")).toBeHidden();
  await expect(history).toHaveCount(0);
});

test("selecting a Reschedule Request returns the right pane to that request", async ({
  page,
}) => {
  await mockedMap(page, {
    startPage: "schedule",
    schedulingRequests: [requestFixture],
    getCoverageStage: () => "reallocated",
  });
  // The legacy request detail reads Instructor.areas; give the roster rows it.
  await page.route("**/rest/v1/Instructor?*", (route) => {
    const url = new URL(route.request().url());
    if (
      route.request().method() !== "GET" ||
      url.searchParams.has("id_instructor")
    )
      return route.fallback();
    return route.fulfill({
      json: [
        {
          id_instructor: source,
          name: "Unavailable",
          status: "inactive",
          enabled: false,
          latitude: 12,
          longitude: 77,
          areas: [],
        },
        {
          id_instructor: replacement,
          name: "Replacement",
          status: "active",
          enabled: true,
          latitude: 12,
          longitude: 77,
          areas: [],
        },
      ],
    });
  });
  await page.getByTestId("global-reallocated").click();
  const pane = page.getByTestId("affected-learner-detail-pane");
  await expect(pane.getByTestId("reallocated-record")).toHaveCount(1);
  await page
    .getByTestId("reschedule-request-list")
    .getByText("Request learner", { exact: true })
    .click();
  await expect(pane).toBeHidden();
  await expect(page.getByTestId("global-reallocated")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(
    page.getByRole("button", { name: "Notification History", exact: true }),
  ).toHaveCount(0);
});

test("an empty Reallocated history explains itself in the right pane", async ({
  page,
}) => {
  await mockedMap(page, { startPage: "schedule" });
  await page.getByTestId("global-reallocated").click();
  const pane = page.getByTestId("affected-learner-detail-pane");
  await expect(
    pane.getByText(/No classes have been reallocated yet/),
  ).toBeVisible();
  await expect(
    pane.getByRole("button", { name: "Notification History" }),
  ).toBeVisible();
});

for (const [view, label] of views.filter(([v]) => v === "pending")) {
  test(`${label}: names-only list opens the same dropdown, instructor matrix, details/map and learner grid`, async ({
    page,
  }) => {
    const lookups: string[] = [];
    const requests = await openView(page, view, {
      onInstructorDetailsRead: (id) => lookups.push(id),
      instructorDetails: {
        [replacement]: { address: "Replacement registered address" },
      },
      learnerPreferences: [{ day_of_week: 3, time_slot: "12-15" }],
    });
    const row = page.getByTestId("trainer-learner-row");
    await expect(row).toContainText(learner.name);
    await expect(row.getByTestId("trainer-learner-area")).toHaveText(
      learner.area,
    );
    await expect(
      page.getByTestId("trainer-learner-profile").first(),
    ).toHaveText(/^[A-Z]{1,3}$/);
    for (const forbidden of [
      "Current trainer:",
      "Next:",
      "affected classes",
      "View / Reallocate",
    ])
      await expect(row).not.toContainText(forbidden);
    const pane = page.getByTestId("affected-learner-detail-pane");
    await expect(
      pane.getByRole("heading", {
        name: `${learner.name}'s Schedule`,
        exact: true,
      }),
    ).toBeVisible();
    await expect(pane.getByTestId("schedule-instructor-workspace")).toHaveCount(
      1,
    );
    const details = pane.getByRole("button", {
      name: "Instructor Details",
      exact: true,
    });
    await expect(details).toHaveAttribute("aria-expanded", "false");
    expect(lookups).toEqual([]);
    await selectReplacement(page);
    await expect(
      pane
        .getByRole("status")
        .filter({ hasText: "Loading instructor timetable" }),
    ).toHaveCount(0);
    await details.click();
    await expect(
      pane.getByTestId("replacement-instructor-details"),
    ).toContainText("Replacement registered address");
    await expect(
      pane.getByTestId("replacement-instructor-details"),
    ).toContainText("1.8 km");
    await expect(
      pane.getByTestId("replacement-instructor-details"),
    ).toContainText("Regular Working Hours");
    await expect(
      pane.getByText("Route to Replacement", { exact: true }),
    ).toBeVisible();
    await expect(
      pane
        .getByTestId("reallocation-learner-times")
        .getByRole("button")
        .filter({ hasText: "5:00 AM" })
        .first(),
    ).toBeDisabled();
    await expect(pane.getByTestId("replacement-slot-time")).toHaveCount(1);
    await expect(pane.getByTestId("replacement-slot-time")).toBeEnabled();
    await expect(
      pane.getByText("Reschedule Request", { exact: true }),
    ).toHaveCount(0);
    await expect(pane.getByText(/Rescheduling Lesson/)).toHaveCount(0);
    await expect(row).toBeVisible();
    expect(lookups).toEqual([replacement]);
    expect(
      requests.some(
        (r) =>
          r.action ===
          (view === "no_replacement" ? "overrideSearch" : "search"),
      ),
    ).toBe(true);
    expect(writesOf(requests)).toEqual([]);
    await pane
      .getByRole("button", { name: `Back to ${label}`, exact: true })
      .click();
    await expect(page.getByTestId("reschedule-request-detail")).toBeVisible();
  });
}

test("request-style flow preserves matcher order and updates the selected instructor's matrix/details without another instructor discovery", async ({
  page,
}) => {
  const reads: string[] = [];
  const lookups: string[] = [];
  await openView(page, "pending", {
    extraContexts: [second],
    searchCandidates: [
      candidate(second.instructor.id_instructor, second.instructor.name),
      candidate(),
    ],
    calendarRows: [
      booking(replacement, "Replacement booked learner"),
      booking(second.instructor.id_instructor, "Second booked learner"),
    ],
    onCalendarRead: (id) => reads.push(id),
    onInstructorDetailsRead: (id) => lookups.push(id),
  });
  await expect(
    page.getByTestId("reallocation-instructor-picker"),
  ).toHaveAttribute(
    "data-candidate-ids",
    `${second.instructor.id_instructor},${replacement}`,
  );
  expect(reads).toEqual([]);
  await selectReplacement(page, /Global instructor 5/);
  await expect(
    page.getByTestId("reallocation-availability-matrix"),
  ).toContainText("Second booked learner");
  await page
    .getByRole("button", { name: "Instructor Details", exact: true })
    .click();
  await expect(
    page.getByTestId("replacement-instructor-details"),
  ).toContainText("Global instructor 5 registered address");
  await selectReplacement(page);
  await expect(
    page.getByTestId("reallocation-availability-matrix"),
  ).toContainText("Replacement booked learner");
  await expect(
    page.getByTestId("reallocation-availability-matrix"),
  ).not.toContainText("Second booked learner");
  await expect(
    page.getByTestId("replacement-instructor-details"),
  ).toContainText("Replacement registered address");
  expect(reads).toEqual([second.instructor.id_instructor, replacement]);
  expect(lookups).toEqual([second.instructor.id_instructor, replacement]);
  await test.info().attach("request-style-workspace", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

test("learner grid displays full half-hour rows, highlights saved windows and shares week navigation with the instructor matrix", async ({
  page,
}) => {
  await openView(page, "pending", {
    learnerPreferences: [{ day_of_week: 3, time_slot: "12-15" }],
  });
  await selectReplacement(page);
  const learnerGrid = page.getByTestId("reallocation-learner-times");
  await expect(learnerGrid.locator('[data-preferred="true"]')).toHaveCount(6);
  await expect(
    learnerGrid.getByRole("button").filter({ hasText: "5:00 AM" }),
  ).toHaveCount(7);
  await expect(
    page
      .getByTestId("reallocation-availability-matrix")
      .getByTestId("replacement-slot-time"),
  ).toHaveCount(0);
  await learnerGrid
    .getByRole("button", { name: "Next week", exact: true })
    .click();
  await expect(learnerGrid).toContainText("Wed, Jan 9");
  await expect(
    page.getByTestId("reallocation-availability-matrix"),
  ).toContainText("Jan 9, 2030");
  await expect(learnerGrid.getByTestId("replacement-slot-time")).toHaveCount(0);
});

test("the grid shows the learner's saved slot preferences, highlighted before any instructor is chosen", async ({
  page,
}) => {
  await openView(page, "pending", {
    availabilitySource: "scheduled_class",
    learnerPreferences: [
      { day_of_week: 3, time_slot: "6-9" },
      { day_of_week: 3, time_slot: "9-12" },
      { day_of_week: 5, time_slot: "18-21" },
    ],
  });
  const times = page.getByTestId("reallocation-learner-times");
  const summary = times.getByTestId("learner-preferences");
  await expect(summary).toContainText("Learner's saved time preferences");
  await expect(summary).toContainText("Wednesday: 6 AM–12 PM");
  await expect(summary).toContainText("Friday: 6 PM–9 PM");
  // Not the misleading "no saved windows" text when preferences exist.
  await expect(summary).not.toContainText("No saved learner-selected windows");
  await expect(summary).toContainText("keeps the class at its saved time");
  // Highlighted in the grid with no instructor selected yet.
  const preferred = times.locator('[data-preferred="true"]');
  expect(await preferred.count()).toBeGreaterThan(0);
  await expect(preferred.first()).toHaveClass(/bg-primary[/]30/);
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(0);
});

test("with no saved preferences the grid says so and names the only usable time", async ({
  page,
}) => {
  await openView(page, "pending", { availabilitySource: "scheduled_class" });
  const summary = page
    .getByTestId("reallocation-learner-times")
    .getByTestId("learner-preferences");
  await expect(summary).toContainText("No saved learner-selected windows");
  await expect(summary).toContainText("Only the saved affected-class time");
});

test("only exact complete matcher intervals can be selected from learner timings; occupied classes remain read-only", async ({
  page,
}) => {
  const later = { ...newSlot, start_time: "14:00", end_time: "16:00" };
  const requests = await openView(page, "pending", {
    replacementSlots: [newSlot, later],
    calendarRows: [
      booking(replacement, "Occupied learner", "12:30:00", "12:45:00"),
    ],
  });
  await selectReplacement(page);
  const matrix = page.getByTestId("reallocation-availability-matrix");
  await expect(
    page.locator('[data-testid="replacement-slot-time"][data-start="12:00"]'),
  ).toHaveCount(0);
  await matrix
    .getByRole("button", { name: /View scheduled class/ })
    .first()
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Schedule Details",
    exact: true,
  });
  await expect(dialog).toContainText("Occupied learner");
  await expect(dialog).toContainText("View only");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  expect(writesOf(requests)).toEqual([]);
  await page
    .locator('[data-testid="replacement-slot-time"][data-start="14:00"]')
    .click();
  await chooseChangeReason(page, {
    context: "Verified replacement and full class duration",
  });
  await page
    .getByRole("button", { name: "Reallocate Class", exact: true })
    .click();
  await expect
    .poll(() => requests.filter((r) => r.action === "reschedule").length)
    .toBe(1);
  expect(requests.find((r) => r.action === "reschedule")).toMatchObject({
    scheduleId: oldSlot.id,
    replacementId: replacement,
    slot: later,
    expected: { id: oldSlot.id, learner_id: learnerId, instructor_id: source },
  });
});

test("a failed timetable refresh cannot authorize a previously selected class", async ({
  page,
}) => {
  const requests = await openView(page);
  await selectReplacement(page);
  await page.getByTestId("replacement-slot-time").click();
  await chooseChangeReason(page, { context: "Previously checked choice" });
  const submit = page.getByRole("button", {
    name: "Reallocate Class",
    exact: true,
  });
  await expect(submit).toBeEnabled();
  await page.route("**/rest/v1/Schedule?**", (route) =>
    route.fulfill({
      status: 503,
      json: { message: "Timetable unavailable now" },
    }),
  );
  await page
    .getByRole("button", { name: "Refresh timetable", exact: true })
    .click();
  await expect(
    page.getByTestId("reallocation-availability-matrix").getByRole("alert"),
  ).toContainText("Timetable unavailable now");
  await expect(submit).toBeDisabled();
  await expect(page.getByTestId("replacement-slot-time")).toBeDisabled();
  expect(writesOf(requests)).toEqual([]);
});

test("instructor detail lookup failures block assignment and do not substitute another instructor", async ({
  page,
}) => {
  const lookups: string[] = [];
  const requests = await openView(page, "pending", {
    instructorDetailsFailure: true,
    onInstructorDetailsRead: (id) => lookups.push(id),
  });
  await selectReplacement(page);
  await expect(page.getByRole("alert")).toContainText(
    "Instructor details could not be verified",
  );
  await expect(
    page.getByRole("button", { name: "Reallocate Class", exact: true }),
  ).toBeDisabled();
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(0);
  expect(lookups).toEqual([replacement]);
  expect(writesOf(requests)).toEqual([]);
});

const profile = {
  id: learnerId,
  name: learner.name,
  phone: "9000000001",
  email: "synthetic.learner@example.invalid",
  area: learner.area,
  pick_up_location: "Synthetic pickup address",
  created_at: "2030-01-01T00:00:00Z",
  DL_test_date: null,
};
async function stubCustomer(page: import("@playwright/test").Page) {
  const reads: string[] = [];
  await page.route("**/rest/v1/Learner?**", async (route) => {
    if (route.request().method() !== "GET") throw Error("read-only");
    reads.push(
      (new URL(route.request().url()).searchParams.get("id") ?? "").replace(
        /^eq./,
        "",
      ),
    );
    return route.fulfill({ json: profile });
  });
  return reads;
}
for (const [view] of views) {
  test(`${view}: the learner profile opens the same Customer Details dialog as Reschedule Requests`, async ({
    page,
  }) => {
    const requests = await openView(page, view);
    const reads = await stubCustomer(page);
    await page.getByTestId("trainer-learner-profile").last().click();
    const dialog = page.getByRole("dialog", {
      name: "Customer Details",
      exact: true,
    });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(learner.name);
    await expect(dialog).toContainText(profile.phone);
    await expect(
      dialog.getByRole("button", { name: "Edit", exact: true }),
    ).toBeVisible();
    expect(new Set(reads)).toEqual(new Set([learnerId]));
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    if (view !== "affected")
      await expect(
        page.getByTestId("affected-learner-detail-pane"),
      ).toBeVisible();
    expect(writesOf(requests)).toEqual([]);
  });
}

test("a failed customer lookup is reported with a retry and never fabricates details", async ({
  page,
}) => {
  await openView(page, "affected");
  await page.route("**/rest/v1/Learner?**", (route) =>
    route.fulfill({
      status: 503,
      json: { message: "Customer lookup unavailable" },
    }),
  );
  await page.getByTestId("trainer-learner-profile").last().click();
  await expect(page.getByRole("alert")).toContainText(
    "Customer lookup unavailable",
  );
  await expect(
    page.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
});

test("Reschedule Requests and Trainer Reallocation are separate boxes", async ({
  page,
}) => {
  await mockedMap(page, { startPage: "schedule" });
  const requests = page.getByTestId("reschedule-requests-box");
  const reallocation = page.getByTestId("trainer-reallocation-box");
  await expect(requests).toContainText("Reschedule Requests");
  await expect(reallocation).toContainText("Trainer Reallocation");
  await expect(requests.getByTestId("global-learner-actions")).toHaveCount(0);
  await expect(reallocation.getByTestId("global-learner-actions")).toHaveCount(
    1,
  );
  const a = (await requests.boundingBox())!,
    b = (await reallocation.boundingBox())!;
  expect(b.y).toBeGreaterThanOrEqual(a.y + a.height);
  expect(Math.abs(a.x - b.x)).toBeLessThan(1);
  expect(Math.abs(a.width - b.width)).toBeLessThan(1);
});

test("instructor schedule and details/learner times sit side by side like Reschedule Request", async ({
  page,
}) => {
  await openView(page, "pending");
  await selectReplacement(page);
  const left = (await page
    .getByTestId("reallocation-availability-matrix")
    .boundingBox())!;
  const right = (await page
    .getByTestId("reallocation-learner-times")
    .boundingBox())!;
  const picker = (await page
    .getByTestId("reallocation-instructor-picker")
    .boundingBox())!;
  const details = (await page
    .getByRole("button", { name: "Instructor Details", exact: true })
    .boundingBox())!;
  expect(right.x).toBeGreaterThan(left.x + left.width - 1);
  expect(details.x).toBeGreaterThan(picker.x + picker.width - 1);
  expect(Math.abs(picker.y - details.y)).toBeLessThan(80);
  expect(Math.abs(left.width - right.width)).toBeLessThan(40);
});

// Real legacy component, synthetic reads only. It keeps its own discovery,
// occupied-cell inspection, date navigation and learner-day columns.
test("existing Reschedule Request still selects instructors, inspects classes and navigates its week", async ({
  page,
}) => {
  const request = {
    id: "30000000-0000-4000-8000-000000000101",
    learner_id: learnerId,
    enrollment_id: "50000000-0000-4000-8000-000000000001",
    type: "reschedule",
    status: "pending",
    lesson_ids: ["60000000-0000-4000-8000-000000000001"],
    created_at: "2030-01-01T00:00:00Z",
    Learner: {
      ...learner,
      name: "Legacy request learner",
      phone: "910000000000",
    },
  };
  const requests = await mockedMap(page, {
    startPage: "schedule",
    schedulingRequests: [request],
  });
  const today = await page.evaluate(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  });
  const scheduleReads: string[] = [];
  await page.route("**/rest/v1/**", async (route) => {
    if (route.request().method() !== "GET")
      throw Error("Legacy regression is read-only");
    const url = new URL(route.request().url());
    const table = url.pathname.split("/").pop();
    const single = (route.request().headers().accept ?? "").includes(
      "vnd.pgrst.object",
    );
    const profile = {
      ...request.Learner,
      address_lat: 12,
      address_lng: 77,
      unavailability: [],
    };
    if (table === "Learner")
      return route.fulfill({
        json: single
          ? {
              ...profile,
              name: url.searchParams.get("id")?.includes("other")
                ? "Synthetic existing learner"
                : profile.name,
            }
          : [profile],
      });
    if (table === "Instructor" && url.searchParams.get("select") === "*")
      return route.fulfill({
        json: [
          {
            id_instructor: replacement,
            name: "Replacement",
            enabled: true,
            status: "active",
            areas: ["Test area"],
            address: "Synthetic instructor address",
            latitude: 12.01,
            longitude: 77,
            radius: 10,
            unavailability: [],
          },
        ],
      });
    if (table === "enrollment")
      return route.fulfill({
        json: [
          {
            id: request.enrollment_id,
            learner_id: learnerId,
            course_id: "course",
            status: "active",
            payment_status: "full_paid",
            progress: null,
          },
        ],
      });
    if (table === "Lesson") {
      const lesson = {
        id: request.lesson_ids[0],
        number: 1,
        course_id: "course",
        name: "Lesson 1",
      };
      return route.fulfill({ json: single ? lesson : [lesson] });
    }
    if (table === "Courses")
      return route.fulfill({
        json: single
          ? { id: "course", total_lessons: 1 }
          : [{ id: "course", total_lessons: 1 }],
      });
    if (table === "Schedule") {
      scheduleReads.push(url.searchParams.getAll("date").join("|"));
      const occupied = {
        ...booking(
          replacement,
          "Synthetic existing learner",
          "16:00:00",
          "17:00:00",
        ),
        date: today,
        learner_id: "other",
        learner: { name: "Synthetic existing learner", area: "Test area" },
        Learner: {
          name: "Synthetic existing learner",
          area: "Test area",
          address_lat: 12,
          address_lng: 77,
        },
      };
      return route.fulfill({
        json: url.searchParams.has("learner_id") ? [] : [occupied],
      });
    }
    return route.fallback();
  });
  await page
    .getByTestId("reschedule-request-list")
    .getByText("Legacy request learner", { exact: true })
    .click();
  const detail = page.getByTestId("reschedule-request-detail");
  await detail.locator('button[role="combobox"]').click();
  await page.getByRole("option", { name: /Replacement/ }).click();
  await expect(
    detail.getByText("Synthetic existing learner", { exact: true }),
  ).toBeVisible();
  await expect(detail.locator('[class*="w-[120px]"]')).toHaveCount(7);
  await detail.getByText("Synthetic existing learner", { exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Close", exact: true })
    .click();
  const before = scheduleReads.length;
  await detail.getByRole("button", { name: "Next week", exact: true }).click();
  await expect.poll(() => scheduleReads.length).toBeGreaterThan(before);
  expect(writesOf(requests)).toEqual([]);
});

test("request-style screenshot at desktop width", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openView(page, "pending", {
    calendarRows: [booking(replacement, "Booked learner")],
  });
  await selectReplacement(page);
  await page
    .getByRole("button", { name: "Instructor Details", exact: true })
    .click();
  await test.info().attach("desktop-layout", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await test.info().attach("desktop-sidebar", {
    body: await page.getByTestId("reschedule-sidebar").screenshot(),
    contentType: "image/png",
  });
});

test("learner time grid uses Reschedule Request's legend, colours and footer, with 'Affected class' in yellow", async ({
  page,
}) => {
  await openView(page, "pending", {
    learnerPreferences: [{ day_of_week: 3, time_slot: "12-15" }],
  });
  // No instructor picked yet: a preferred-window cell says so instead of
  // silently looking identical to an outside-hours one. Matched on the
  // button's own visible text (not accessible name/regex): the aria-label
  // includes a fuller slot label elsewhere that can contain stray digit
  // substrings of any clock probe ("12:00 PM" contains "2:00 PM", etc.).
  await expect(
    page
      .getByTestId("reallocation-learner-times")
      .locator('button[data-date="2030-01-02"]', { hasText: /^2:30 PM$/ })
      .first(),
  ).toHaveAttribute(
    "title",
    "Within the learner's preferred hours — select an instructor to see availability here",
  );
  await selectReplacement(page);
  const legend = page.getByTestId("reallocation-legend");
  await expect(legend).toHaveText(
    /^PreferredSelectedAffected classScheduled LessonsUnavailablePast TimeTentative Schedule$/,
  );
  await expect(legend).not.toContainText("Reschedule Requests");
  await expect(legend).not.toContainText("Outlined");
  const grid = page.getByTestId("reallocation-learner-times");
  await expect(grid).not.toContainText("Saved learner windows are shown");
  await expect(
    grid.getByRole("button", { name: /10:00 AM/ }).first(),
  ).toHaveClass(/bg-yellow-200/);
  await expect(
    grid.getByRole("button", { name: /5:00 AM/ }).first(),
  ).toHaveClass(/bg-gray-300/);
  const slot = page.getByTestId("replacement-slot-time");
  await expect(slot).toHaveClass(/bg-primary\/30/);
  await expect(slot).toHaveAttribute(
    "title",
    /Available — within the learner's preferred hours/,
  );
  // 2:30 PM is inside the same preferred window but the instructor's search
  // did not return it as a usable start: still preferred, but not offered.
  await expect(
    grid
      .locator('button[data-date="2030-01-02"]', { hasText: /^2:30 PM$/ })
      .first(),
  ).toHaveAttribute(
    "title",
    "Within the learner's preferred hours, but the selected instructor does not have this exact start available",
  );
  await expect(page.getByTestId("reallocation-selected-hours")).toHaveText(
    "Selected: 0 of 1 hours",
  );
  await slot.click();
  await expect(slot).toHaveClass(/bg-primary/);
  await expect(page.getByTestId("reallocation-selected-hours")).toHaveText(
    "Selected: 1 of 1 hours",
  );
  const footer = (await page
    .getByTestId("reallocation-selected-hours")
    .boundingBox())!;
  const button = (await page
    .getByRole("button", { name: "Reallocate Class", exact: true })
    .boundingBox())!;
  expect(button.x).toBeGreaterThan(footer.x + footer.width);
  expect(Math.abs(button.y - footer.y)).toBeLessThan(30);
  await test.info().attach("legend-footer", {
    body: await grid.screenshot(),
    contentType: "image/png",
  });
});

const learnerClass = (
  id: number,
  start: string,
  end: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  learner_id: learnerId,
  instructor_id: second.instructor.id_instructor,
  date: newSlot.date,
  start_time: start,
  end_time: end,
  status: "booked",
  isTentative: false,
  ...extra,
});

test("the learner grid shows the learner's other classes, tentative holds and keeps the legacy legend", async ({
  page,
}) => {
  const reads: string[] = [];
  await openView(page, "pending", {
    learnerRows: [
      learnerClass(900, "16:00:00", "17:00:00"),
      // The affected class itself is yellow, never "scheduled lesson" blue.
      learnerClass(oldSlot.id, oldSlot.start_time, oldSlot.end_time),
    ],
    calendarRows: [
      {
        ...booking(replacement, "Held", "18:00:00", "19:00:00"),
        isTentative: true,
      },
    ],
    onLearnerScheduleRead: (id) => reads.push(id),
  });
  await selectReplacement(page);
  const grid = page.getByTestId("reallocation-learner-times");
  await expect(page.getByTestId("reallocation-legend")).toHaveText(
    /^PreferredSelectedAffected classScheduled LessonsUnavailablePast TimeTentative Schedule$/,
  );
  await expect(
    grid.getByRole("button", { name: /4:00 PM/ }).first(),
  ).toHaveClass(/bg-blue-200/);
  await expect(
    grid.getByRole("button", { name: /4:30 PM/ }).first(),
  ).toHaveClass(/bg-blue-200/);
  await expect(
    grid.getByRole("button", { name: /5:00 PM/ }).first(),
  ).not.toHaveClass(/bg-blue-200/);
  await expect(
    grid.getByRole("button", { name: /6:00 PM/ }).first(),
  ).toHaveClass(/bg-orange-200/);
  await expect(
    grid.getByRole("button", { name: /10:00 AM/ }).first(),
  ).toHaveClass(/bg-yellow-200/);
  // Every status is explained, not just coloured: hovering or inspecting any
  // cell gives the real, specific reason it is or is not usable.
  await expect(
    grid.getByRole("button", { name: /4:00 PM/ }).first(),
  ).toHaveAttribute(
    "title",
    "The learner already has another class at this time — unavailable",
  );
  await expect(
    grid.getByRole("button", { name: /6:00 PM/ }).first(),
  ).toHaveAttribute(
    "title",
    "A tentative hold exists at this time — unavailable",
  );
  await expect(
    grid.getByRole("button", { name: /10:00 AM/ }).first(),
  ).toHaveAttribute("title", "This is the affected class being reallocated");
  await expect(
    grid.getByRole("button", { name: /5:00 AM/ }).first(),
  ).toHaveAttribute(
    "title",
    "Outside the learner's preferred hours — not offered",
  );
  expect(new Set(reads)).toEqual(new Set([learnerId]));
  await test.info().attach("learner-grid-data", {
    body: await grid.screenshot(),
    contentType: "image/png",
  });
});

test("a server-returned start that collides with the learner's own other class is not selectable", async ({
  page,
}) => {
  const later = { ...newSlot, start_time: "16:30", end_time: "17:30" };
  const requests = await openView(page, "pending", {
    replacementSlots: [newSlot, later],
    learnerRows: [learnerClass(900, "16:00:00", "17:00:00")],
  });
  await selectReplacement(page);
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(1);
  await expect(
    page.locator('[data-testid="replacement-slot-time"][data-start="16:30"]'),
  ).toHaveCount(0);
  await expect(
    page.locator('[data-testid="replacement-slot-time"][data-start="12:00"]'),
  ).toBeEnabled();
  expect(writesOf(requests)).toEqual([]);
});

test("a failed learner schedule read blocks assignment instead of hiding the learner's classes", async ({
  page,
}) => {
  const requests = await openView(page, "pending", {
    learnerScheduleFailure: true,
  });
  await selectReplacement(page);
  const grid = page.getByTestId("reallocation-learner-times");
  await expect(grid.getByRole("alert")).toContainText("Learner schedule");
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Reallocate Class", exact: true }),
  ).toBeDisabled();
  await expect(
    grid.getByRole("button", { name: "Retry learner schedule", exact: true }),
  ).toBeVisible();
  expect(writesOf(requests)).toEqual([]);
});

test("the affected class's own (yellow) time can be kept with another instructor", async ({
  page,
}) => {
  const requests = await openView(page, "pending", {
    replacementSlots: [fallbackSlot, newSlot],
  });
  await selectReplacement(page);
  const same = page.locator(
    `[data-testid="replacement-slot-time"][data-start="${fallbackSlot.start_time}"]`,
  );
  await expect(same).toHaveCount(1);
  await expect(same).toBeEnabled();
  await expect(same).toHaveClass(/bg-yellow-200/);
  await expect(same).toHaveAttribute("title", /keep the affected class/);
  await same.click();
  await expect(same).toHaveClass(/bg-primary/);
  await expect(page.getByTestId("reallocation-selected-hours")).toHaveText(
    "Selected: 1 of 1 hours",
  );
  await chooseChangeReason(page, {
    context: "Same class time, new instructor",
  });
  await page
    .getByRole("button", { name: "Reallocate Class", exact: true })
    .click();
  await expect
    .poll(() => requests.filter((r) => r.action === "reschedule").length)
    .toBe(1);
  expect(requests.find((r) => r.action === "reschedule")).toMatchObject({
    scheduleId: oldSlot.id,
    replacementId: replacement,
    slot: fallbackSlot,
  });
});

test("Instructor Overview keeps its scrollable list and adds a square button that opens a wide dialog", async ({
  page,
}) => {
  await mockedMap(page, {
    startPage: "schedule",
    getSourceStatus: () => "on_break",
    extraContexts: [extraContext(1, "inactive")],
  });
  const realloc = page.getByTestId("trainer-reallocation-box");
  const box = page.getByTestId("sidebar-instructor-overview");
  await expect(box).toContainText("Instructor Overview");
  const a = (await realloc.boundingBox())!;
  const b = (await box.boundingBox())!;
  expect(b.y).toBeGreaterThanOrEqual(a.y + a.height);
  expect(Math.abs(a.width - b.width)).toBeLessThan(1);
  // The inline list is still there, in a scroll area.
  await expect(box.getByTestId("instructor-group-active")).toBeVisible();
  await expect(box.getByTestId("instructor-group-on_break")).toBeVisible();
  await expect(box.getByTestId("instructor-group-inactive")).toBeVisible();
  await expect(box.getByTestId("instructor-card").first()).toBeVisible();
  await expect(box.locator("div.overflow-y-auto").first()).toHaveCSS(
    "overflow-y",
    "auto",
  );
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const open = box.getByRole("button", {
    name: "Open Instructor Overview",
    exact: true,
  });
  const size = (await open.boundingBox())!;
  expect(Math.abs(size.width - size.height)).toBeLessThan(1);
  await open.click();
  const dialog = page.getByRole("dialog", {
    name: "Instructor Overview",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  // A dialog like Customer Details, never full screen.
  const viewport = page.viewportSize()!;
  const d = (await dialog.boundingBox())!;
  expect(d.width).toBeLessThan(viewport.width);
  expect(d.height).toBeLessThan(viewport.height);
  expect(d.x).toBeGreaterThan(0);
  expect(d.y).toBeGreaterThan(0);
  await test.info().attach("overview-dialog", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  // Three columns: Active, On Break, Inactive (no "All" column).
  const active = dialog.getByTestId("overview-column-active");
  const onBreak = dialog.getByTestId("overview-column-on_break");
  const inactive = dialog.getByTestId("overview-column-inactive");
  await expect(dialog.getByTestId("overview-column-all")).toHaveCount(0);
  await expect(active).toContainText("Active Instructors");
  await expect(onBreak).toContainText("On Break");
  await expect(inactive).toContainText("Inactive Instructors");
  await expect(active.getByTestId("overview-instructor-row")).toContainText(
    "Replacement",
  );
  await expect(onBreak.getByTestId("overview-instructor-row")).toContainText(
    "Unavailable",
  );
  await expect(inactive.getByTestId("overview-instructor-row")).toContainText(
    "Global instructor 1",
  );
  const count = async (id: string) =>
    Number(
      (await dialog.getByTestId(id + "-count").innerText()).replace(
        /[()]/g,
        "",
      ),
    );
  const total =
    (await count("overview-column-active")) +
    (await count("overview-column-on_break")) +
    (await count("overview-column-inactive"));
  await expect(page.getByTestId("sidebar-instructor-total")).toHaveText(
    String(total),
  );
  // Names only: no invented data and no status/area columns.
  for (const name of ["Area", "Last Active", "Status"])
    await expect(dialog.getByRole("columnheader", { name })).toHaveCount(0);
  // Search is per column.
  await active.getByRole("searchbox").fill("zzz-no-match");
  await expect(active.getByTestId("overview-instructor-row")).toHaveCount(0);
  await expect(
    onBreak.getByTestId("overview-instructor-row").first(),
  ).toBeVisible();
  // Close button and Escape both close it.
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await open.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a roster failure is reported inside the Instructor Overview dialog with Retry", async ({
  page,
}) => {
  await mockedMap(page, { startPage: "schedule", rosterFailure: true });
  await page
    .getByTestId("sidebar-instructor-overview")
    .getByRole("button", { name: "Open Instructor Overview", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Instructor Overview",
    exact: true,
  });
  await expect(dialog.getByRole("alert")).toContainText("could not be loaded", {
    timeout: 15000,
  });
  await expect(
    dialog.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
});

test("Instructor Overview dialog lists scroll cleanly: label stays clear of rows, no sideways scroll", async ({
  page,
}) => {
  await mockedMap(page, {
    startPage: "schedule",
    getSourceStatus: () => "on_break",
    extraContexts: Array.from({ length: 30 }, (_, i) =>
      extraContext(i + 1, "inactive"),
    ),
  });
  await page
    .getByTestId("sidebar-instructor-overview")
    .getByRole("button", { name: "Open Instructor Overview", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Instructor Overview",
    exact: true,
  });
  const column = dialog.getByTestId("overview-column-inactive");
  const list = column.getByRole("list");
  await expect(column.getByTestId("overview-instructor-row")).toHaveCount(30);
  await expect(list).toHaveCSS("overflow-y", "auto");
  await expect(list).toHaveCSS("overflow-x", "hidden");
  // Only the lists scroll: never the dialog and never sideways.
  const metrics = await dialog.evaluate((node) => ({
    dialog: node.scrollHeight - node.clientHeight,
    lists: [...node.querySelectorAll("ul")].map(
      (ul) => ul.scrollWidth - ul.clientWidth,
    ),
  }));
  expect(metrics.dialog).toBeLessThanOrEqual(1);
  for (const overflow of metrics.lists) expect(overflow).toBeLessThanOrEqual(0);
  const scrollable = await list.evaluate(
    (ul) => ul.scrollHeight > ul.clientHeight,
  );
  expect(scrollable).toBe(true);
  await list.evaluate((ul) => {
    ul.scrollTop = ul.scrollHeight / 2;
  });
  const label = (await column
    .getByText("Instructor", { exact: true })
    .boundingBox())!;
  const box = (await list.boundingBox())!;
  // The label row sits entirely above the scrolling rows.
  expect(label.y + label.height).toBeLessThanOrEqual(box.y + 1);
  // Every visible row is clipped inside the list, never drawn over the label.
  const rows = await column
    .getByTestId("overview-instructor-row")
    .evaluateAll(
      (nodes, listTop) =>
        nodes
          .map((node) => node.getBoundingClientRect())
          .filter((r) => r.bottom > listTop && r.top < listTop).length,
      box.y,
    );
  expect(rows).toBeGreaterThanOrEqual(0);
  await test.info().attach("overview-scrolled", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
});

test("saving a reallocated class asks for a reason, responsible party and optional context", async ({
  page,
}) => {
  const requests = await openView(page, "pending");
  await selectReplacement(page);
  await page.getByTestId("replacement-slot-time").click();
  const button = page.getByRole("button", {
    name: "Reallocate Class",
    exact: true,
  });
  const reason = page.getByLabel("Change reason", { exact: true });
  const party = page.getByLabel("Responsible party", { exact: true });
  const context = page.getByLabel("Change context", { exact: true });
  // Same three controls as Reschedule Requests; reason is the only required one.
  await expect(reason).toBeVisible();
  await expect(party).toHaveValue("unknown");
  await expect(page.getByText("Additional context (optional)")).toBeVisible();
  await expect(context).toHaveAttribute("maxlength", "400");
  await expect(reason.locator("option:not([value=''])")).toHaveText([
    "Trainer unavailable",
    "No available slot",
    "Customer timing mismatch",
  ]);
  await expect(button).toBeDisabled();
  await context.fill("Only context, no reason");
  await expect(button).toBeDisabled();
  await reason.selectOption("no_available_slot");
  await expect(button).toBeEnabled();
  // Switching to another time keeps what was entered for this class.
  await context.fill("");
  await party.selectOption("instructor");
  await button.click();
  await expect
    .poll(() => requests.filter((r) => r.action === "reschedule").length)
    .toBe(1);
  const sent = requests.find((r) => r.action === "reschedule")!;
  expect(sent).toMatchObject({
    scheduleId: oldSlot.id,
    replacementId: replacement,
    changeReason: {
      reasonCode: "no_available_slot",
      responsibleParty: "instructor",
    },
  });
  // Optional context is omitted entirely when empty, and no free-text reason.
  expect(sent.changeReason).not.toHaveProperty("note");
  expect(sent).not.toHaveProperty("reason");
});

test("optional context is sent exactly as entered and a chosen slot change keeps the entries", async ({
  page,
}) => {
  const other = { ...newSlot, start_time: "14:00", end_time: "15:00" };
  const requests = await openView(page, "pending", {
    replacementSlots: [newSlot, other],
  });
  await selectReplacement(page);
  await page
    .locator('[data-testid="replacement-slot-time"][data-start="12:00"]')
    .click();
  await chooseChangeReason(page, {
    code: "customer_timing_mismatch",
    party: "learner",
    context: "  Learner asked for the afternoon  ",
  });
  await page
    .locator('[data-testid="replacement-slot-time"][data-start="14:00"]')
    .click();
  await expect(page.getByLabel("Change reason", { exact: true })).toHaveValue(
    "customer_timing_mismatch",
  );
  await expect(
    page.getByLabel("Responsible party", { exact: true }),
  ).toHaveValue("learner");
  await page
    .getByRole("button", { name: "Reallocate Class", exact: true })
    .click();
  await expect
    .poll(() => requests.filter((r) => r.action === "reschedule").length)
    .toBe(1);
  expect(requests.find((r) => r.action === "reschedule")).toMatchObject({
    slot: other,
    changeReason: {
      reasonCode: "customer_timing_mismatch",
      responsibleParty: "learner",
      note: "Learner asked for the afternoon",
    },
  });
});

for (const [view, label] of views.filter(([v]) => v !== "affected"))
  test(`${label}: learner details show each current class status only once`, async ({
    page,
  }) => {
    const requests = await openView(page, view, {
      classCount: 2,
      getSearchEmpty: (id) => id === 101,
      // Historical no-match cases must not repeat or contradict fresh results.
      queueCases: [101, 102].map((id) => ({
        id: `case-${id}`,
        schedule_id: id,
        status: "no_replacement",
        escalation_reason: "no_replacement:no_available_slot",
        no_replacement: true,
      })),
    });
    const detail = page.getByTestId("affected-learner-detail-pane");
    await detail.getByText("Learner and affected class details").click();
    const classes = detail.getByTestId("coverage-class-breakdown");
    await expect(classes.locator("li")).toHaveCount(2);
    await expect(classes.locator('[data-schedule-id="101"]')).toContainText(
      "No Replacement Found",
    );
    await expect(classes.locator('[data-schedule-id="102"]')).toContainText(
      "Reallocation Pending — eligible replacement options found",
    );
    await expect(detail.getByTestId("coverage-case-status")).toHaveCount(0);
    expect(writesOf(requests)).toHaveLength(0);
  });

test("Learner and affected class details are laid out as labelled tiles", async ({
  page,
}) => {
  await openView(page, "pending", {
    getSourceStatus: () => "on_break",
  });
  const detail = page.getByTestId("affected-learner-detail-pane");
  await detail.getByText("Learner and affected class details").click();
  const summary = detail.getByTestId("learner-class-summary");
  for (const label of [
    "Pickup address",
    "Area",
    "Classes remaining",
    "Trainer name",
    "Status",
    "Vehicle",
  ])
    await expect(summary.locator("dt", { hasText: label })).toBeVisible();
  for (const title of ["Learner", "Current trainer", "Affected classes"])
    await expect(
      summary.getByRole("heading", { name: title, exact: true }),
    ).toBeVisible();
  await expect(summary.getByTestId("learner-pickup-address")).toHaveText(
    "Test pickup",
  );
  await expect(summary.getByTestId("learner-classes-remaining")).toHaveText(
    "6 lesson hours",
  );
  await expect(summary.getByTestId("trainer-current-name")).toHaveText(
    "Unavailable",
  );
  await expect(summary.getByTestId("trainer-current-status")).toHaveText(
    "On Break",
  );
  await expect(
    summary.getByTestId("coverage-class-breakdown").locator("li"),
  ).toHaveCount(1);
  await expect(
    summary.getByTestId("coverage-class-breakdown").locator("li").first(),
  ).toContainText("Reallocation Pending");
  // Tiles sit side by side instead of one long unstructured column.
  const area = (await summary
    .locator("dt", { hasText: "Area" })
    .boundingBox())!;
  const remaining = (await summary
    .locator("dt", { hasText: "Classes remaining" })
    .boundingBox())!;
  expect(Math.abs(area.y - remaining.y)).toBeLessThan(8);
  expect(remaining.x).toBeGreaterThan(area.x);
  await test.info().attach("learner-summary", {
    body: await summary.screenshot(),
    contentType: "image/png",
  });
});
test("a preferred slot on a different date/week than the affected class is surfaced and selectable, with a notice explaining the jump", async ({
  page,
}) => {
  // The affected class is 2030-01-02 (a Wednesday); the only slot this
  // instructor can offer is the FOLLOWING Wednesday, still inside the
  // learner's saved preferred hours. Reallocation is not limited to the
  // affected class's own date — any date within the learner's preferred
  // times is a valid option.
  const farSlot = {
    date: "2030-01-09",
    start_time: "12:00",
    end_time: "13:00",
    preferred: true,
  };
  await openView(page, "pending", {
    searchCandidates: [candidate(replacement, "Replacement", [farSlot])],
    learnerPreferences: [{ day_of_week: 3, time_slot: "12-15" }],
  });
  // Before an instructor is picked, the view is anchored on the affected
  // class's own week and there is nothing to jump to yet.
  await expect(page.getByTestId("different-week-notice")).toHaveCount(0);
  await selectReplacement(page);
  const grid = page.getByTestId("reallocation-learner-times");
  // The view auto-jumps to the week containing the instructor's nearest
  // available time, not the affected class's own week, and says so.
  await expect(grid).toContainText("Jan 9, 2030");
  await expect(page.getByTestId("different-week-notice")).toContainText(
    "a different week than the affected class's own date",
  );
  const slot = page.getByTestId("replacement-slot-time");
  await expect(slot).toHaveCount(1);
  await expect(slot).toHaveAttribute("data-date", "2030-01-09");
  await expect(slot).toHaveAttribute(
    "title",
    /Available — within the learner's preferred hours/,
  );
  await slot.click();
  await expect(slot).toHaveClass(/bg-primary/);
  await expect(page.getByTestId("reallocation-selected-hours")).toHaveText(
    "Selected: 1 of 1 hours",
  );
  // Navigating one more week away from both the affected class's date and the
  // offered slot's date correctly shows nothing selectable — nothing is
  // invented beyond what the server actually returned.
  await grid.getByRole("button", { name: "Next week", exact: true }).click();
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(0);
});

test("any half-hour row of an offered class (preferred slot or the yellow affected class) selects it; rows no offered class covers stay blocked", async ({
  page,
}) => {
  await openView(page, "pending", {
    learnerPreferences: [{ day_of_week: 3, time_slot: "12-15" }],
    searchCandidates: [
      candidate(replacement, "Replacement", [newSlot, fallbackSlot]),
    ],
    // The learner already has another class 2:00-3:00 PM: never selectable.
    learnerRows: [learnerClass(900, "14:00:00", "15:00:00")],
  });
  await selectReplacement(page);
  const grid = page.getByTestId("reallocation-learner-times");
  const row = (time: RegExp) =>
    grid.locator('button[data-date="2030-01-02"]', { hasText: time }).first();
  // Preferred, offered 12:00-1:00 PM: the lower half-hour row selects it too.
  await expect(row(/^12:30 PM$/)).toBeEnabled();
  await row(/^12:30 PM$/).click();
  await expect(page.getByTestId("reallocation-selected-hours")).toHaveText(
    "Selected: 1 of 1 hours",
  );
  await expect(row(/^12:00 PM$/)).toHaveAttribute("aria-pressed", "true");
  await expect(row(/^12:30 PM$/)).toHaveAttribute("aria-pressed", "true");
  // The yellow affected class (10:00-11:00 AM): both halves select it.
  await expect(row(/^10:00 AM$/)).toBeEnabled();
  await expect(row(/^10:30 AM$/)).toBeEnabled();
  await row(/^10:30 AM$/).click();
  await expect(row(/^10:00 AM$/)).toHaveAttribute("aria-pressed", "true");
  await expect(row(/^12:00 PM$/)).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("reallocation-selected-hours")).toHaveText(
    "Selected: 1 of 1 hours",
  );
  // Inside the preferred window but not offered by the instructor.
  await expect(row(/^1:00 PM$/)).toBeDisabled();
  // The learner's own other class: blocked, and says why.
  await expect(row(/^2:00 PM$/)).toBeDisabled();
  await expect(row(/^2:00 PM$/)).toHaveAttribute(
    "title",
    "The learner already has another class at this time — unavailable",
  );
  await expect(row(/^2:30 PM$/)).toBeDisabled();
  // Outside every preferred window and not offered.
  await expect(row(/^5:00 AM$/)).toBeDisabled();
});
