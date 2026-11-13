import { expect, test } from "@playwright/test";

import {
  apiHostname,
  chooseChangeReason,
  escalatedMap as baseEscalatedMap,
  escalationCase,
  expectReplacement,
  extraContext,
  learner,
  learnerId,
  mockedMap as baseMockedMap,
  nearOverride,
  newSlot,
  oldSlot,
  openLearnerView,
  replacement,
  searchableLearnerSections,
  selectLearner,
  selectReplacement,
  source,
  writesOf,
} from "./coverage-helpers";

// Workflow tests explicitly choose a view; opening the dashboard itself is
// covered separately and must not preselect one.
const mockedMap: typeof baseMockedMap = async (page, options = {}) => {
  const requests = await baseMockedMap(page, {
    ...options,
    startPage: "schedule",
  });
  await openLearnerView(page, "global-affected");
  return requests;
};
const escalatedMap: typeof baseEscalatedMap = async (page, options = {}) => {
  const requests = await baseEscalatedMap(page, {
    ...options,
    startPage: "schedule",
  });
  await openLearnerView(page, "global-affected");
  return requests;
};

async function filterInstructor(
  page: import("@playwright/test").Page,
  name: string,
) {
  await openLearnerView(page, "global-affected");
  await page.getByRole("combobox", { name: "Filter by Instructor:" }).click();
  await page
    .getByRole("option", { name: new RegExp("^" + name + " [(]") })
    .click();
}
async function openBulkForInstructor(
  page: import("@playwright/test").Page,
  name: string,
) {
  // Affected Learners cannot start a reallocation; bulk starts from the
  // instructor's card in Instructor Overview.
  await filterInstructor(page, name);
  await expect(
    page
      .getByTestId("reallocation-focus")
      .getByTestId("instructor-bulk-reallocate"),
  ).toHaveCount(0);
  await page
    .getByTestId("sidebar-instructor-overview")
    .getByTestId("instructor-card")
    .filter({ hasText: name })
    .getByTestId("instructor-bulk-reallocate")
    .click();
}

test("Active instructor's leave-affected class opens reallocation and keeps its source when choosing a replacement", async ({
  page,
}) => {
  await mockedMap(page, {
    active: true,
    getApprovedLeaveAffected: () => true,
    classCount: 2,
    getDecisionState: () => "NEW_INSTRUCTOR",
  });
  await selectLearner(page);
  await expect(page.getByTestId("global-pending")).toBeVisible();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "101",
  );
  await expect(
    page.getByLabel("Affected class", { exact: true }).locator("option"),
  ).toHaveCount(2);
  await expect(
    page.getByLabel("Affected class", { exact: true }),
  ).not.toContainText("2030-01-03");
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    /Trainer name\s*Unavailable/,
  );
  await expect(
    page.getByTestId("reallocation-availability-matrix"),
  ).toBeVisible();
});

test("cancelling an Active source's leave removes the affected panel and learner marker", async ({
  page,
}) => {
  let leaveAffected = true;
  await mockedMap(page, {
    active: true,
    getApprovedLeaveAffected: () => leaveAffected,
    getDecisionState: () => "NEW_INSTRUCTOR",
  });
  await selectLearner(page);
  // Selecting a replacement must not lose the subscription to source updates.
  await selectReplacement(page, /Replacement · 1.8 km/);
  leaveAffected = false;
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0, {
    timeout: 25000,
  });
  await expect(
    page.getByRole("region", { name: "Reallocation Pending", exact: true }),
  ).toContainText("No learners are awaiting reallocation across instructors.");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Affected Learner",
          ).length,
      ),
    )
    .toBe(0);
});

test("Active leave discovery surfaces worker errors rather than claiming no conflicts", async ({
  page,
}) => {
  await mockedMap(page, {
    active: true,
    backendFailure: {
      status: 503,
      body: { message: "name resolution failed" },
    },
  });

  await expect(page.getByRole("alert")).toContainText(
    "instructor(s) could not be loaded.",
  );
  await expect(page.getByRole("alert")).toContainText(
    "Local Edge Function worker is unavailable",
  );
  await expect(
    page.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("global-pending")).toBeVisible();
});

test("On Break instructors show affected learners and the reallocation action", async ({
  page,
}) => {
  await mockedMap(page, { getSourceStatus: () => "on_break" });

  await filterInstructor(page, "Unavailable");
  await expect(
    page.getByRole("region", {
      name: /^(Affected Learners|Reallocation Pending|Reallocated)$/,
    }),
  ).toBeVisible();
  await expect(page.getByTestId("global-pending")).toBeVisible();
});

for (const previous of ["on_break", "inactive", "suspended", "offboarded"]) {
  test(`${previous} -> active removes unfinished escalations and refreshes every section count`, async ({
    page,
  }) => {
    await page.clock.install();
    let status = previous;
    const requests = await mockedMap(page, {
      getSourceStatus: () => status,
      empty: true,
    });
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (1)",
    );
    await openLearnerView(page, "global-no_replacement");
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    status = "active";
    await page.clock.fastForward(20100);
    for (const [view, label] of [
      ["affected", "Affected Learners"],
      ["pending", "Reallocation Pending"],
      ["reallocated", "Reallocated"],
      ["no_replacement", "No Replacement Found"],
    ])
      await expect(page.getByTestId(`global-${view}`)).toHaveText(
        `${label} (0)`,
      );
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
    expect(
      requests.some((request) =>
        ["reschedule", "overrideAssign", "escalationReschedule"].includes(
          String(request.action),
        ),
      ),
    ).toBe(false);
  });

  test(`${previous} -> active keeps committed replacements in Reallocated without another assignment or search`, async ({
    page,
  }) => {
    await page.clock.install();
    let status = previous;
    const requests = await mockedMap(page, {
      getSourceStatus: () => status,
      getCoverageStage: () => "reallocated",
      withHistory: true,
    });
    await expect(page.getByTestId("global-reallocated")).toHaveText(
      "Reallocated (1)",
    );
    await openLearnerView(page, "global-reallocated");
    await expect(page.getByTestId("reallocated-record")).toHaveCount(1);
    status = "active";
    await page.clock.fastForward(20100);
    await expect(page.getByTestId("global-reallocated")).toHaveText(
      "Reallocated (1)",
    );
    await expect(page.getByTestId("global-pending")).toHaveText(
      "Reallocation Pending (0)",
    );
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (0)",
    );
    // Everything is already on the card: no click/selection needed.
    await expect(page.getByTestId("reallocated-record")).toHaveCount(1);
    await expect(
      page.getByTestId("trainer-reallocation-content"),
    ).toContainText("Replacement");
    expect(
      requests.some((request) =>
        [
          "search",
          "reschedule",
          "overrideAssign",
          "escalationReschedule",
        ].includes(String(request.action)),
      ),
    ).toBe(false);
  });
}

test("reactivation closes the existing panel and clears learner markers on roster refresh", async ({
  page,
}) => {
  let status = "inactive";
  await mockedMap(page, { getSourceStatus: () => status });
  await selectLearner(page);
  status = "active";
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0, {
    timeout: 25000,
  });
  await expect(
    page.getByRole("region", { name: "Reallocation Pending", exact: true }),
  ).toContainText("No learners are awaiting reallocation across instructors.");
  await expect(page.getByTestId("global-pending")).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Affected Learner",
          ).length,
      ),
    )
    .toBe(0);
});
test("permanent source opens read-only replacement and slot options without an assignment", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await expectReplacement(page, /Replacement · 1.8 km/);
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect(
    page.getByTestId("reallocation-availability-matrix"),
  ).toBeVisible();
  expect(writesOf(requests)).toHaveLength(0);
});

test("no replacement keeps the learner visible without repeating case statuses in the details", async ({
  page,
}) => {
  await mockedMap(page, { empty: true });
  // The learner's only affected class has no eligible replacement, so the
  // corrected per-class counts correctly place it under No Replacement
  // Found, not Reallocation Pending.
  await selectLearner(page, "No Replacement Found");
  await expect(page.getByTestId("no-replacement-view-only")).toBeVisible();
  await expect(page.getByTestId("coverage-class-breakdown")).toContainText(
    "No Replacement Found",
  );
  await expect(page.getByTestId("coverage-case-status")).toHaveCount(0);
});

test("On Break learners open eligible instructors directly without a response or deadline", async ({
  page,
}) => {
  const requests = await mockedMap(page, { getSourceStatus: () => "on_break" });
  await selectLearner(page, "Reallocation Pending");
  await expectReplacement(page, /Replacement · 1.8 km/);
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  await expect(
    page.getByText(
      /Response deadline|Awaiting learner preference|PENDING_RESPONSE/,
    ),
  ).toHaveCount(0);
  expect(requests.some((r) => r.action === "search")).toBe(true);
  expect(
    requests.some((r) =>
      ["prepareDecision", "respondDecision", "assign"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("old unscheduled cases are not shown as affected learners", async ({
  page,
}) => {
  const requests = await mockedMap(page, { unscheduled: true });

  await openLearnerView(page, "global-pending");
  await expect(
    page.getByText(
      "No learners are awaiting reallocation across instructors.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveCount(
    0,
  );
  expect(
    requests.some((r) => ["assign", "search"].includes(r.action as string)),
  ).toBe(false);
});

test("learner click opens details at the top instead of below a long list", async ({
  page,
}) => {
  await mockedMap(page, { learnerCount: 12 });

  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await page
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Affected Learner 12" })
    .click();
  const details = page.getByTestId("reallocation-learner-detail");
  await expect(
    details.getByRole("heading", {
      name: "Affected Learner 12's Schedule",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(12);
  await expect
    .poll(() =>
      page
        .getByTestId("trainer-reallocation-content")
        .evaluate((el) => el.scrollTop),
    )
    .toBe(0);
  const back = page.getByRole("button", {
    name: "Back to Reallocation Pending",
    exact: true,
  });
  await expect(back).toBeInViewport();
  await back.click();
  await expect(details).toHaveCount(0);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(12);
  await expect
    .poll(() =>
      page
        .getByTestId("trainer-reallocation-content")
        .evaluate((el) => el.scrollTop),
    )
    .toBe(0);
});

test("affected-class dropdown changes only read-only search, not booking", async ({
  page,
}) => {
  const requests = await mockedMap(page, { classCount: 2 });
  await selectLearner(page);
  await selectReplacement(page, /Replacement · 1.8 km/);
  await page.getByLabel("Affected class", { exact: true }).selectOption("102");
  await expect
    .poll(
      () => requests.filter((r) => r.action === "search").at(-1)?.scheduleId,
    )
    .toBe(102);
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect(
    page.getByTestId("reallocation-availability-matrix"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Assign Trainer & Slot", exact: true }),
  ).toHaveCount(0);
  expect(requests.some((r) => r.action === "assign")).toBe(false);
});

test("undeployed backend shows actionable setup instructions, not an empty learner list", async ({
  page,
}) => {
  await mockedMap(page, { missingBackend: true });

  await openLearnerView(page, "global-pending");
  await expect(page.getByRole("alert")).toContainText(
    "Trainer reallocation backend is not deployed",
  );
  await expect(page.getByRole("alert")).toContainText(
    "verify the coverage/scheduling RPC setup",
  );
  await expect(
    page.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "No learners have affected upcoming classes across instructors.",
      {
        exact: true,
      },
    ),
  ).toBeHidden();
});

for (const failure of [
  {
    name: "stopped local worker",
    status: 503,
    body: { message: "name resolution failed" },
    expected: ["localhost", "127.0.0.1", "[::1]"].includes(apiHostname)
      ? "Local Edge Function worker is unavailable"
      : "name resolution failed",
  },
  {
    name: "missing schema is not confused with a stopped worker",
    status: 503,
    body: {
      code: "TRAINER_REALLOCATION_NOT_CONFIGURED",
      error: "Reallocation migration is missing",
    },
    expected: "Reallocation migration is missing",
  },
  {
    name: "gateway authentication message",
    status: 401,
    body: { message: "Invalid JWT" },
    expected: "Invalid JWT",
  },
]) {
  test(`affected learners shows the actual failure: ${failure.name}`, async ({
    page,
  }) => {
    await mockedMap(page, { backendFailure: failure });

    await openLearnerView(page, "global-pending");
    await expect(page.getByRole("alert")).toContainText(failure.expected);
    await expect(page.getByRole("alert")).not.toContainText(
      "Edge Function returned a non-2xx status code",
    );
    await expect(
      page.getByRole("button", { name: "Retry", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(
        "No learners have affected upcoming classes across instructors.",
        { exact: true },
      ),
    ).toHaveCount(0);
  });
}

for (const status of ["ready", "sent", "delivery_unknown"]) {
  test(`affected learners have no decision messaging controls even with historical ${status} metadata`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, {
      getSourceStatus: () => "on_break",
      getNotificationStatus: () => status,
    });
    await selectLearner(page, "Reallocation Pending");
    const panel = page.getByTestId("affected-learner-detail-pane");
    await expect(panel.getByTestId("learner-decision-status")).toHaveCount(0);
    await expectReplacement(page, /Replacement · 1.8 km/);
    await expect(
      panel.getByText(/WhatsApp|Heltar|Delivery uncertain|template connected/i),
    ).toHaveCount(0);
    await expect(
      panel.getByLabel("Leave start date", { exact: true }),
    ).toHaveCount(0);
    await expect(
      panel.getByLabel("Leave end date", { exact: true }),
    ).toHaveCount(0);
    await expect(
      panel.getByRole("button", { name: /prepare notification/i }),
    ).toHaveCount(0);
    await expect(
      panel.getByRole("button", {
        name: "Refresh decision status",
        exact: true,
      }),
    ).toHaveCount(0);
    expect(
      requests.some((r) =>
        [
          "prepareDecision",
          "respondDecision",
          "assign",
          "retryNotifications",
        ].includes(r.action as string),
      ),
    ).toBe(false);
  });
}

test("permanent reallocation keeps a short status without notification or assignment explanations", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  const status = page.getByTestId("reallocation-learner-detail");
  await expect(status).toContainText(
    "Current trainer is permanently unavailable.",
  );
  for (const text of [
    "no learner approval",
    "Eligible search",
    "No replacement has been",
    "WhatsApp",
    "NEW_INSTRUCTOR",
  ])
    await expect(status).not.toContainText(text);
  await expect(
    page.getByTestId("reallocation-learner-detail"),
  ).not.toContainText("Not requested");
  await expect(
    page.getByTestId("reallocation-learner-detail"),
  ).not.toContainText("Languages: Not recorded");
  expect(
    requests.some((r) =>
      ["prepareDecision", "assign", "retryNotifications"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
  await expect(
    page.getByLabel("Leave start date", { exact: true }),
  ).toHaveCount(0);
});

test("historical keep-same choices no longer block direct search for any affected class", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    classCount: 2,
    getSourceStatus: () => "on_break",
    getDecisionState: () => "SAME_INSTRUCTOR",
  });
  await selectLearner(page, "Reallocation Pending");
  await expectReplacement(page, /Replacement · 1.8 km/);
  await page.getByLabel("Affected class", { exact: true }).selectOption("102");
  await expect
    .poll(() =>
      requests.some((r) => r.action === "search" && r.scheduleId === 102),
    )
    .toBe(true);
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  expect(
    requests.some((r) =>
      ["assign", "respondDecision", "prepareDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("pending metadata needs no preference refresh before direct reallocation", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    getDecisionState: () => "PENDING_RESPONSE",
  });
  await selectLearner(page, "Reallocation Pending");
  await expectReplacement(page, /Replacement · 1.8 km/);
  await expect(
    page.getByRole("button", { name: "Refresh decision status" }),
  ).toHaveCount(0);
  expect(requests.some((r) => r.action === "search")).toBe(true);
  expect(
    requests.some((r) =>
      ["assign", "prepareDecision", "respondDecision", "myDecisions"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("historical decisions no longer split affected learners, history or direct reallocation", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    learnerCount: 3,
    classCount: 2,
    withHistory: true,
    getLearnerDecisionState: (i) =>
      ["SAME_INSTRUCTOR", "PENDING_RESPONSE", "NEW_INSTRUCTOR"][i],
  });

  await filterInstructor(page, "Unavailable");
  const affected = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(affected.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(
    affected.getByText(
      "Pending-response and keep-same learners with affected upcoming classes. Replacement search is not available in this view.",
      { exact: true },
    ),
  ).toHaveCount(0);
  await expect(affected).not.toContainText("Keep same instructor");
  await expect(affected).not.toContainText("Pending response");
  await expect(affected.getByTestId("reallocation-history")).toHaveCount(0);
  await expect(
    affected.getByText("Existing history", { exact: true }),
  ).toHaveCount(0);
  await expect(
    affected.getByRole("button", { name: "History", exact: true }),
  ).toHaveCount(0);
  await expect(
    affected
      .getByTestId("trainer-learner-row")
      .filter({ hasText: "New instructor" }),
  ).toHaveCount(0);
  // Affected Learners is overview only: no instructor selection, schedule or
  // reallocation opens from here.
  // The list pane has no selection: no instructor picker or detail opens.
  await expect(page.getByTestId("reallocation-instructor-picker")).toHaveCount(
    0,
  );
  await expect(
    affected.getByTestId("classification-pending").first(),
  ).toBeVisible();
  // Background classification searches run for the overview chips; no
  // selection, assignment or messaging action is ever taken from here.
  expect(requests.some((r) => r.action === "search")).toBe(true);
  expect(
    requests.some((r) =>
      ["assign", "reschedule", "overrideAssign"].includes(String(r.action)),
    ),
  ).toBe(false);
  await openLearnerView(page, "global-pending");
  const reallocation = page.getByRole("region", {
    name: "Reallocation Pending",
    exact: true,
  });
  await expect(affected).toHaveCount(0);
  await expect(reallocation.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(
    reallocation.getByTestId("trainer-learner-row").last(),
  ).toContainText("Affected Learner 3");
  await expect(
    reallocation.getByTestId("trainer-learner-decision"),
  ).toHaveCount(0);
  await expect(reallocation).not.toContainText("Keep same instructor");
  await expect(reallocation).not.toContainText("Pending response");
  await expect(
    reallocation.getByText(
      "Only learners with NEW_INSTRUCTOR and affected upcoming classes. Existing eligible-instructor search is available; no assignments or bookings are made.",
      { exact: true },
    ),
  ).toHaveCount(0);
  await expect(reallocation.getByTestId("reallocation-history")).toHaveCount(0);
  await expect(
    reallocation.getByText("Existing history", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await reallocation.getByTestId("trainer-learner-row").last().click();
  await expectReplacement(page, /Replacement · 1.8 km/);
  await expect(
    page.getByLabel("Affected class", { exact: true }).locator("option"),
  ).toHaveCount(3);
  expect(
    requests.some((r) => r.action === "search" && r.scheduleId === 121),
  ).toBe(true);
  await filterInstructor(page, "Unavailable");
  await expect(affected.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(
    page.getByText("Eligible replacement instructors", { exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Affected Learner 3",
          ).length,
      ),
    )
    .toBe(0);
  expect(
    requests.some((r) =>
      ["assign", "retryNotifications", "prepareDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("inactive instructor learners appear in both views without learner approval", async ({
  page,
}) => {
  const requests = await mockedMap(page, { learnerCount: 2 });

  await filterInstructor(page, "Unavailable");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(2);
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(2);
  await page.getByTestId("trainer-learner-row").first().click();
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer is permanently unavailable.",
  );
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  await expectReplacement(page, /Replacement · 1.8 km/);
  expect(
    requests.some((r) =>
      ["assign", "respondDecision"].includes(r.action as string),
    ),
  ).toBe(false);
});

for (const view of ["Affected Learners", "Reallocation Pending"]) {
  test(`${view} has a proper empty state for an available instructor`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, { active: true });

    await openLearnerView(
      page,
      view === "Affected Learners" ? "global-affected" : "global-pending",
    );
    const panel = page.getByRole("region", { name: view, exact: true });
    await expect(panel.getByRole("status")).toContainText(
      view === "Affected Learners"
        ? "No learners have affected upcoming classes"
        : "No learners are awaiting reallocation",
    );
    await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(0);
    expect(
      requests.some((r) => ["search", "assign"].includes(r.action as string)),
    ).toBe(false);
  });
  test(`${view} shows loading before the existing affected query resolves`, async ({
    page,
  }) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mockedMap(page, { affectedGate: () => gate });

    await openLearnerView(
      page,
      view === "Affected Learners" ? "global-affected" : "global-pending",
    );
    const panel = page.getByRole("region", { name: view, exact: true });
    await expect(panel.getByRole("status")).toContainText(`Loading ${view}`);
    await expect(
      panel.getByText(/No learners|No pending-response/),
    ).toHaveCount(0);
    release();
    await expect(
      panel.getByText(`Loading ${view}…`, { exact: true }),
    ).toHaveCount(0);
  });
  test(`${view} retains the existing error and Retry state, not a false empty list`, async ({
    page,
  }) => {
    await mockedMap(page, {
      backendFailure: { status: 503, body: { error: "Local test error" } },
    });

    await openLearnerView(
      page,
      view === "Affected Learners" ? "global-affected" : "global-pending",
    );
    const panel = page.getByRole("region", { name: view, exact: true });
    await expect(panel.getByRole("alert")).toContainText("Local test error");
    await expect(
      panel.getByRole("button", { name: "Retry", exact: true }),
    ).toBeVisible();
    await expect(
      panel.getByText(/No learners|No pending-response/),
    ).toHaveCount(0);
  });
}

test("selecting another instructor clears the previous learner view without leaking its learners", async ({
  page,
}) => {
  const other = extraContext(1, "inactive");
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [other],
  });
  await selectLearner(page, "Reallocation Pending");
  await expectReplacement(page, /Replacement · 1.8 km/);
  const searches = requests.filter((r) => r.action === "search").length;
  await filterInstructor(page, "Global instructor 1");
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);

  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "Global learner 1",
  );
  await expect(page.getByTestId("trainer-learner-row")).not.toContainText(
    "Affected Learner",
  );
  expect(requests.filter((r) => r.action === "search").length).toBe(searches);
});
test("learner controls precede their shared content and reuse discovery across views", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (1)",
  );
  const before = requests.filter((r) => r.action === "affected").length;
  const tabs = await page.getByTestId("global-learner-actions").boundingBox();
  // Affected Learners lists on the right, with no sidebar content under the controls.
  await expect(page.getByTestId("reallocation-sidebar-content")).toHaveCount(0);
  await openLearnerView(page, "global-pending");
  const content = await page
    .getByTestId("reallocation-sidebar-content")
    .boundingBox();
  expect(tabs.y + tabs.height).toBeLessThanOrEqual(content.y);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  expect(requests.filter((r) => r.action === "affected").length).toBe(before);
});

test("global Affected Learners includes all relevant source contexts, independent of map filters and polygons", async ({
  page,
}) => {
  const keep = extraContext(1, "on_break", "SAME_INSTRUCTOR");
  const leave = extraContext(2, "active", "PENDING_RESPONSE");
  const permanent = extraContext(3, "inactive", "NEW_INSTRUCTOR");
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [keep, leave, permanent],
    unmappedInstructorIds: [keep.instructor.id_instructor],
  });
  // The global queue includes every source, regardless of polygon ownership.
  await openLearnerView(page, "global-affected");
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(4);
  await expect(
    panel
      .getByTestId("trainer-learner-row")
      .filter({ hasText: "New instructor" }),
  ).toHaveCount(0);
  await expect(
    panel.locator(`[data-instructor-id="${keep.instructor.id_instructor}"]`),
  ).toHaveCount(1);
  await expect(
    panel.locator(`[data-instructor-id="${leave.instructor.id_instructor}"]`),
  ).toHaveCount(1);
  // Overview only: no detail opens from here; the row shows basic info.
  await expect(
    panel
      .getByTestId("trainer-learner-row")
      .filter({ hasText: "Global learner 2" }),
  ).toContainText("Global instructor 2");
  // The list pane has no selection: no instructor picker or detail opens.
  await expect(page.getByTestId("reallocation-instructor-picker")).toHaveCount(
    0,
  );
  // The same learner/class detail is available from Reallocation Pending.
  await openLearnerView(page, "global-pending");
  await page
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 2" })
    .click();
  const detail = page.getByTestId("affected-learner-detail-pane");
  await expect(detail.getByTestId("reallocation-learner-detail")).toContainText(
    /Trainer name\s*Global instructor 2/,
  );
  await expect(detail.getByTestId("reallocation-learner-detail")).toContainText(
    "Global pickup 2",
  );
  await expect(
    detail.getByLabel("Affected class", { exact: true }),
  ).toHaveValue("202");
  expect(
    requests.some((r) =>
      ["assign", "respondDecision", "prepareDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("global Reallocation includes forced-new and explicit-new learners and keeps the selected original source", async ({
  page,
}) => {
  const permanent = extraContext(1, "inactive", "NEW_INSTRUCTOR");
  const explicit = extraContext(2, "active", "NEW_INSTRUCTOR");
  const keep = extraContext(3, "on_break", "SAME_INSTRUCTOR");
  const requests = await mockedMap(page, {
    extraContexts: [permanent, explicit, keep],
  });
  await openLearnerView(page, "global-pending");
  const panel = page.getByRole("region", {
    name: "Reallocation Pending",
    exact: true,
  });
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(4);
  await expect(panel).not.toContainText("Keep same instructor");
  await panel
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 1" })
    .click();
  await expect(panel.getByTestId("learner-decision-status")).toHaveCount(0);
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "Current trainer is permanently unavailable.",
  );
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    /Trainer name\s*Global instructor 1/,
  );
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "201",
  );
  await expectReplacement(page, /Replacement · 1.8 km/);
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    /Trainer name\s*Global instructor 1/,
  );
  expect(
    requests.some((r) => r.action === "search" && r.scheduleId === 201),
  ).toBe(true);
  expect(
    requests.some((r) =>
      ["assign", "respondDecision", "retryNotifications"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("the same learner under two original instructors has separate rows and classes, with one shared detail UI", async ({
  page,
}) => {
  const same = extraContext(1, "on_break", "SAME_INSTRUCTOR", true);
  await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [same],
  });
  await openLearnerView(page, "global-affected");
  const rows = page.getByTestId("trainer-learner-row");
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (1)",
  );
  await expect(
    page.getByRole("heading", { name: "Affected Learners (1)", exact: true }),
  ).toBeVisible();
  // Overview only: two rows, distinct per original instructor, no detail.
  await expect(
    rows.and(
      page.locator(`[data-instructor-id="${same.instructor.id_instructor}"]`),
    ),
  ).toContainText("Global instructor 1");
  await expect(
    rows.and(page.locator(`[data-instructor-id="${source}"]`)),
  ).toContainText("Unavailable");
  // The list pane has no selection: no instructor picker or detail opens.
  await expect(page.getByTestId("reallocation-instructor-picker")).toHaveCount(
    0,
  );
  // The shared detail UI (same learner, two original instructors) is in
  // Reallocation Pending.
  await openLearnerView(page, "global-pending");
  const pendingRows = page.getByTestId("trainer-learner-row");
  await pendingRows
    .and(
      page.locator(`[data-instructor-id="${same.instructor.id_instructor}"]`),
    )
    .click();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "201",
  );
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    /Trainer name\s*Global instructor 1/,
  );
  await page
    .getByRole("button", { name: "Back to Reallocation Pending", exact: true })
    .click();
  await pendingRows
    .and(page.locator(`[data-instructor-id="${source}"]`))
    .click();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "101",
  );
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    /Trainer name\s*Unavailable/,
  );
});
test("local coverage identifies its database without linking back to the page it is on", async ({
  page,
}) => {
  await mockedMap(page);
  if (["localhost", "127.0.0.1", "[::1]"].includes(apiHostname)) {
    await expect(page.getByTestId("coverage-data-source")).toContainText(
      "Local database",
    );
    await expect(
      page.getByTestId("coverage-data-source").getByRole("link"),
    ).toHaveCount(0);
  }
});

test("refreshing affected classes removes old appointments and replaces five classes with only the two current source records", async ({
  page,
}) => {
  await page.clock.install();
  let refreshed = false;
  await mockedMap(page, {
    classCount: 5,
    getCurrentScheduleIds: () => (refreshed ? [101, 102] : null),
    getScheduleState: (id) =>
      refreshed
        ? {
            date: id === 101 ? "2030-01-07" : "2030-01-08",
            start_time: "17:00:00",
            end_time: "18:00:00",
          }
        : id === 103
          ? { date: "2030-01-24" }
          : {},
  });
  await selectLearner(page);
  const classes = page.getByLabel("Affected class", { exact: true });
  await expect(classes.locator('option:not([value=""])')).toHaveCount(5);
  await expect(classes).toContainText("2030-01-24");
  refreshed = true;
  await page.clock.runFor(21000);
  await expect(classes.locator('option:not([value=""])')).toHaveCount(2);
  await expect(classes).not.toContainText("2030-01-24");
  await expect(classes.locator('option[value="101"]')).toHaveText(
    "2030-01-07 · 17:00–18:00 IST",
  );
  await expect(classes.locator('option[value="102"]')).toHaveText(
    "2030-01-08 · 17:00–18:00 IST",
  );
  await page
    .getByRole("button", { name: "Back to Reallocation Pending", exact: true })
    .click();
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "Affected Learner",
  );
  await page.getByTestId("trainer-learner-row").click();
  await expect(
    page
      .getByLabel("Affected class", { exact: true })
      .locator('option:not([value=""])'),
  ).toHaveCount(2);
});

test("switching affected lessons uses each class's assigned instructor, search and reschedule identity", async ({
  page,
}) => {
  const other = extraContext(1);
  other.learners = [];
  const otherId = other.instructor.id_instructor;
  const requests = await mockedMap(page, {
    classCount: 2,
    extraContexts: [other],
    getDetectionSignal: () => ({
      reschedule_count: 3,
      trainer_missed_count: 1,
      is_affected: true,
    }),
    getScheduleState: (id) => (id === 102 ? { instructor_id: otherId } : {}),
    getSearchCandidates: (id) => [
      {
        id: replacement,
        name: id === 102 ? "Replacement for B" : "Replacement for A",
        distanceKm: 1.8,
        slots: [{ ...newSlot, date: id === 102 ? "2030-01-03" : oldSlot.date }],
        compatibility: "Verified service area · active · valid slots",
      },
    ],
    conflict: true,
  });
  await selectLearner(page);
  const detail = page.getByTestId("reallocation-learner-detail");
  const classes = detail.getByLabel("Affected class", { exact: true });
  const current = detail.getByTestId("trainer-current-name");
  await expect(classes).toHaveValue("101");
  await expect(classes.locator("option")).toHaveCount(3);
  await expect(current).toHaveText("Unavailable");
  await expect(detail.getByTestId("coverage-detection")).toContainText(
    "3 reschedule(s)",
  );
  await expect(detail).toContainText(
    "Current trainer is permanently unavailable.",
  );
  await selectReplacement(page, /Replacement for A ·/);
  await detail.getByRole("button", { name: /^Select / }).click();
  await chooseChangeReason(detail, { context: "Reason for A only" });

  await classes.selectOption("102");
  await expect(current).toHaveText("Global instructor 1");
  await expect(detail).not.toContainText(
    "Current trainer is permanently unavailable.",
  );
  await expect(detail).toContainText(/Vehicle\s*Global car 1/);
  await expect(detail.getByTestId("coverage-detection")).toHaveCount(0);
  await expect(detail.getByTestId("replacement-slots")).toHaveCount(0);
  await expect(detail.getByLabel("Change reason", { exact: true })).toHaveCount(
    0,
  );
  await expect(
    detail.getByRole("button", { name: /Replacement for A ·/ }),
  ).toHaveCount(0);
  await expect(
    detail.getByRole("button", {
      name: /^(Reallocate|Reschedule) Class$/,
      exact: true,
    }),
  ).toBeDisabled();
  await selectReplacement(page, /Replacement for B ·/);
  await detail.getByRole("button", { name: /^Select / }).click();
  await expect(detail.getByLabel("Change reason", { exact: true })).toHaveValue(
    "",
  );
  await expect(
    detail.getByLabel("Change context", { exact: true }),
  ).toHaveValue("");
  await chooseChangeReason(detail, { context: "Unsaved reason for B" });

  await classes.selectOption("101");
  await expect(current).toHaveText("Unavailable");
  await expect(detail).not.toContainText(/Vehicle\s*Global car 1/);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(detail.getByTestId("replacement-slots")).toHaveCount(0);
  await expectReplacement(page, /Replacement for A ·/);
  // Switching back and forth must never retain the other class's instructor.
  for (const [id, name] of [
    ["102", "Global instructor 1"],
    ["101", "Unavailable"],
    ["102", "Global instructor 1"],
  ]) {
    await classes.selectOption(id);
    await expect(current).toHaveText(name);
  }
  await selectReplacement(page, /Replacement for B ·/);
  await detail.getByRole("button", { name: /^Select / }).click();
  await expect(detail.getByLabel("Change reason", { exact: true })).toHaveValue(
    "",
  );
  await chooseChangeReason(detail, { context: "Reason for B only" });
  await detail
    .getByRole("button", {
      name: /^(Reallocate|Reschedule) Class$/,
      exact: true,
    })
    .click();
  await expect(page.getByRole("alert")).toContainText("Availability changed");
  expect(requests.find((r) => r.action === "reschedule")).toMatchObject({
    scheduleId: 102,
    changeReason: {
      reasonCode: "trainer_unavailable",
      responsibleParty: "unknown",
      note: "Reason for B only",
    },
    expected: { id: 102, instructor_id: otherId, date: "2030-01-03" },
  });
  expect(
    requests.filter((r) => r.action === "search").map((r) => r.scheduleId),
  ).toEqual(expect.arrayContaining([101, 102]));
});

for (const view of ["Reallocation Pending", "Affected Learners"])
  test(`an awaiting-confirmation lesson displays its actual assigned instructor without searching it again in ${view}`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, {
      classCount: 2,
      getScheduleState: (id) =>
        id === 102 ? { instructor_id: replacement } : {},
      unconfirmedScheduleIds: [102],
    });
    await selectLearner(page, view);
    const detail = page.getByTestId("reallocation-learner-detail");
    const classes = detail.getByLabel("Affected class", { exact: true });
    await expect(detail.getByTestId("trainer-current-name")).toHaveText(
      "Unavailable",
    );
    await classes.selectOption("102");
    await expect(detail.getByTestId("trainer-current-name")).toHaveText(
      "Replacement",
    );
    await expect(detail).toContainText(
      "The existing instructor assignment is not yet complete.",
    );
    await expect(detail).not.toContainText(
      "Current trainer is permanently unavailable.",
    );
    await expect(
      detail.getByRole("heading", {
        name: "Eligible Replacement Instructors",
        exact: true,
      }),
    ).toHaveCount(0);
    expect(
      requests.some((r) => r.action === "search" && r.scheduleId === 102),
    ).toBe(false);
    await classes.selectOption("101");
    await expect(detail.getByTestId("trainer-current-name")).toHaveText(
      "Unavailable",
    );
    await expectReplacement(page, /Replacement · 1.8 km/);
  });

test("an unknown selected-class instructor never falls back to another lesson's trainer", async ({
  page,
}) => {
  await mockedMap(page, {
    classCount: 2,
    getScheduleState: (id) =>
      id === 102
        ? { instructor_id: "10000000-0000-4000-8000-000000000099" }
        : {},
  });
  await selectLearner(page);
  const detail = page.getByTestId("reallocation-learner-detail");
  await detail
    .getByLabel("Affected class", { exact: true })
    .selectOption("102");
  await expect(detail.getByTestId("trainer-current-name")).toHaveText(
    "Instructor not found",
  );
  await expect(detail).not.toContainText(
    "Current trainer is permanently unavailable.",
  );
});
test("instructor-specific learners remain scoped when using the global cached data", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [extraContext(1)],
  });
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(2);
  const before = requests.filter((r) => r.action === "affected").length;
  await filterInstructor(page, "Global instructor 1");
  await expect(page.getByTestId("reallocation-focus")).toContainText(
    "Global instructor 1",
  );
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "Global learner 1",
  );
  expect(requests.filter((r) => r.action === "affected").length).toBe(before);
  await page.getByRole("button", { name: "Show all instructors" }).click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(2);
  // The same instructor scoping applies to Reallocation Pending, where a
  // row's class detail actually opens. (The filter combobox itself only
  // renders on Affected Learners; the chosen instructor carries over.)
  await filterInstructor(page, "Global instructor 1");
  await openLearnerView(page, "global-pending");
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "201",
  );
});

test("switching global source details never restores messaging controls", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [extraContext(1)],
  });
  // Affected Learners is overview only; verify the safety net on the actual
  // detail view (Reallocation Pending) instead.
  await openLearnerView(page, "global-pending");
  for (const name of ["Global learner 1", "Affected Learner"]) {
    await page
      .getByTestId("trainer-learner-row")
      .filter({ hasText: name })
      .click();
    const detail = page.getByTestId("reallocation-learner-detail");
    await expect(detail.getByText(/WhatsApp|Heltar/i)).toHaveCount(0);
    await expect(detail.getByLabel(/Leave (start|end) date/)).toHaveCount(0);
    await expect(
      detail.getByRole("button", { name: /prepare notification/i }),
    ).toHaveCount(0);
    await page
      .getByRole("button", {
        name: "Back to Reallocation Pending",
        exact: true,
      })
      .click();
  }
  expect(
    requests.some((r) =>
      ["prepareDecision", "myDecisions", "assign", "respondDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("partial global failures show healthy results and retry only failed instructors", async ({
  page,
}) => {
  const failed = extraContext(1);
  let failures = [failed.instructor.id_instructor];
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [failed, extraContext(2)],
    getFailingInstructorIds: () => failures,
  });
  await openLearnerView(page, "global-affected");
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(panel.getByRole("alert")).toContainText(
    "1 instructor(s) could not be loaded",
  );
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(2);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (—)",
  );
  const sourceRequests = requests.filter(
    (r) => r.action === "affected" && r.instructorId === source,
  ).length;
  failures = [];
  await panel.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (3)",
  );
  expect(
    requests.filter((r) => r.action === "affected" && r.instructorId === source)
      .length,
  ).toBe(sourceRequests);
});

test("143-instructor discovery uses twelve HTTP requests and reuses them in every section", async ({
  page,
}) => {
  await page.clock.install();
  const batches: string[][] = [];
  page.on("request", (request) => {
    if (
      request.url().includes("/functions/v1/trainer-reallocation") &&
      request.method() === "POST"
    ) {
      const body = request.postDataJSON();
      if (body.action === "affectedBatch") batches.push(body.instructorIds);
    }
  });
  await mockedMap(page, {
    extraContexts: Array.from({ length: 141 }, (_, i) => ({
      ...extraContext(i + 1),
      learners: [],
    })),
  });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (1)",
  );
  expect(batches).toHaveLength(12);
  expect(new Set(batches.flat()).size).toBe(143);
  for (const view of ["affected", "pending", "reallocated", "no_replacement"]) {
    await openLearnerView(page, `global-${view}`);
    await expect(
      page.getByTestId("trainer-reallocation-content"),
    ).toBeVisible();
  }
  expect(batches).toHaveLength(12);
  await page.clock.fastForward(20100);
  await expect.poll(() => batches.flat().length).toBe(286);
  expect(batches.length).toBeLessThanOrEqual(24);
});

test("independent lists and counts do not wait for slow class eligibility, without guessing Pending or No Replacement", async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await mockedMap(page, { searchGate: () => gate });
    await expect(page.getByTestId("global-affected")).toHaveText(
      "Affected Learners (1)",
    );
    await expect(page.getByTestId("global-reallocated")).toHaveText(
      "Reallocated (0)",
    );
    await expect(page.getByTestId("global-pending")).toHaveText(
      "Reallocation Pending (—)",
    );
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (—)",
    );
    await openLearnerView(page, "global-affected");
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    release();
    await expect(page.getByTestId("global-pending")).toHaveText(
      "Reallocation Pending (1)",
    );
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (0)",
    );
  } finally {
    release();
  }
});
test("count discovery limits concurrency and continues across learner tabs", async ({
  page,
}) => {
  let release;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = await mockedMap(page, {
    extraContexts: [1, 2, 3, 4, 5].map((n) => extraContext(n)),
    affectedGate: () => gate,
  });
  await expect
    .poll(() => requests.filter((r) => r.action === "affected").length)
    .toBe(4);
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (—)",
  );
  release();
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (6)",
  );
  expect(requests.filter((r) => r.action === "affected").length).toBe(7);
});

test("switching global views clears selected learner, replacement and location overlays", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    extraContexts: [
      extraContext(1, "on_break", "SAME_INSTRUCTOR"),
      extraContext(2, "inactive", "NEW_INSTRUCTOR"),
    ],
  });
  await openLearnerView(page, "global-pending");
  await page
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 2" })
    .click();
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Global learner 2",
          ).length,
      ),
    )
    .toBe(0);
  const searches = requests.filter((r) => r.action === "search").length;
  await openLearnerView(page, "global-affected");
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__coverageMapObjects.filter(
            (o) => o.map && o.options.title === "Learner: Global learner 2",
          ).length,
      ),
    )
    .toBe(0);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(3);
  expect(requests.filter((r) => r.action === "search").length).toBe(searches);
  // The same clearing behaviour applies in Reallocation Pending, where a row
  // actually opens instructor selection.
  await openLearnerView(page, "global-pending");
  await page
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 1" })
    .click();
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  await expectReplacement(page, /Replacement · 1.8 km/);
  expect(
    requests.some((r) => r.action === "search" && r.scheduleId === 201),
  ).toBe(true);
});

test("Affected Learners list shows names only, with no instructor-selection or reallocation entry point", async ({
  page,
}) => {
  const current = extraContext(1, "on_break", "PENDING_RESPONSE");
  const location =
    "123 Example Street, Example Layout, Near Example School, Bangalore, Karnataka 560001, India";
  current.learners[0].learner.pick_up_location = location;
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    extraContexts: [current],
  });
  await openLearnerView(page, "global-affected");
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  const row = panel
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 1" });
  await expect(row).toBeVisible();
  await expect(row.getByTestId("trainer-learner-name")).toHaveText(
    "Global learner 1",
  );
  await expect(row.getByTestId("trainer-current-name")).toHaveText(
    "Global instructor 1",
  );
  await expect(row.getByTestId("classification-pending")).toBeVisible();
  const testInfo = test.info();
  await testInfo.attach("affected-overview-row", {
    body: await panel.screenshot(),
    contentType: "image/png",
  });
  // No instructor selection, schedule or reallocation entry point here.
  await expect(
    row.getByRole("button", { name: /Current trainer/ }),
  ).toHaveCount(0);
  // The list pane has no selection: no instructor picker or detail opens.
  await expect(page.getByTestId("reallocation-instructor-picker")).toHaveCount(
    0,
  );
  // The avatar still opens Customer Details (basic learner info, not reallocation).
  await row.getByTestId("trainer-learner-profile").click();
  await expect(
    page.getByRole("dialog", { name: "Customer Details", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  expect(writesOf(requests)).toHaveLength(0);
  // Background classification search runs regardless (for the overview chip);
  // nothing here opens a selection/assignment flow.
  expect(requests.some((r) => r.action === "search")).toBe(true);
});

test("Reallocation Pending list shows names only and opens complete learner/current trainer details", async ({
  page,
}) => {
  const current = extraContext(1, "inactive", "NEW_INSTRUCTOR");
  const location =
    "123 Example Street, Example Layout, Near Example School, Bangalore, Karnataka 560001, India";
  current.learners[0].learner.pick_up_location = location;
  const requests = await mockedMap(page, {
    getSourceStatus: () => "inactive",
    extraContexts: [current],
  });
  await openLearnerView(page, "global-pending");
  const panel = page.getByRole("region", {
    name: "Reallocation Pending",
    exact: true,
  });
  const row = panel
    .getByTestId("trainer-learner-row")
    .filter({ hasText: "Global learner 1" });
  await expect(row).toBeVisible();
  await expect(row.getByTestId("trainer-learner-name")).toHaveText(
    "Global learner 1",
  );
  await expect(row).toContainText("Global learner 1");
  await expect(row).toHaveAttribute(
    "title",
    "Current trainer: Global instructor 1",
  );
  await expect(row.getByTestId("trainer-learner-name")).toHaveCSS(
    "font-weight",
    "500",
  );
  await expect(row.getByTestId("trainer-current-name")).toHaveCount(0);
  await expect(row.getByTestId("trainer-learner-location")).toHaveCount(0);
  expect(writesOf(requests)).toHaveLength(0);
  const testInfo = test.info();
  await testInfo.attach("pending-compact-cards", {
    body: await panel.screenshot(),
    contentType: "image/png",
  });
  await row.click();
  const detail = page.getByTestId("reallocation-learner-detail");
  await detail
    .getByText("Learner and affected class details", { exact: true })
    .click();
  await expect(detail.getByText(location, { exact: true })).toBeVisible();
  await expect(detail).toContainText(/Classes remaining\s*6 lesson hours/);
  await expect(detail.getByTestId("trainer-learner-name")).toHaveCSS(
    "font-weight",
    "600",
  );
  // The trainer name is a labelled tile value (medium weight).
  await expect(detail.getByTestId("trainer-current-name")).toHaveCSS(
    "font-weight",
    "500",
  );
  await expect(detail.getByTestId("learner-decision-status")).toHaveCount(0);
  await expectReplacement(page, /Replacement · 1.8 km/);
  expect(requests.some((r) => r.action === "assign")).toBe(false);
  expect(requests.some((r) => r.action === "search")).toBe(true);
});

test("temporary source details show eligible instructors without a learner-choice box", async ({
  page,
}) => {
  await mockedMap(page, {
    getSourceStatus: () => "on_break",
    getDecisionState: () => "NEW_INSTRUCTOR",
  });
  await selectLearner(page);
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  const status = page.getByTestId("reallocation-learner-detail");
  await expect(status).not.toContainText("Learner requested a new instructor.");
  for (const text of [
    "permanently unavailable",
    "Eligible search",
    "No replacement has been",
    "WhatsApp",
  ])
    await expect(status).not.toContainText(text);
  await expect(
    page.getByTestId("reallocation-learner-detail"),
  ).not.toContainText("Original class duration is preserved");
  await expect(
    page.getByTestId("reallocation-learner-detail"),
  ).not.toContainText("Existing map filters still apply");
  await expect(
    page.getByRole("combobox", {
      name: "Select replacement instructor",
      exact: true,
    }),
  ).not.toContainText("Verified service area");
});

test.describe("clear IST replacement slots", () => {
  test.use({ timezoneId: "America/Los_Angeles" });

  test("all 30 returned alternatives remain available, sorted and grouped by date without a 20-slot cut-off", async ({
    page,
  }) => {
    const starts = ["07:30", "08:00", "08:30", "09:00", "09:30"];
    const ends = ["08:30", "09:00", "09:30", "10:00", "10:30"];
    const slots = Array.from({ length: 30 }, (_, i) => ({
      ...newSlot,
      date: `2030-01-${String(2 + Math.floor(i / 5)).padStart(2, "0")}`,
      start_time: starts[i % 5],
      end_time: ends[i % 5],
    })).reverse();
    const requests = await mockedMap(page, { replacementSlots: slots });
    await selectLearner(page);
    await selectReplacement(page);
    const available = page.getByTestId("reallocation-learner-times");
    const startButtons = available.getByTestId("replacement-slot-time");
    await expect(startButtons).toHaveCount(30);
    const rendered = await startButtons.evaluateAll((nodes) =>
      nodes.map(
        (n) =>
          n.getAttribute("data-date") +
          "|" +
          n.getAttribute("data-start") +
          "|" +
          n.getAttribute("data-end"),
      ),
    );
    expect([...rendered].sort()).toEqual(
      slots.map((s) => s.date + "|" + s.start_time + "|" + s.end_time).sort(),
    );
    expect([...new Set(rendered.map((s) => s.split("|")[0]))]).toEqual([
      "2030-01-02",
      "2030-01-03",
      "2030-01-04",
      "2030-01-05",
      "2030-01-06",
      "2030-01-07",
    ]);
    await expect(startButtons.first()).toHaveAttribute(
      "title",
      "Wed, 02 Jan, 2030 · 7:30 AM – 8:30 AM IST — Available for this instructor at this time",
    );
    await expect(startButtons.nth(1)).toHaveAttribute(
      "title",
      "Wed, 02 Jan, 2030 · 8:00 AM – 9:00 AM IST — Available for this instructor at this time",
    );
    await expect(startButtons.last()).toBeEnabled();
    expect(writesOf(requests)).toHaveLength(0);
  });

  test("AM/PM, midnight and original two-hour ranges are shown without browser timezone shifts or merging", async ({
    page,
  }) => {
    const slots = [
      { ...newSlot, start_time: "10:30", end_time: "12:30" },
      { ...newSlot, start_time: "12:00", end_time: "14:00" },
      { ...newSlot, start_time: "00:00", end_time: "02:00" },
      { ...newSlot, start_time: "22:00", end_time: "24:00" },
    ];
    await mockedMap(page, {
      classEndTime: "12:00:00",
      replacementSlots: slots,
    });
    await selectLearner(page);
    await selectReplacement(page, /Replacement · 1.8 km/);
    const available = page.getByTestId("reallocation-learner-times");
    await expect(available.getByTestId("replacement-slot-time")).toHaveCount(4);
    expect(
      await available
        .getByTestId("replacement-slot-time")
        .evaluateAll((nodes) => nodes.map((n) => n.getAttribute("title"))),
    ).toEqual([
      "Wed, 02 Jan, 2030 · 12:00 AM – 2:00 AM IST — Available for this instructor at this time",
      "Wed, 02 Jan, 2030 · 10:30 AM – 12:30 PM IST — Available for this instructor at this time",
      "Wed, 02 Jan, 2030 · 12:00 PM – 2:00 PM IST — Available for this instructor at this time",
      "Wed, 02 Jan, 2030 · 10:00 PM – 12:00 AM (+1 day) IST — Available for this instructor at this time",
    ]);
    await expect(available).not.toContainText(
      "Slot booking and assignment are not part",
    );
    await expect(
      page.getByRole("button", { name: "Assign Trainer & Slot", exact: true }),
    ).toHaveCount(0);
  });
});

for (const empty of [false, true]) {
  test(`Reallocation has no decision refresh button with ${empty ? "no" : "available"} eligible instructors`, async ({
    page,
  }) => {
    await mockedMap(page, { empty });
    await selectLearner(
      page,
      empty ? "No Replacement Found" : "Reallocation Pending",
    );
    const panel = page.getByRole("region", {
      name: empty ? "No Replacement Found" : "Reallocation Pending",
      exact: true,
    });
    await expect(page.getByTestId("reallocation-learner-detail")).toBeVisible();
    await expect(
      panel.getByRole("button", {
        name: "Refresh decision status",
        exact: true,
      }),
    ).toHaveCount(0);
    if (empty)
      await expect(page.getByTestId("no-replacement-view-only")).toBeVisible();
    else await expectReplacement(page, /Replacement · 1.8 km/);
  });
}

test("dismissing the instructor dropdown returns focus and retains the learner and affected class", async ({
  page,
}) => {
  const requests = await mockedMap(page, { classCount: 2 });
  await selectLearner(page);
  await page.getByLabel("Affected class", { exact: true }).selectOption("102");
  await selectReplacement(page);
  const picker = page.getByRole("combobox", {
    name: "Select replacement instructor",
    exact: true,
  });
  await expect(page.getByTestId("reallocation-learner-times")).toBeVisible();
  const searches = requests.filter((r) => r.action === "search").length;
  await picker.click();
  await page.keyboard.press("Escape");
  await expect(picker).toBeFocused();
  await expect(
    page
      .getByTestId("reallocation-learner-detail")
      .getByTestId("trainer-learner-name"),
  ).toContainText("Affected Learner");
  await expect(page.getByTestId("trainer-current-name")).toHaveText(
    "Unavailable",
  );
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "102",
  );
  expect(requests.filter((r) => r.action === "search")).toHaveLength(searches);
  expect(writesOf(requests)).toHaveLength(0);
});

for (const view of ["affected", "pending"] as const) {
  test(`${view} recovers a timed-out list using Retry rather than staying on Loading forever`, async ({
    page,
  }) => {
    await page.clock.install();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests = await mockedMap(page, {
      getSourceStatus: () => (view === "affected" ? "on_break" : "inactive"),
      affectedGate: () => gate,
    });
    await openLearnerView(page, `global-${view}`);
    const panel = page.getByRole("region", {
      name: view === "affected" ? "Affected Learners" : "Reallocation Pending",
      exact: true,
    });
    await expect(panel.getByRole("status")).toContainText("Loading");
    await expect
      .poll(() => requests.filter((r) => r.action === "affected").length)
      .toBe(2);
    await page.clock.fastForward(20001);
    await expect(panel.getByRole("alert")).toContainText(
      "Loading trainer data timed out",
    );
    await expect(panel.getByText(/No learners have affected/)).toHaveCount(0);
    release();
    await panel.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(1);
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(panel.getByTestId("trainer-learner-name")).toHaveText(
      "Affected Learner",
    );
    expect(
      requests.some((r) =>
        ["assign", "retryNotifications"].includes(r.action as string),
      ),
    ).toBe(false);
  });
}

test("Affected Learners overview lists genuine affected learners with no decision metadata, from background classification only", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    omitDecision: true,
  });
  await openLearnerView(page, "global-affected");
  const row = page.getByTestId("trainer-learner-row");
  await expect(row.getByTestId("classification-pending")).toBeVisible();
  await expect(
    page.getByText(
      /Awaiting learner preference|Response deadline|PENDING_RESPONSE/,
    ),
  ).toHaveCount(0);
  // Background classification search happens for the overview chip; nothing
  // opens a selection/decision/assignment flow from this tab.
  expect(requests.some((r) => r.action === "search")).toBe(true);
  expect(
    requests.some((r) =>
      ["prepareDecision", "respondDecision", "myDecisions", "assign"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("Reallocation Pending lists genuine affected learners with no decision metadata and opens direct search", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    getSourceStatus: () => "on_break",
    omitDecision: true,
  });
  await selectLearner(page, "Reallocation Pending");
  await expectReplacement(page, /Replacement · 1.8 km/);
  await expect(page.getByTestId("learner-decision-status")).toHaveCount(0);
  await expect(
    page.getByText(
      /Awaiting learner preference|Response deadline|PENDING_RESPONSE/,
    ),
  ).toHaveCount(0);
  expect(requests.some((r) => r.action === "search")).toBe(true);
  expect(
    requests.some((r) =>
      ["prepareDecision", "respondDecision", "myDecisions", "assign"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

for (const status of ["suspended", "offboarded"])
  test(`${status} automatically appears in the existing affected flow and status controls`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, { getSourceStatus: () => status });
    await openLearnerView(page, "global-affected");
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    await expect(page.getByTestId("trainer-learner-row")).toHaveAttribute(
      "title",
      "Current trainer: Unavailable",
    );
    await openLearnerView(page, "global-pending");
    await page.getByTestId("trainer-learner-row").click();
    await expectReplacement(page, /Replacement · 1.8 km/);
    expect(requests.some((r) => r.action === "search")).toBe(true);
    expect(
      requests.some((r) =>
        ["assign", "prepareDecision"].includes(r.action as string),
      ),
    ).toBe(false);
  });

test("third committed pair reschedule refreshes Active coverage without approved leave", async ({
  page,
}) => {
  await page.clock.install();
  let signal = {
    reschedule_count: 2,
    trainer_missed_count: 0,
    is_affected: false,
  };
  await mockedMap(page, { active: true, getDetectionSignal: () => signal });
  await openLearnerView(page, "global-affected");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  signal = { ...signal, reschedule_count: 3, is_affected: true };
  await page.clock.fastForward(20001);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await openLearnerView(page, "global-pending");
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("coverage-detection")).toContainText(
    "3 reschedule(s)",
  );
  await expectReplacement(page, /Replacement · 1.8 km/);
});

test("one trainer-attributed miss opens Active pair reallocation without learner approval", async ({
  page,
}) => {
  await mockedMap(page, {
    active: true,
    getDetectionSignal: () => ({
      reschedule_count: 0,
      trainer_missed_count: 1,
      is_affected: true,
    }),
  });
  await selectLearner(page);
  await expect(page.getByTestId("coverage-detection")).toContainText(
    "1 trainer-caused missed class(es)",
  );
  await expectReplacement(page, /Replacement · 1.8 km/);
});

test("counts reuse discovery without rendering the excluded coverage dashboard", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await expect(page.getByTestId("trainer-coverage-dashboard")).toHaveCount(0);
  await expect(page.locator("[data-coverage-metric]")).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: "Load learner coverage counts",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (1)",
  );
  expect(requests.filter((r) => r.action === "affected")).toHaveLength(2);
});

test("discovery lists eligible instructors and lets Support select a slot, but takes no action by itself", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await expect(
    page.getByRole("heading", {
      name: "Select Instructor",
      exact: true,
    }),
  ).toBeVisible();
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect(page.getByTestId("reallocation-legend")).toContainText(
    "Affected class",
  );
  const rescheduleButton = page.getByRole("button", {
    name: /^(Reallocate|Reschedule) Class$/,
    exact: true,
  });
  await expect(rescheduleButton).toBeDisabled();
  await expectReplacement(page, /Replacement · 1.8 km/);
  expect(
    requests.some((r) =>
      ["confirm", "override", "alternatives", "assign", "reschedule"].includes(
        String(r.action),
      ),
    ),
  ).toBe(false);
});

test("selecting an instructor or slot never moves a learner out of Pending by itself", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await selectReplacement(page, /Replacement · 1.8 km/);
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  expect(
    requests.some((r) =>
      ["confirm", "override", "assign", "reschedule"].includes(
        String(r.action),
      ),
    ),
  ).toBe(false);
});

test("all returned instructors remain in canonical order in the replacement dropdown", async ({
  page,
}) => {
  const extraCandidates = Array.from({ length: 2 }, (_, i) => ({
    id: `10000000-0000-4000-8000-00000000000${i + 5}`,
    name: `Far instructor ${i + 1}`,
    distanceKm: 10 + i,
    slots: [newSlot],
    compatibility: "Verified service area · active · valid slots",
  }));
  await mockedMap(page, {
    searchCandidates: [
      {
        id: replacement,
        name: "Replacement",
        distanceKm: 1.8,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
      {
        id: "10000000-0000-4000-8000-000000000003",
        name: "Second nearest",
        distanceKm: 3.2,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
      {
        id: "10000000-0000-4000-8000-000000000004",
        name: "Third nearest",
        distanceKm: 5.5,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
      { ...extraCandidates[0] },
      { ...extraCandidates[1] },
    ],
  });
  await selectLearner(page);
  await page
    .getByRole("combobox", {
      name: "Select replacement instructor",
      exact: true,
    })
    .click();
  const options = page.getByTestId("replacement-instructor");
  await expect(options).toHaveCount(5);
  expect(
    await options.evaluateAll((nodes) =>
      nodes.map((n) => n.getAttribute("data-instructor-id")),
    ),
  ).toEqual([
    replacement,
    "10000000-0000-4000-8000-000000000003",
    "10000000-0000-4000-8000-000000000004",
    ...extraCandidates.map((c) => c.id),
  ]);
  for (const name of [
    "Replacement",
    "Second nearest",
    "Third nearest",
    "Far instructor 1",
    "Far instructor 2",
  ])
    await expect(
      page.getByRole("option", { name: new RegExp(name) }),
    ).toBeVisible();
});

test("every nearby instructor shows their registered location next to the existing distance", async ({
  page,
}) => {
  const candidate = (
    n: number,
    distanceKm: number,
    address?: string | null,
  ) => ({
    id: `10000000-0000-4000-8000-00000000001${n}`,
    name: `Instructor ${n}`,
    distanceKm,
    ...(address === undefined ? {} : { address }),
    slots: [newSlot],
    compatibility: "Verified service area · active · valid slots",
  });
  await mockedMap(page, {
    searchCandidates: [
      candidate(1, 1.2, "12 MG Road, Indiranagar, Bengaluru"),
      candidate(2, 2.4, "  4th Block, Koramangala  "),
      candidate(3, 3.6, null), // no address recorded
      candidate(4, 4.8, "   "), // blank address is not a location
      candidate(5, 6.0), // older backend: field absent entirely
    ],
  });
  await selectLearner(page);
  for (const [n, km, address] of [
    [1, "1.2", "12 MG Road, Indiranagar, Bengaluru"],
    [2, "2.4", "4th Block, Koramangala"],
    [3, "3.6", "Address not recorded"],
    [4, "4.8", "Address not recorded"],
    [5, "6.0", "Address not recorded"],
  ]) {
    await selectReplacement(
      page,
      new RegExp("Instructor " + n + ".*" + km + " km"),
    );
    const toggle = page.getByRole("button", {
      name: "Instructor Details",
      exact: true,
    });
    if ((await toggle.getAttribute("aria-expanded")) === "false")
      await toggle.click();
    await expect(
      page.getByTestId("replacement-instructor-location"),
    ).toContainText(address);
    await expect(
      page.getByTestId("replacement-instructor-details"),
    ).toContainText(km + " km");
  }
});

test("the default eligible instructor shows its address and distance together", async ({
  page,
}) => {
  await mockedMap(page);
  await selectLearner(page);
  await selectReplacement(page);
  await page
    .getByRole("button", { name: "Instructor Details", exact: true })
    .click();
  await expect(
    page.getByTestId("replacement-instructor-location"),
  ).toContainText("12 MG Road, Indiranagar, Bengaluru");
  await expect(
    page.getByTestId("replacement-instructor-details"),
  ).toContainText("1.8 km");
});

test("two or fewer eligible instructors render without a remaining group", async ({
  page,
}) => {
  await mockedMap(page, {
    searchCandidates: [
      {
        id: replacement,
        name: "Replacement",
        distanceKm: 1.8,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
      {
        id: "10000000-0000-4000-8000-000000000003",
        name: "Second nearest",
        distanceKm: 3.2,
        slots: [newSlot],
        compatibility: "Verified service area · active · valid slots",
      },
    ],
  });
  await selectLearner(page);
  await page
    .getByRole("combobox", {
      name: "Select replacement instructor",
      exact: true,
    })
    .click();
  await expect(page.getByTestId("replacement-instructor")).toHaveCount(2);
  await expect(page.getByTestId("remaining-instructors")).toHaveCount(0);
});

test("the selected slot is visually highlighted, stays highlighted while entering the reason, and only one slot is selected at a time", async ({
  page,
}) => {
  const slotA = newSlot;
  const slotB = {
    date: newSlot.date,
    start_time: "14:00",
    end_time: "15:00",
    preferred: true,
  };
  await mockedMap(page, { replacementSlots: [slotA, slotB] });
  await selectLearner(page);
  await selectReplacement(page, /Replacement · 1.8 km/);
  const buttonA = page.getByRole("button", { name: /^Select .*\b12:00 PM/ });
  const buttonB = page.getByRole("button", {
    name: /^Select .*\b2:00 PM –/,
  });
  const spanA = buttonA;
  const spanB = buttonB;
  // Nothing selected yet.
  await expect(buttonA).toHaveAttribute("aria-pressed", "false");
  await expect(buttonB).toHaveAttribute("aria-pressed", "false");
  await expect(spanA).not.toHaveAttribute("data-selected", "true");
  await buttonA.click();
  // Slot A is now bold/highlighted; the reason field appears and the
  // highlight remains visible while the reason is being entered.
  await expect(buttonA).toHaveAttribute("aria-pressed", "true");
  await expect(buttonA).toHaveClass(/font-bold/);
  await expect(spanA).toHaveAttribute("data-selected", "true");
  await expect(buttonB).toHaveAttribute("aria-pressed", "false");
  await expect(buttonB).not.toHaveClass(/font-bold/);
  await chooseChangeReason(page, {
    context: "Learner explicitly chose the first returned slot",
  });
  await expect(buttonA).toHaveClass(/font-bold/);
  await expect(buttonA).toHaveAttribute("aria-pressed", "true");
  // Selecting a different slot moves the highlight; only one at a time.
  await buttonB.click();
  await expect(buttonB).toHaveAttribute("aria-pressed", "true");
  await expect(buttonB).toHaveClass(/font-bold/);
  await expect(spanB).toHaveAttribute("data-selected", "true");
  await expect(buttonA).toHaveAttribute("aria-pressed", "false");
  await expect(buttonA).not.toHaveClass(/font-bold/);
  await expect(spanA).not.toHaveAttribute("data-selected", "true");
});

test("Reschedule Class stays disabled until an instructor, a slot and a reason are all provided, then commits through the existing rescheduling API", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  const rescheduleButton = page.getByRole("button", {
    name: /^(Reallocate|Reschedule) Class$/,
    exact: true,
  });
  await expect(rescheduleButton).toBeDisabled();
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect(rescheduleButton).toBeDisabled();
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await expect(rescheduleButton).toBeDisabled();
  await expect(page.getByLabel("Change reason", { exact: true })).toBeVisible();
  // The reason is required; responsible party defaults to Unknown and the
  // additional context is optional.
  await expect(
    page.getByLabel("Responsible party", { exact: true }),
  ).toHaveValue("unknown");
  await expect(rescheduleButton).toBeDisabled();
  await chooseChangeReason(page, {
    party: "instructor",
    context: "Original trainer unavailable; learner approved this slot",
  });
  await expect(rescheduleButton).toBeEnabled();
  await rescheduleButton.click();
  await expect
    .poll(() => requests.some((r) => r.action === "reschedule"))
    .toBe(true);
  expect(requests.find((r) => r.action === "reschedule")).toMatchObject({
    replacementId: replacement,
    slot: {
      date: newSlot.date,
      start_time: newSlot.start_time,
      end_time: newSlot.end_time,
    },
    changeReason: {
      reasonCode: "trainer_unavailable",
      responsibleParty: "instructor",
      note: "Original trainer unavailable; learner approved this slot",
    },
    expected: {
      id: 101,
      instructor_id: source,
      date: oldSlot.date,
      start_time: oldSlot.start_time,
      end_time: oldSlot.end_time,
    },
  });
  await expect(
    page.getByText("Class rescheduled successfully", { exact: false }),
  ).toBeVisible();
});

test("after a successful reschedule, the learner refreshes to Reallocated with the committed instructor and slot", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await selectReplacement(page, /Replacement · 1.8 km/);
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await chooseChangeReason(page, {
    context: "Original trainer unavailable; learner approved this slot",
  });
  await page
    .getByRole("button", {
      name: /^(Reallocate|Reschedule) Class$/,
      exact: true,
    })
    .click();
  await expect(
    page.getByText("Class rescheduled successfully", { exact: false }),
  ).toBeVisible();
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await openLearnerView(page, "global-reallocated");
  // Each reassigned CLASS is its own record with its own details.
  await expect(page.getByTestId("reallocated-record")).toHaveCount(1);
  await expect(page.getByTestId("reallocated-trainer-name")).toHaveText(
    "Replacement",
  );
  await expect(page.getByTestId("record-class")).toContainText("12:00 PM");
  await expect(page.getByTestId("record-reason")).toHaveText(
    "Trainer unavailable",
  );
  await expect(page.getByTestId("record-responsible-party")).toHaveText(
    "Unknown",
  );
  await expect(page.getByTestId("record-context")).toHaveText(
    "Original trainer unavailable; learner approved this slot",
  );
  // Reallocating moved the class without messaging anyone: both recipients
  // are Pending and the Send Notification button is waiting on the record.
  await expect(page.getByTestId("record-notification-learner")).toContainText(
    "Pending",
  );
  await expect(
    page.getByTestId("record-notification-instructor"),
  ).toContainText("Pending");
  await expect(page.getByTestId("send-notification-button")).toBeEnabled();
  expect(
    requests.filter((r) => r.action === "sendReassignmentNotifications"),
  ).toEqual([]);
});

test("a remaining affected class's instructor availability is reloaded fresh after a successful booking, not served stale", async ({
  page,
}) => {
  const requests = await mockedMap(page, { classCount: 2 });
  await selectLearner(page);
  const classSelect = page.getByLabel("Affected class", { exact: true });
  // View the second class's candidates once before any booking happens, so a
  // cached entry for it exists in the query client.
  await classSelect.selectOption("102");
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect(page.getByTestId("reallocation-learner-times")).toBeVisible();
  const searchesFor102Before = requests.filter(
    (r) => r.action === "search" && r.scheduleId === 102,
  ).length;
  expect(searchesFor102Before).toBeGreaterThan(0);
  // Now book the first class into the replacement's slot.
  await classSelect.selectOption("101");
  await selectReplacement(page, /Replacement · 1.8 km/);
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await chooseChangeReason(page, {
    context: "Original trainer unavailable; learner approved this slot",
  });
  await page
    .getByRole("button", {
      name: /^(Reallocate|Reschedule) Class$/,
      exact: true,
    })
    .click();
  await expect(
    page.getByText("Class rescheduled successfully", { exact: false }),
  ).toBeVisible();
  // Returning to the still-pending learner and viewing the remaining class's
  // candidates again must issue a fresh network search, not reuse any
  // previously cached (now potentially stale) availability for that
  // instructor - the booked slot's instructor must be re-checked live.
  await openLearnerView(page, "global-pending");
  await page.getByTestId("trainer-learner-row").click();
  await classSelect.selectOption("102");
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect
    .poll(
      () =>
        requests.filter((r) => r.action === "search" && r.scheduleId === 102)
          .length,
    )
    .toBeGreaterThan(searchesFor102Before);
});

test("a learner with three affected lessons stays Pending after one reschedule and moves to Reallocated only once all three are done", async ({
  page,
}) => {
  const requests = await mockedMap(page, { classCount: 3 });
  await selectLearner(page);
  const classSelect = page.getByLabel("Affected class", { exact: true });
  // The dropdown's disabled placeholder option adds one to the real count.
  await expect(classSelect.locator("option")).toHaveCount(4);
  const rescheduleOne = async (scheduleId: string) => {
    await classSelect.selectOption(scheduleId);
    await selectReplacement(page, /Replacement · 1.8 km/);
    await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
    await chooseChangeReason(page, {
      context: "Original trainer unavailable; learner approved this slot",
    });
    await page
      .getByRole("button", {
        name: /^(Reallocate|Reschedule) Class$/,
        exact: true,
      })
      .click();
    await expect(
      page.getByText("Class rescheduled successfully", { exact: false }),
    ).toBeVisible();
  };
  const recordIds = async () =>
    (
      await page
        .getByTestId("reallocated-record")
        .evaluateAll((nodes) =>
          nodes.map((n) => n.getAttribute("data-schedule-id")),
        )
    ).sort();
  await rescheduleOne("101");
  // Only the reallocated CLASS moves: it becomes its own Reallocated record,
  // while the learner keeps the two remaining classes in ONE Pending request.
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("reallocated-record")).toHaveCount(1);
  expect(await recordIds()).toEqual(["101"]);
  await expect(page.getByTestId("global-reallocated")).toHaveText(
    "Reallocated (1)",
  );
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (1)",
  );
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "Affected Learner",
  );
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "2 class(es) still need reallocation",
  );
  await expect(classSelect.locator("option")).toHaveCount(3);
  await rescheduleOne("102");
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("reallocated-record")).toHaveCount(2);
  expect(await recordIds()).toEqual(["101", "102"]);
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "1 class(es) still need reallocation",
  );
  await rescheduleOne("103");
  // All three classes are reallocated: the learner leaves Pending and the
  // Reallocated tab holds three separate class-level records.
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("reallocated-record")).toHaveCount(3);
  expect(await recordIds()).toEqual(["101", "102", "103"]);
  await expect(page.getByTestId("global-reallocated")).toHaveText(
    "Reallocated (3)",
  );
  // Each record keeps its own details (no duplicates, nothing merged).
  await expect(page.getByTestId("record-reason")).toHaveText([
    "Trainer unavailable",
    "Trainer unavailable",
    "Trainer unavailable",
  ]);
  expect(requests.filter((r) => r.action === "reschedule")).toHaveLength(3);
});

test("a rejected reschedule keeps the learner Pending and surfaces the validation error instead of optimistic completion", async ({
  page,
}) => {
  await mockedMap(page, { conflict: true });
  await selectLearner(page);
  await selectReplacement(page, /Replacement · 1.8 km/);
  await page.getByRole("button", { name: /^Select .*12:00 PM/ }).click();
  await chooseChangeReason(page, {
    context: "Original trainer unavailable; learner approved this slot",
  });
  await page
    .getByRole("button", {
      name: /^(Reallocate|Reschedule) Class$/,
      exact: true,
    })
    .click();
  await expect(page.getByRole("alert")).toContainText("Availability changed");
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
});

test("an affected learner with no whole-market match appears in No Replacement Found after checking the class", async ({
  page,
}) => {
  const requests = await mockedMap(page, { empty: true });
  // The Affected Learners tab is an overview: it reports the outcome only.
  await openLearnerView(page, "global-affected");
  await expect(page.getByTestId("classification-no_replacement")).toBeVisible();
  await expect(page.getByTestId("classification-pending")).toHaveCount(0);
  await openLearnerView(page, "global-no_replacement");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "Affected Learner",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await openLearnerView(page, "global-affected");
  await openLearnerView(page, "global-no_replacement");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  expect(
    requests.some((r) =>
      ["assign", "confirm", "override"].includes(String(r.action)),
    ),
  ).toBe(false);
});

test("an incomplete market check is not labelled or queued as No Replacement", async ({
  page,
}) => {
  await mockedMap(page, { empty: true, marketSearchComplete: false });
  await openLearnerView(page, "global-affected");
  await expect(page.getByTestId("classification-unverified")).toBeVisible();
  await expect(page.getByTestId("classification-no_replacement")).toHaveCount(
    0,
  );
  await expect(page.getByTestId("classification-pending")).toHaveCount(0);
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await openLearnerView(page, "global-no_replacement");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
});

test("No Replacement Found is view-only: no resolution section, instructor picker or retired forms, and nothing is written", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    empty: true,
    queueCases: [escalationCase],
    queueState: "No Replacement",
  });
  await selectLearner(page, "No Replacement Found");
  await expect(page.getByTestId("no-replacement-view-only")).toBeVisible();
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    "Affected class",
  );
  // No assignment of any kind from here (that lives in Reallocation Pending).
  await expect(page.getByTestId("escalation-resolution")).toHaveCount(0);
  await expect(
    page.getByRole("combobox", {
      name: "Select replacement instructor",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: /Manual Override|Manual recovery|Reschedule$/,
    }),
  ).toHaveCount(0);
  await expect(page.getByTestId("coverage-escalation-actions")).toHaveCount(0);
  await expect(
    page.getByLabel("Excluded trainer", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByLabel("Mandatory override reason", { exact: true }),
  ).toHaveCount(0);
  expect(
    requests.some((r) =>
      [
        "assign",
        "confirm",
        "override",
        "alternatives",
        "overrideSearch",
        "escalationRescheduleSearch",
        "overrideAssign",
        "escalationReschedule",
      ].includes(String(r.action)),
    ),
  ).toBe(false);
  expect(writesOf(requests)).toHaveLength(0);
});

test("a class that still has eligible replacements never shows the escalation resolution section", async ({
  page,
}) => {
  const requests = await mockedMap(page);
  await selectLearner(page);
  await expectReplacement(page, /Replacement · 1.8 km/);
  await expect(page.getByTestId("escalation-resolution")).toHaveCount(0);
  expect(
    requests.some((r) =>
      [
        "overrideSearch",
        "escalationRescheduleSearch",
        "overrideAssign",
        "escalationReschedule",
      ].includes(String(r.action)),
    ),
  ).toBe(false);
});

test("Reallocation Pending offers only the Reallocate section: no Standard replacement / Manual recovery switch, even with a saved no-replacement case", async ({
  page,
}) => {
  const requests = await mockedMap(page, { queueCases: [escalationCase] });
  await selectLearner(page, "Reallocation Pending");
  await expectReplacement(page, /Replacement · 1.8 km/);
  await expect(
    page.getByRole("group", { name: "Reallocation workflow" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Standard replacement|Manual recovery/ }),
  ).toHaveCount(0);
  await expect(page.getByTestId("escalation-resolution")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Reallocate Class", exact: true }),
  ).toBeVisible();
  expect(
    requests.some((r) =>
      [
        "overrideSearch",
        "escalationRescheduleSearch",
        "overrideAssign",
        "escalationReschedule",
      ].includes(String(r.action)),
    ),
  ).toBe(false);
});

test("learner-availability alternatives display as exact returned intervals and require an explicit slot plus reason before rescheduling", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    replacementSlots: [
      newSlot,
      { ...oldSlot, preferred: true },
      { ...newSlot, date: "2030-01-03" },
    ],
  });
  await selectLearner(page);
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(3);
  // Old legacy controls from the retired reschedule-mode toggle stay absent.
  await expect(page.getByRole("button", { name: /^Choose / })).toHaveCount(0);
  await expect(
    page.getByLabel("Reschedule reason", { exact: true }),
  ).toHaveCount(0);
  const rescheduleButton = page.getByRole("button", {
    name: /^(Reallocate|Reschedule) Class$/,
    exact: true,
  });
  await expect(rescheduleButton).toBeDisabled();
  expect(
    requests.some((r) =>
      ["assign", "confirm", "override", "alternatives", "reschedule"].includes(
        String(r.action),
      ),
    ),
  ).toBe(false);
  // Each returned interval stays individually selectable and distinct.
  await page.getByRole("button", { name: /^Select .*10:00 AM/ }).click();
  await expect(rescheduleButton).toBeDisabled();
  await chooseChangeReason(page, {
    context: "Learner explicitly selected this returned slot",
  });
  await expect(rescheduleButton).toBeEnabled();
});

test("Reschedule Requests exposes exactly the four supported learner lists", async ({
  page,
}) => {
  await baseMockedMap(page, { startPage: "schedule" });
  await expect(
    page.getByTestId("global-learner-actions").getByRole("button"),
  ).toHaveText([
    "Affected Learners (1)",
    "Reallocation Pending (1)",
    "Reallocated (0)",
    "No Replacement Found (0)",
  ]);
  await expect(
    page.getByRole("button", { name: /Stuck Learners/ }),
  ).toHaveCount(0);
});

test("missing separate choices shows candidates at the exact DB-saved class timing", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    availabilitySource: "scheduled_class",
    replacementSlots: [
      {
        date: oldSlot.date,
        start_time: oldSlot.start_time,
        end_time: oldSlot.end_time,
        preferred: false,
      },
    ],
  });
  await selectLearner(page);
  await selectReplacement(page, /Replacement · 1.8 km/);
  await expect(page.getByTestId("replacement-slot-time")).toHaveCount(1);
  await expect(page.getByTestId("replacement-slot-time")).toContainText(
    "10:00 AM",
  );
  await expect(page.getByTestId("replacement-slot-time")).toHaveAttribute(
    "data-end",
    "11:00:00",
  );
  await expect(page.getByText(/selected availability missing/)).toHaveCount(0);
  expect(
    requests.some((r) =>
      ["assign", "prepareDecision", "respondDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

for (const hold of [
  { status: "completed" },
  { status: "paused", pause_reason: "payment" },
  { payment_locked: true },
])
  test(`completed/held classes cannot populate any active affected queue: ${JSON.stringify(hold)}`, async ({
    page,
  }) => {
    const requests = await mockedMap(page, { getScheduleState: () => hold });
    await expect(page.getByTestId("global-affected")).toHaveText(
      "Affected Learners (0)",
    );
    await expect(page.getByTestId("global-pending")).toHaveText(
      "Reallocation Pending (0)",
    );
    await expect(page.getByTestId("global-no_replacement")).toHaveText(
      "No Replacement Found (0)",
    );
    await openLearnerView(page, "global-affected");
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
    expect(requests.filter((r) => r.action === "search")).toHaveLength(0);
  });

test("historical audit labels alone cannot fabricate a completed reallocation", async ({
  page,
}) => {
  await mockedMap(page, {
    getScheduleState: () => ({ status: "completed" }),
    withHistory: true,
  });
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (0)",
  );
  await expect(page.getByTestId("global-reallocated")).toHaveText(
    "Reallocated (0)",
  );
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("reallocated-record")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "History", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId("reallocation-history-entry")).toHaveCount(0);
  await expect(
    page.getByText(/No classes have been reallocated yet/),
  ).toBeVisible();
});

test("a new payment pause removes a selected learner, counts and old-trainer overlay on refresh", async ({
  page,
}) => {
  await page.clock.install();
  let paused = false;
  await mockedMap(page, {
    getScheduleState: () =>
      paused ? { status: "paused", pause_reason: "payment" } : {},
  });
  await selectLearner(page);
  await expect(page.getByTestId("reallocation-learner-detail")).toBeVisible();
  paused = true;
  await page.clock.fastForward(20001);
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (0)",
  );
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("reallocation-learner-detail")).toHaveCount(0);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
});

test("zero eligible replacements stay only in No Replacement Found, including counts and class selectors", async ({
  page,
}) => {
  const requests = await mockedMap(page, { empty: true });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await openLearnerView(page, "global-no_replacement");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "101",
  );
  expect(requests.filter((r) => r.action === "search")).toHaveLength(1);
  expect(
    requests.some((r) =>
      ["assign", "reschedule", "overrideAssign"].includes(String(r.action)),
    ),
  ).toBe(false);
});

test("mixed affected classes appear only in the queue matching each class search result", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    classCount: 2,
    getSearchEmpty: (id) => id === 102,
  });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (1)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  for (const [view, id] of [
    ["pending", "101"],
    ["no_replacement", "102"],
  ] as const) {
    await openLearnerView(page, `global-${view}`);
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
    await expect(page.getByTestId("trainer-learner-row")).toContainText(
      "Affected Learner",
    );
    await page.getByTestId("trainer-learner-row").click();
    const selector = page.getByLabel("Affected class", { exact: true });
    await expect(selector).toHaveValue(id);
    await expect(selector.locator("option:not([disabled])")).toHaveCount(1);
    await expect(page.getByText(/The class selector only shows/)).toHaveCount(
      0,
    );
    const breakdown = page.getByTestId("coverage-class-breakdown");
    await expect(breakdown).toContainText(
      "Total affected classes with this trainer: 2",
    );
    await expect(breakdown).toContainText("Showing 1 of 2");
    await expect(breakdown.locator('[data-schedule-id="101"]')).toContainText(
      "Reallocation Pending",
    );
    await expect(breakdown.locator('[data-schedule-id="102"]')).toContainText(
      "No Replacement Found",
    );
  }
  // The Affected Learners overview is unfiltered: it reports both classes
  // regardless of which section they classify into, with no selector/detail.
  await openLearnerView(page, "global-affected");
  await expect(
    page.getByTestId("trainer-learner-row").getByTestId("trainer-class-count"),
  ).toHaveText("2");
  // The list pane has no selection: no instructor picker or detail opens.
  await expect(page.getByTestId("reallocation-instructor-picker")).toHaveCount(
    0,
  );
  expect(
    requests.filter((r) => r.action === "search" && r.scheduleId === 101),
  ).toHaveLength(1);
  expect(
    requests.filter((r) => r.action === "search" && r.scheduleId === 102),
  ).toHaveLength(1);
});

test("fresh replacement results move counts and lists between Pending and No Replacement without stale-case overlap", async ({
  page,
}) => {
  await page.clock.install();
  let noMatches = true;
  await mockedMap(page, {
    getSearchEmpty: () => noMatches,
    queueCases: [escalationCase],
  });
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  noMatches = false;
  await page.clock.fastForward(30001);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (1)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (0)",
  );
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  noMatches = true;
  await page.clock.fastForward(30001);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
});

test("a class that loses its replacement leaves Pending without leaking into another class selector", async ({
  page,
}) => {
  await page.clock.install();
  let firstHasNoMatch = false;
  await mockedMap(page, {
    classCount: 3,
    getSearchEmpty: (id) => id === 102 || (id === 101 && firstHasNoMatch),
  });
  await selectLearner(page);
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "101",
  );
  firstHasNoMatch = true;
  await page.clock.fastForward(30001);
  const selector = page.getByLabel("Affected class", { exact: true });
  await expect(selector).toHaveValue("103");
  await expect(selector.locator("option:not([disabled])")).toHaveCount(1);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (1)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
});

test("a four-class learner keeps the failed fourth appointment visible and Retry restores all four options", async ({
  page,
}) => {
  let failures = [104];
  await mockedMap(page, {
    classCount: 4,
    remainingClasses: 4,
    getFailingScheduleIds: () => failures,
    getScheduleState: (id) => ({ date: `2030-01-0${id - 99}` }),
  });
  await selectLearner(page);
  await expect(page.getByTestId("reallocation-learner-detail")).toContainText(
    /Classes remaining\s*4 lesson hours/,
  );
  const breakdown = page.getByTestId("coverage-class-breakdown");
  await expect(breakdown).toContainText(
    "Total affected classes with this trainer: 4",
  );
  await expect(breakdown).toContainText(
    "Showing 3 of 4 in Reallocation Pending",
  );
  await expect(breakdown.locator('[data-schedule-id="104"]')).toContainText(
    "2030-01-05 · 10:00–11:00 IST",
  );
  await expect(breakdown.locator('[data-schedule-id="104"]')).toContainText(
    "Not verified",
  );
  const selector = page.getByLabel("Affected class", { exact: true });
  await expect(selector.locator("option:not([disabled])")).toHaveCount(3);
  const warning = page.getByTestId("coverage-incomplete");
  await expect(warning).toContainText("Results incomplete");
  await warning.locator("summary").click();
  await expect(warning.getByTestId("coverage-unverified-class")).toHaveCount(1);
  await expect(warning.getByTestId("coverage-unverified-class")).toContainText(
    "2030-01-05",
  );
  failures = [];
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(selector.locator("option:not([disabled])")).toHaveCount(4);
  await expect(breakdown).toContainText(
    "Showing 4 of 4 in Reallocation Pending",
  );
  await expect(page.getByTestId("coverage-incomplete")).toHaveCount(0);
});

test("a learner with every search failing is still listed in the unverified appointments, not a false empty queue", async ({
  page,
}) => {
  await mockedMap(page, {
    classCount: 2,
    getFailingScheduleIds: () => [101, 102],
  });
  await openLearnerView(page, "global-pending");
  const warning = page.getByTestId("coverage-incomplete");
  await expect(warning).toContainText("2 affected class(es) not verified");
  await warning.locator("summary").click();
  await expect(warning.getByTestId("coverage-unverified-class")).toHaveCount(2);
  await expect(
    warning.getByTestId("coverage-unverified-class").first(),
  ).toContainText("Affected Learner");
  await expect(
    page.getByText("No learners are awaiting reallocation", { exact: false }),
  ).toHaveCount(0);
});

test("a failed refresh marks cached eligibility unverified and hides the old candidate slots until Retry succeeds", async ({
  page,
}) => {
  await page.clock.install();
  let failures: number[] = [];
  await mockedMap(page, {
    classCount: 2,
    getFailingScheduleIds: () => failures,
  });
  await selectLearner(page, "Reallocation Pending");
  const classSelect = page.getByLabel("Affected class", { exact: true });
  await expect(classSelect).toHaveValue("101");
  await expect(
    page.getByTestId("reallocation-instructor-picker"),
  ).toHaveAttribute("data-candidate-ids", replacement);
  failures = [101];
  await page.clock.fastForward(30001);
  await expect(
    page
      .getByTestId("coverage-class-breakdown")
      .locator('[data-schedule-id="101"]'),
  ).toContainText("Not verified");
  // The unverified class drops out of the (Pending-only) class selector, so
  // the view moves on to the remaining pending class rather than staying
  // on stale candidate data for the one that failed.
  await expect(classSelect).toHaveValue("102");
  await expect(classSelect.locator("option")).toHaveCount(2);
  await expect(
    page.getByTestId("reallocation-instructor-picker"),
  ).toHaveAttribute("data-candidate-ids", replacement);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (—)",
  );
  failures = [];
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(classSelect.locator("option")).toHaveCount(3);
  await expect(
    page.getByTestId("reallocation-instructor-picker"),
  ).toHaveAttribute("data-candidate-ids", replacement);
  await expect(page.getByTestId("coverage-incomplete")).toHaveCount(0);
});

test("a failed refresh exposes a saved no-replacement class as unverified rather than a fresh zero-match result", async ({
  page,
}) => {
  await page.clock.install();
  let failures: number[] = [];
  await mockedMap(page, {
    classCount: 2,
    getSearchEmpty: (id) => id === 101,
    getFailingScheduleIds: () => failures,
  });
  await selectLearner(page, "Reallocation Pending");
  const first = page
    .getByTestId("coverage-class-breakdown")
    .locator('[data-schedule-id="101"]');
  await expect(first).toContainText("No Replacement Found");
  failures = [101];
  await page.clock.fastForward(30001);
  await expect(first).toContainText("Not verified");
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (—)",
  );
  failures = [];
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(first).toContainText("No Replacement Found");
  await expect(page.getByTestId("coverage-incomplete")).toHaveCount(0);
});

test("failed replacement searches do not fabricate Pending counts and Retry reuses the class query", async ({
  page,
}) => {
  let failures = [101];
  const requests = await mockedMap(page, {
    empty: true,
    getFailingScheduleIds: () => failures,
  });
  await openLearnerView(page, "global-affected");
  await expect(page.getByRole("alert")).toContainText(
    "Replacement search failed locally",
  );
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (—)",
  );
  const before = requests.filter((r) => r.action === "affected").length;
  failures = [];
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (1)",
  );
  expect(requests.filter((r) => r.action === "affected")).toHaveLength(before);
  expect(requests.filter((r) => r.action === "search")).toHaveLength(2);
});

test("incomplete replacement searches enter neither Pending nor No Replacement", async ({
  page,
}) => {
  await mockedMap(page, { empty: true, marketSearchComplete: false });
  await expect(page.getByTestId("global-affected")).toHaveText(
    "Affected Learners (1)",
  );
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (—)",
  );
  await expect(page.getByTestId("global-no_replacement")).toHaveText(
    "No Replacement Found (—)",
  );
  await openLearnerView(page, "global-affected");
  // Retained in the overview (unconditional), but not Pending nor No
  // Replacement, since eligibility could not be fully checked.
  await expect(page.getByTestId("classification-unverified")).toBeVisible();
  await expect(page.getByTestId("classification-pending")).toHaveCount(0);
  await expect(page.getByTestId("classification-no_replacement")).toHaveCount(
    0,
  );
});

for (const [view, label] of searchableLearnerSections)
  test(`${label} learner search fills the row without a Search button and filters while typing`, async ({
    page,
  }) => {
    await page.clock.install();
    const isRecordView = view === "reallocated";
    const unit = isRecordView ? "reallocated classes" : "learners";
    const noMatchText = isRecordView
      ? "No reallocated classes match your search."
      : "No learners match your search.";
    const requests = await mockedMap(page, {
      learnerCount: 3,
      empty: view === "no_replacement",
      getCoverageStage: () => (isRecordView ? "reallocated" : "pending"),
    });
    await openLearnerView(page, `global-${view}`);
    const panel = page.getByRole("region", { name: label, exact: true });
    const heading = panel.getByRole("heading", {
      name: `${label} (3)`,
      exact: true,
    });
    const rows = panel.getByTestId(
      isRecordView ? "reallocated-record" : "trainer-learner-row",
    );
    const input = panel.getByRole("searchbox", { name: "Search learner name" });
    const search = panel.getByRole("button", { name: "Search", exact: true });
    const clear = panel.getByRole("button", {
      name: "Clear learner search",
      exact: true,
    });
    await expect(heading).toBeVisible();
    await expect(search).toHaveCount(0);
    await expect(rows).toHaveCount(3);
    const widths = await input.evaluate((element) => {
      const parent = element.parentElement!;
      const style = getComputedStyle(parent);
      return {
        input: element.getBoundingClientRect().width,
        available:
          parent.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight),
      };
    });
    // Precision 0: the Reallocated cards' extra content can shift a
    // fractional-pixel scrollbar/subpixel rounding amount; the field still
    // fills its row within a pixel either way.
    expect(widths.input).toBeCloseTo(widths.available, 0);
    const before = requests.length;
    await input.fill("  aFFeCteD LEARNER 2  ");
    await expect(rows).toHaveCount(1);
    // Clearing is inset in the field, never a second column that shrinks it.
    await expect(clear).toBeVisible();
    expect(
      await input.evaluate((element) => element.getBoundingClientRect().width),
    ).toBeCloseTo(widths.input, 0);
    const inputBounds = (await input.boundingBox())!;
    const clearBounds = (await clear.boundingBox())!;
    expect(clearBounds.x + clearBounds.width).toBeLessThanOrEqual(
      inputBounds.x + inputBounds.width + 1,
    );
    await expect(rows.getByTestId("trainer-learner-name")).toHaveText(
      "Affected Learner 2",
    );
    await expect(panel.getByRole("status")).toHaveText(
      `Showing 1 of 3 ${unit}`,
    );
    await expect(heading).toBeVisible();
    await expect(page.getByTestId(`global-${view}`)).toHaveText(`${label} (3)`);

    await input.fill("Nobody with this name");
    await expect(rows).toHaveCount(0);
    await expect(panel.getByRole("status")).toHaveText(noMatchText);
    await expect(heading).toBeVisible();
    await clear.click();
    await expect(input).toHaveValue("");
    await expect(rows).toHaveCount(3);
    await expect(panel.getByText(noMatchText, { exact: true })).toHaveCount(0);

    await input.fill("learner ");
    await input.pressSequentially("2");
    await expect(rows).toHaveCount(1);
    await expect(rows.getByTestId("trainer-learner-name")).toHaveText(
      "Affected Learner 2",
    );
    await input.press("Backspace");
    await expect(rows).toHaveCount(3);
    await input.pressSequentially("3");
    await expect(rows.getByTestId("trainer-learner-name")).toHaveText(
      "Affected Learner 3",
    );
    await input.fill("");
    await expect(rows).toHaveCount(3);
    await input.fill("  ");
    await expect(rows).toHaveCount(3);
    await expect(panel.getByRole("status")).toHaveCount(0);
    await input.fill("learner 2");
    await expect(rows).toHaveCount(1); // Enter is not needed to apply the filter.
    await input.press("Enter");
    await expect(rows).toHaveCount(1);
    expect(requests.length).toBe(before); // Keystrokes never call another API.
    if (view === "pending" || view === "no_replacement") {
      await rows.click();
      const detailScope = page.getByTestId("affected-learner-detail-pane");
      await expect(
        detailScope
          .getByTestId("reallocation-learner-detail")
          .getByTestId("trainer-learner-name"),
      ).toHaveText("Affected Learner 2");
      await expect(input).toHaveValue("learner 2");
      await detailScope
        .getByRole("button", { name: `Back to ${label}`, exact: true })
        .click();
      await expect(input).toHaveValue("learner 2");
      await expect(rows).toHaveCount(1);
    } else {
      // Affected and Reallocated list in the right pane; neither has a
      // selection state.
      await expect(
        page.getByTestId("affected-learner-detail-pane"),
      ).toBeVisible();
    }
    await clear.click();
    await expect(rows).toHaveCount(3);
    expect(
      requests.some(
        (r) =>
          ![
            "affected",
            "search",
            "overrideSearch",
            "scheduleLearners",
          ].includes(String(r.action)),
      ),
    ).toBe(false);
  });

test("learner search resets between all four sections and instructor scopes", async ({
  page,
}) => {
  await mockedMap(page, { learnerCount: 3 });
  for (const [view, label] of searchableLearnerSections) {
    await openLearnerView(page, `global-${view}`);
    const panel = page.getByRole("region", { name: label, exact: true });
    const input = panel.getByRole("searchbox", { name: "Search learner name" });
    await expect(input).toHaveValue("");
    await input.fill("no such learner");
  }

  await filterInstructor(page, "Unavailable");
  const scoped = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(
    scoped.getByRole("searchbox", { name: "Search learner name" }),
  ).toHaveValue("");
  await expect(scoped.getByTestId("trainer-learner-row")).toHaveCount(3);
});

test("learner search in empty sections preserves genuine empty states instead of reporting hidden learners", async ({
  page,
}) => {
  await mockedMap(page, { active: true });
  const emptyMessages = {
    affected: "No learners have affected upcoming classes",
    pending: "No learners are awaiting reallocation",
    reallocated: "No classes have been reallocated yet",
    no_replacement: "No learners are awaiting a replacement",
  };
  for (const [view, label] of searchableLearnerSections) {
    await openLearnerView(page, `global-${view}`);
    const panel = page.getByRole("region", { name: label, exact: true });
    await expect(
      panel.getByRole("heading", { name: `${label} (0)`, exact: true }),
    ).toBeVisible();
    await panel
      .getByRole("searchbox", { name: "Search learner name" })
      .fill("someone");
    await expect(
      panel.getByText(emptyMessages[view], { exact: false }),
    ).toBeVisible();
    await expect(
      panel.getByText("No learners match your search.", { exact: true }),
    ).toHaveCount(0);
  }
});

test("learner search counts people once while preserving separate instructor rows", async ({
  page,
}) => {
  await mockedMap(page, {
    learnerCount: 2,
    extraContexts: [extraContext(1, "on_break", "SAME_INSTRUCTOR", true)],
  });
  await openLearnerView(page, "global-affected");
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  await expect(
    panel.getByRole("heading", { name: "Affected Learners (2)", exact: true }),
  ).toBeVisible();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(3);
  await panel
    .getByRole("searchbox", { name: "Search learner name" })
    .fill("affected learner");
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(3);
  await expect(panel.getByRole("status")).toHaveText("Showing 2 of 2 learners");
});

test("learner search follows refreshed queue membership without retaining a removed learner", async ({
  page,
}) => {
  await page.clock.install();
  let refreshed = false;
  await mockedMap(page, {
    learnerCount: 3,
    getCurrentScheduleIds: () => (refreshed ? [101, 121] : null),
  });
  await openLearnerView(page, "global-pending");
  const panel = page.getByRole("region", {
    name: "Reallocation Pending",
    exact: true,
  });
  const input = panel.getByRole("searchbox", { name: "Search learner name" });
  await expect(
    panel.getByRole("heading", {
      name: "Reallocation Pending (3)",
      exact: true,
    }),
  ).toBeVisible();
  await input.fill("learner 2");
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(1);
  refreshed = true;
  await page.clock.runFor(21000);
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(panel.getByRole("status")).toHaveText(
    "No learners match your search.",
  );
  await expect(
    panel.getByRole("heading", {
      name: "Reallocation Pending (2)",
      exact: true,
    }),
  ).toBeVisible();
  await expect(input).toHaveValue("learner 2");
  await panel
    .getByRole("button", { name: "Clear learner search", exact: true })
    .click();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(2);
});

test("all learner sections show counts from their existing filters, not class or case totals", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    learnerCount: 2,
    classCount: 3,
    getSearchEmpty: (id) => id === 101,
    queueCases: [
      {
        id: "expired-no-replacement",
        schedule_id: 101,
        status: "expired",
        escalation_reason: "no_replacement:no_available_slot",
        no_replacement: true,
      },
    ],
  });
  const sections = [
    ["affected", "Affected Learners", 2],
    ["pending", "Reallocation Pending", 2],
    ["reallocated", "Reallocated", 0],
    ["no_replacement", "No Replacement Found", 1],
  ] as const;
  for (const [view, label, count] of sections) {
    const button = page.getByTestId(`global-${view}`);
    await expect(button).toHaveText(`${label} (${count})`);
    await openLearnerView(page, `global-${view}`);
    await expect(
      page.getByRole("heading", { name: `${label} (${count})`, exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("trainer-learner-row")).toHaveCount(count);
  }
  expect(requests.filter((r) => r.action === "affected")).toHaveLength(2);
  expect(requests.filter((r) => r.action === "search")).toHaveLength(6);
  expect(
    requests.some(
      (r) =>
        !["affected", "search", "scheduleLearners"].includes(String(r.action)),
    ),
  ).toBe(false);
});
test("Schedule Management has five top-level tabs and four embedded learner views", async ({
  page,
}) => {
  await mockedMap(page);
  await expect(page.getByRole("tablist").first().getByRole("tab")).toHaveText([
    "New Schedules 0",
    "Reschedule Requests 0",
    "10th Lesson Requests 0",
    "Active Learners 1",
    "Completed Learners ",
  ]);
  await expect(
    page.getByTestId("global-learner-actions").getByRole("button"),
  ).toHaveText([
    "Affected Learners (1)",
    "Reallocation Pending (1)",
    "Reallocated (0)",
    "No Replacement Found (0)",
  ]);
  await expect(
    page.getByText(/Breached SLA|Level 1|Level 2|Level 3|General Escalation/),
  ).toHaveCount(0);
});

test("Pending moves to Reallocated only after a committed assignment and scheduled class is fetched", async ({
  page,
}) => {
  await page.clock.install();
  let stage: "pending" | "reallocated" = "pending";
  const requests = await mockedMap(page, { getCoverageStage: () => stage });
  await selectLearner(page);
  await selectReplacement(page);
  await expect(page.getByTestId("reallocation-learner-times")).toBeVisible();
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("reallocated-record")).toHaveCount(0);
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  const searches = requests.filter((r) => r.action === "search").length;
  stage = "reallocated";
  await page.clock.fastForward(20001);
  await expect(page.getByTestId("global-pending")).toHaveText(
    "Reallocation Pending (0)",
  );
  await expect(page.getByTestId("global-reallocated")).toHaveText(
    "Reallocated (1)",
  );
  await expect(
    page.getByRole("region", { name: "Reallocation Pending", exact: true }),
  ).toContainText("No learners are awaiting reallocation");
  await openLearnerView(page, "global-reallocated");
  // One CLASS-level record; everything is already visible on the card.
  await expect(page.getByTestId("reallocated-record")).toHaveCount(1);
  await expect(page.getByTestId("reallocated-trainer-name")).toHaveText(
    "Replacement",
  );
  await expect(page.getByTestId("record-class")).toContainText("12:00 PM");
  await expect(page.getByTestId("reallocated-record")).toHaveAttribute(
    "data-schedule-id",
    "101",
  );
  await expect(
    page.getByRole("heading", {
      name: "Eligible replacement instructors",
      exact: true,
    }),
  ).toHaveCount(0);
  expect(requests.filter((r) => r.action === "search").length).toBe(searches);
  expect(
    requests.some((r) =>
      ["assign", "prepareDecision", "respondDecision"].includes(
        r.action as string,
      ),
    ),
  ).toBe(false);
});

test("partial reassignment stays Pending and searches only the remaining affected class", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    classCount: 2,
    getCoverageStage: () => "partial",
  });
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await openLearnerView(page, "global-pending");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await page.getByTestId("trainer-learner-row").click();
  await expect(page.getByTestId("confirmed-reallocations")).toContainText(
    "1 class(es) still need reallocation",
  );
  await expect(page.getByLabel("Affected class", { exact: true })).toHaveValue(
    "102",
  );
  await expect
    .poll(() =>
      requests.some((r) => r.action === "search" && r.scheduleId === 102),
    )
    .toBe(true);
  expect(
    requests.some((r) => r.action === "search" && r.scheduleId === 101),
  ).toBe(false);
});

test("Affected overview retains completed learners and scoped details without offering another assignment", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    startPage: "schedule",
    active: true,
    getCoverageStage: () => "reallocated",
  });
  await openLearnerView(page, "global-affected");
  await page.getByRole("combobox", { name: "Filter by Instructor:" }).click();
  await page
    .getByRole("option", { name: "Unavailable (1)", exact: true })
    .click();
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(1);
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "Affected Learner",
  );
  // Retained in the overview, marked Reallocated, offering no reassignment.
  await expect(page.getByTestId("classification-reallocated")).toBeVisible();
  // The list pane has no selection: no instructor picker or detail opens.
  await expect(page.getByTestId("reallocation-instructor-picker")).toHaveCount(
    0,
  );
  // The completed CLASS has its own record in Reallocated.
  await openLearnerView(page, "global-reallocated");
  await expect(page.getByTestId("reallocated-record")).toHaveCount(1);
  await expect(page.getByTestId("reallocated-trainer-name")).toHaveText(
    "Replacement",
  );
  await expect(page.getByTestId("record-previous-instructor")).toHaveText(
    "Unavailable",
  );
  expect(writesOf(requests)).toHaveLength(0);
});

for (const view of ["affected", "pending", "reallocated", "no_replacement"])
  test(`${view} never displays the history or its button`, async ({ page }) => {
    await mockedMap(page, {
      withHistory: true,
      empty: view === "no_replacement",
      getCoverageStage: () =>
        view === "reallocated" ? "reallocated" : "pending",
      queueCases: [{ ...escalationCase, status: "expired" }],
    });
    await openLearnerView(page, `global-${view}`);
    const rowTestId =
      view === "reallocated" ? "reallocated-record" : "trainer-learner-row";
    await expect(page.getByTestId(rowTestId)).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "History", exact: true }),
    ).toHaveCount(0);
    await expect(page.getByTestId("reallocation-history")).toHaveCount(0);
    await expect(
      page.getByText("Existing history", { exact: true }),
    ).toHaveCount(0);
    await page.getByTestId(rowTestId).click();
    await expect(page.getByTestId("reallocation-history")).toHaveCount(0);
  });

test("Reallocated opens the completed learner list directly with saved new instructor and class details, never audit logs", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    learnerCount: 2,
    withHistory: true,
    historyOverrides: {
      status: "no_replacement",
      new_instructor_name: "Unknown",
      reason: "no_replacement:technical_failure_trace",
    },
    getCoverageStage: () => "reallocated",
  });
  await openLearnerView(page, "global-reallocated");
  const panel = page.getByRole("region", { name: "Reallocated", exact: true });
  await expect(
    panel.getByRole("heading", { name: "Reallocated (2)", exact: true }),
  ).toBeVisible();
  // Every detail is already on the card: no click/selection needed.
  await expect(panel.getByTestId("reallocated-record")).toHaveCount(2);
  await expect(
    panel.getByRole("button", { name: "History", exact: true }),
  ).toHaveCount(0);
  await expect(panel.getByTestId("reallocation-history")).toHaveCount(0);
  await expect(panel).not.toContainText("technical_failure_trace");
  await panel
    .getByRole("searchbox", { name: "Search learner name" })
    .fill("learner 2");
  const row = panel.getByTestId("reallocated-record");
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId("reallocated-trainer-name")).toHaveText(
    "Replacement",
  );
  await expect(row).toHaveAttribute("data-schedule-id", "111");
  await expect(row.getByTestId("record-class")).toContainText("12:00 PM");
  await expect(
    panel.getByRole("button", {
      name: /^(Reallocate|Reschedule) Class$/,
      exact: true,
    }),
  ).toHaveCount(0);
  expect(
    requests.some(
      (r) =>
        !["affected", "affectedBatch", "scheduleLearners"].includes(
          String(r.action),
        ),
    ),
  ).toBe(false);
});

test("failed no-replacement history never becomes a completed learner in Reallocated", async ({
  page,
}) => {
  await mockedMap(page, {
    empty: true,
    classCount: 3,
    withHistory: true,
    historyOverrides: {
      status: "no_replacement",
      new_instructor_name: "Unknown",
      reason: 'no_replacement:{"trainer_unavailable":92}',
    },
  });
  await openLearnerView(page, "global-reallocated");
  const panel = page.getByRole("region", { name: "Reallocated", exact: true });
  await expect(
    panel.getByRole("heading", { name: "Reallocated (0)", exact: true }),
  ).toBeVisible();
  await expect(panel.getByTestId("reallocated-record")).toHaveCount(0);
  await expect(
    panel.getByText(/No classes have been reallocated yet/),
  ).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "History", exact: true }),
  ).toHaveCount(0);
  await expect(panel).not.toContainText("Unknown");
  await expect(panel).not.toContainText("trainer_unavailable");
  await openLearnerView(page, "global-no_replacement");
  await expect(page.getByTestId("trainer-learner-row")).toContainText(
    "Affected Learner",
  );
  await page.getByTestId("trainer-learner-row").click();
  await expect(
    page
      .getByLabel("Affected class", { exact: true })
      .locator('option:not([value=""])'),
  ).toHaveCount(3);
});

test("Reallocated has retryable read errors instead of treating failed reads as completion", async ({
  page,
}) => {
  await mockedMap(page, {
    backendFailure: {
      status: 503,
      body: { error: "Progress read unavailable" },
    },
  });
  await openLearnerView(page, "global-reallocated");
  const panel = page.getByRole("region", { name: "Reallocated", exact: true });
  await expect(panel.getByRole("alert")).toContainText(
    "Progress read unavailable",
  );
  await expect(
    panel.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(panel.getByTestId("trainer-learner-row")).toHaveCount(0);
});
test("backend Operations denial hides learner data and prevents writes", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    backendFailure: {
      status: 403,
      body: { error: "Admin/Support access required" },
    },
  });
  await expect(
    page
      .getByRole("region", { name: "Affected Learners", exact: true })
      .getByRole("alert"),
  ).toContainText("Admin/Support access required");
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  await expect(
    page
      .getByTestId("reallocation-focus")
      .getByTestId("instructor-bulk-reallocate"),
  ).toHaveCount(0);
  expect(writesOf(requests)).toHaveLength(0);
});

test("existing module access opens ordinary reassignment without feature-specific grants", async ({
  page,
}) => {
  await mockedMap(page);
  await selectLearner(page);
  const action = page.getByRole("button", {
    name: /^(Reallocate|Reschedule) Class$/,
    exact: true,
  });
  await expect(action).toBeVisible();
  await expect(action).toBeDisabled();
  await expect(page.getByTestId("global-no_replacement")).toBeVisible();
});

test("No Replacement Found shows only read-only details even for a saved escalation case, with no recovery controls", async ({
  page,
}) => {
  const requests = await escalatedMap(page, {
    overrideCandidates: [nearOverride],
  });
  await selectLearner(page, "No Replacement Found");
  await expect(page.getByTestId("no-replacement-view-only")).toBeVisible();
  await expect(page.getByTestId("escalation-resolution")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Confirm Manual Override" }),
  ).toHaveCount(0);
  expect(requests.some((r) => r.action === "overrideSearch")).toBe(false);
  expect(writesOf(requests)).toHaveLength(0);
});

test("global views surface roster failures instead of claiming there are no learners", async ({
  page,
}) => {
  await mockedMap(page, { rosterFailure: true });
  await openLearnerView(page, "global-affected");
  const panel = page.getByRole("region", {
    name: "Affected Learners",
    exact: true,
  });
  // Preserve the existing roster query's retry/backoff policy.
  await expect(panel.getByRole("alert")).toContainText("Local roster failed", {
    timeout: 15000,
  });
  await expect(
    panel.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(panel.getByText(/No pending-response/)).toHaveCount(0);
});

test("polling only reads coverage data and never writes or dispatches", async ({
  page,
}) => {
  await page.clock.install();
  const requests = await mockedMap(page);
  await openLearnerView(page, "global-affected");
  await page.clock.runFor(61000);
  expect(
    requests.every((r) =>
      ["affected", "search", "scheduleLearners"].includes(String(r.action)),
    ),
  ).toBe(true);
  // Notification History now lives in the Reallocated pane only.
  await expect(
    page.getByRole("button", { name: "Notification History", exact: true }),
  ).toHaveCount(0);
  await openLearnerView(page, "global-reallocated");
  await expect(
    page.getByRole("button", { name: "Notification History", exact: true }),
  ).toBeVisible();
});
test("bulk reallocation in Schedule Management commits reviewed choices through the existing actions", async ({
  page,
}) => {
  const requests = await mockedMap(page, { learnerCount: 3 });
  await openBulkForInstructor(page, "Unavailable");
  const dialog = page.getByRole("dialog", {
    name: "Bulk Reallocate — Unavailable",
    exact: true,
  });
  await expect(dialog.getByTestId("bulk-row")).toHaveCount(3);
  await expect(dialog.getByTestId("bulk-suggestion")).toHaveCount(3);
  await dialog
    .getByLabel("Shared reassignment reason")
    .fill("Reviewed multiple learners for this trainer");
  await dialog
    .getByRole("button", {
      name: "Apply reason to unfinished rows",
      exact: true,
    })
    .click();
  await dialog
    .getByRole("button", { name: "Confirm all valid row choices", exact: true })
    .click();
  await dialog
    .getByRole("button", {
      name: "Review selected assignments (3)",
      exact: true,
    })
    .click();
  await expect(dialog.getByTestId("bulk-reviewed-row")).toHaveCount(3);
  await dialog
    .getByRole("button", {
      name: "Commit 3 valid reviewed assignments",
      exact: true,
    })
    .click();
  await expect(dialog.getByTestId("bulk-summary")).toContainText(
    "3 completed · 0 need attention",
  );
  expect(requests.filter((r) => r.action === "reschedule")).toHaveLength(3);
  expect(
    new Set(
      requests
        .filter((r) => r.action === "reschedule")
        .map((r) => r.scheduleId),
    ).size,
  ).toBe(3);
  await dialog
    .getByRole("button", { name: "Close bulk workspace", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Notification History", exact: true }),
  ).toHaveCount(0);
});
test("denied coverage reads never expose bulk entry or cached learner rows", async ({
  page,
}) => {
  const requests = await mockedMap(page, {
    backendFailure: {
      status: 403,
      body: { error: "Admin/Support access required" },
    },
  });
  await expect(
    page
      .getByRole("region", { name: "Affected Learners", exact: true })
      .getByRole("alert"),
  ).toContainText("Admin/Support access required");
  await expect(
    page
      .getByTestId("reallocation-focus")
      .getByTestId("instructor-bulk-reallocate"),
  ).toHaveCount(0);
  await expect(page.getByTestId("trainer-learner-row")).toHaveCount(0);
  expect(writesOf(requests)).toHaveLength(0);
});
