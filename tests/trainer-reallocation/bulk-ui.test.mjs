/* eslint-env es2020 */
// Actual multi-row workspace/controller/query hooks in an offline browser.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, test } from "node:test";

import { chromium, expect } from "@playwright/test";

import { bulkBrowserBundle, bulkFixtureCss } from "./bulk-browser.mjs";

const source = "00000000-0000-4000-8000-000000000040",
  x = "00000000-0000-4000-8000-000000000041",
  y = "00000000-0000-4000-8000-000000000042";
const bundle = await bulkBrowserBundle();
let browser;
before(async () => {
  browser = await chromium.launch(
    existsSync("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
      ? { channel: "msedge" }
      : {},
  );
});
after(async () => {
  await browser?.close();
});
function fixture() {
  const ids = [100, 101, 102, 103];
  const schedules = ids.map((id, i) => ({
    id,
    learner_id: i < 2 ? "learner-a" : i === 2 ? "learner-b" : "learner-c",
    instructor_id: source,
    date: "2035-05-15",
    start_time: `${String(9 + i).padStart(2, "0")}:00:00`,
    end_time: `${String(10 + i).padStart(2, "0")}:00:00`,
    status: "booked",
    isTentative: false,
    started_at: null,
  }));
  const context = {
    instructor: {
      id_instructor: source,
      name: "Unavailable trainer",
      status: "inactive",
    },
    learners: ["learner-a", "learner-b", "learner-c"].map((id, i) => ({
      learner: {
        id,
        name: `Learner ${String.fromCharCode(65 + i)}`,
        enabled: true,
        remaining_classes: 6,
      },
      coverageStatus: "pending",
      reallocationStatus: "Reallocation Pending",
      schedules: schedules.filter((s) => s.learner_id === id),
      reallocatedClasses: [],
    })),
    cases: [],
    history: [],
  };
  const searches = Object.fromEntries(
    ids.map((id, i) => {
      const slot = {
        date: "2035-05-16",
        start_time: `${String(9 + i).padStart(2, "0")}:00`,
        end_time: `${String(10 + i).padStart(2, "0")}:00`,
        preferred: true,
      };
      return [
        id,
        {
          candidates: [
            {
              id: x,
              name: "Ranked first",
              distanceKm: 1,
              workload: 0,
              slots: [slot],
            },
            {
              id: y,
              name: "Eligible alternative",
              distanceKm: 2,
              workload: 1,
              slots: [slot],
            },
          ],
          marketSearchComplete: true,
          stage: "service-area",
        },
      ];
    }),
  );
  const state = {
    context,
    searches,
    calls: [],
    fail: new Set(),
    searchError: new Set(),
    holdSearch: new Map(),
    holdCommit: false,
    release: null,
    failRefresh: false,
    grants: ["schedule_management"],
    superAdmin: false,
  };
  const request = async (body) => {
    state.calls.push(structuredClone(body));
    if (!state.superAdmin && !state.grants.includes("schedule_management"))
      return {
        status: 403,
        body: { error: "Admin/Support access required" },
      };
    if (body.action === "affectedBatch")
      return state.failRefresh
        ? { status: 503, body: { error: "Discovery unavailable" } }
        : {
            status: 200,
            body: {
              results: body.instructorIds.map((id) => ({
                instructorId: id,
                data: structuredClone(context),
              })),
            },
          };
    if (body.action === "search") {
      if (state.holdSearch.has(body.scheduleId))
        await new Promise((resolve) =>
          state.holdSearch.set(body.scheduleId, resolve),
        );
      if (state.searchError.has(body.scheduleId))
        return {
          status: 503,
          body: { error: "Synthetic row eligibility failed" },
        };
      return { status: 200, body: structuredClone(searches[body.scheduleId]) };
    }
    if (body.action === "reschedule") {
      if (state.holdCommit)
        await new Promise((resolve) => {
          state.release = resolve;
        });
      const item = context.learners.find((l) =>
        l.schedules.some((s) => s.id === body.scheduleId),
      );
      const schedule = item?.schedules.find((s) => s.id === body.scheduleId);
      if (
        !schedule ||
        Object.entries(body.expected).some(([k, v]) => schedule[k] !== v)
      )
        return {
          status: 409,
          body: { error: "The class changed. Refresh the queue." },
        };
      if (state.fail.has(body.scheduleId)) {
        state.fail.delete(body.scheduleId);
        searches[body.scheduleId].candidates = searches[
          body.scheduleId
        ].candidates.filter((c) => c.id !== body.replacementId);
        return {
          status: 409,
          body: { error: "Slot conflict: trainer became unavailable" },
        };
      }
      if (!body.reason?.trim())
        return { status: 400, body: { error: "Reason required" } };
      const c = searches[body.scheduleId].candidates.find(
        (r) => r.id === body.replacementId,
      );
      if (
        !c?.slots.some(
          (s) =>
            s.date === body.slot.date &&
            s.start_time === body.slot.start_time &&
            s.end_time === body.slot.end_time,
        )
      )
        return { status: 409, body: { error: "Selected slot unavailable" } };
      const saved = { ...schedule, instructor_id: c.id, ...body.slot };
      item.schedules = item.schedules.filter((s) => s.id !== schedule.id);
      item.reallocatedClasses.push({
        audit_id: `audit-${schedule.id}`,
        original_instructor_id: source,
        learner_id: item.learner.id,
        schedule_id: schedule.id,
        new_instructor_id: c.id,
        new_instructor_name: c.name,
        awaiting_acceptance: false,
        schedule: saved,
        reassigned_at: "2035-05-01T00:00:00Z",
      });
      if (!item.schedules.length) {
        item.coverageStatus = "reallocated";
        item.reallocationStatus = "Reallocated";
        item.schedules = item.reallocatedClasses.map((r) => r.schedule);
      }
      return { status: 200, body: { status: "reallocated" } };
    }
    if (body.action === "overrideSearch")
      return { status: 200, body: { candidates: [], reasons: {} } };
    throw new Error(`Unexpected bulk I/O ${body.action}`);
  };
  return { state, request };
}
async function screen(options = {}) {
  const f = fixture();
  if (options.configure) options.configure(f.state);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 960 },
  });
  await context.route("**/*", (route) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.exposeFunction("__bulkAPI", f.request);
  await page.setContent(bulkFixtureCss() + '<div id="root"></div>');
  await page.evaluate(
    (data) => {
      window.__bulkState = data;
    },
    {
      sourceId: source,
      sourceName: "Unavailable trainer",
      user: options.anonymous ? null : { id: "viewer" },
      permissions: options.permissions ?? f.state.grants,
      superAdmin: options.superAdmin ?? false,
    },
  );
  await page.addScriptTag({ content: bundle });
  return {
    ...f,
    page,
    close: async () => {
      await context.close();
      assert.deepEqual(errors, []);
    },
  };
}
const row = (p, id) =>
  p
    .getByTestId("bulk-row")
    .filter({ has: p.locator(`[aria-label="Reason for class ${id}"]`) });
const rawRow = (p, id) =>
  p.locator(`[data-testid="bulk-row"][data-schedule-id="${id}"]`);
async function loaded(p) {
  await expect(p.getByTestId("bulk-row")).toHaveCount(4);
  await expect(p.getByTestId("bulk-suggestion")).toHaveCount(4);
}
async function sharedReason(p) {
  await p
    .getByLabel("Shared reassignment reason")
    .fill("Trainer unavailable: reviewed by Operations");
  await p
    .getByRole("button", {
      name: "Apply reason to unfinished rows",
      exact: true,
    })
    .click();
}
async function confirm(p, id) {
  await row(p, id)
    .getByRole("button", {
      name: /Accept suggestion|Confirm chosen replacement/,
    })
    .click();
}
async function review(p) {
  await p.getByRole("button", { name: /Review selected assignments/ }).click();
  await expect(p.getByTestId("bulk-review")).toBeVisible();
}

test("one trainer loads three learners/four classes, one canonical search per class and all ranked suggestions inline", async () => {
  const p = await screen();
  try {
    await loaded(p.page);
    await expect(p.page.getByTestId("bulk-summary")).toContainText(
      "3 learners · 4 class rows",
    );
    assert.deepEqual(
      [
        ...new Set(
          p.state.calls
            .filter((c) => c.action === "search")
            .map((c) => c.scheduleId),
        ),
      ].sort(),
      [100, 101, 102, 103],
    );
    assert(
      p.state.calls.every((c) =>
        ["affectedBatch", "search"].includes(c.action),
      ),
    );
  } finally {
    await p.close();
  }
});
test("mandatory reason blocks acceptance/commit; choosing another row never loses existing choices", async () => {
  const p = await screen();
  try {
    await loaded(p.page);
    await expect(
      row(p.page, 100).getByRole("button", {
        name: "Accept suggestion",
        exact: true,
      }),
    ).toBeDisabled();
    await sharedReason(p.page);
    await confirm(p.page, 100);
    await row(p.page, 102)
      .getByLabel("Replacement trainer for class 102")
      .selectOption(y);
    await expect(
      row(p.page, 100).getByLabel("Include class 100"),
    ).toBeChecked();
    await expect(row(p.page, 100).getByTestId("bulk-choice")).toContainText(
      "Ranked first",
    );
    await expect(row(p.page, 102).getByTestId("bulk-choice")).toContainText(
      "Eligible alternative",
    );
    await confirm(p.page, 102);
    await expect(
      row(p.page, 102).getByLabel("Include class 102"),
    ).toBeChecked();
    await row(p.page, 101)
      .getByLabel("Reason for class 101")
      .fill("Different note");
    await expect(
      row(p.page, 100).getByLabel("Include class 100"),
    ).toBeChecked();
    await expect(
      row(p.page, 102).getByLabel("Include class 102"),
    ).toBeChecked();
    assert.equal(
      p.state.calls.filter((c) => c.action === "reschedule").length,
      0,
    );
  } finally {
    await p.close();
  }
});
test("complete single-pass flow: three learners, override, review, partial success, retained successes, failed-row refresh/review/retry", async () => {
  const p = await screen({ configure: (s) => s.fail.add(102) });
  try {
    await loaded(p.page);
    await sharedReason(p.page);
    await row(p.page, 103)
      .getByLabel("Replacement trainer for class 103")
      .selectOption(y);
    await p.page
      .getByRole("button", {
        name: "Confirm all valid row choices",
        exact: true,
      })
      .click();
    await review(p.page);
    await expect(p.page.getByTestId("bulk-reviewed-row")).toHaveCount(4);
    await expect(p.page.getByTestId("bulk-review")).toContainText(
      "Alternative eligible choice",
    );
    await p.page
      .getByRole("button", {
        name: "Commit 4 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(p.page.getByTestId("bulk-summary")).toContainText(
      "3 completed · 1 need attention",
    );
    await expect(rawRow(p.page, 102)).toContainText(
      "Slot conflict: trainer became unavailable",
    );
    for (const id of [100, 101, 103])
      await expect(rawRow(p.page, id)).toContainText("Assignment completed");
    await expect(
      rawRow(p.page, 102).getByRole("button", {
        name: "Accept suggestion",
        exact: true,
      }),
    ).toBeDisabled();
    await rawRow(p.page, 102)
      .getByRole("button", { name: "Refresh / review this row", exact: true })
      .click();
    await expect(rawRow(p.page, 102)).toContainText(
      "Selected trainer/slot is no longer",
    );
    await row(p.page, 102)
      .getByLabel("Replacement trainer for class 102")
      .selectOption(y);
    await confirm(p.page, 102);
    await p.page
      .getByRole("button", {
        name: "Commit 1 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(p.page.getByTestId("bulk-summary")).toContainText(
      "4 completed · 0 need attention",
    );
    for (const id of [100, 101, 103])
      assert.equal(
        p.state.calls.filter(
          (c) => c.action === "reschedule" && c.scheduleId === id,
        ).length,
        1,
      );
    assert.equal(
      p.state.calls.filter(
        (c) => c.action === "reschedule" && c.scheduleId === 102,
      ).length,
      2,
    );
    assert(
      p.state.calls
        .filter((c) => c.action === "reschedule")
        .every(
          (c) =>
            c.reason &&
            c.expected.learner_id &&
            c.expected.instructor_id === source,
        ),
    );
  } finally {
    await p.close();
  }
});
test("multi-class learner remains canonically Pending after one class and becomes Reallocated only after all affected classes", async () => {
  const p = await screen();
  try {
    await loaded(p.page);
    await sharedReason(p.page);
    await confirm(p.page, 100);
    await review(p.page);
    await p.page
      .getByRole("button", {
        name: "Commit 1 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(
      rawRow(p.page, 100).getByTestId("bulk-learner-progress"),
    ).toContainText("Pending");
    await p.page
      .getByRole("button", { name: "Back to all rows", exact: true })
      .click();
    await confirm(p.page, 101);
    await review(p.page);
    await p.page
      .getByRole("button", {
        name: "Commit 1 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(
      rawRow(p.page, 100).getByTestId("bulk-learner-progress"),
    ).toContainText("Reallocated");
    assert.equal(
      p.state.calls.filter(
        (c) => c.action === "reschedule" && c.scheduleId === 100,
      ).length,
      1,
    );
  } finally {
    await p.close();
  }
});
test("search loading/error/no-replacement states are independent and do not block other valid rows", async () => {
  const p = await screen({
    configure: (s) => {
      s.holdSearch.set(101, null);
      s.searchError.add(102);
      s.searches[103] = {
        candidates: [],
        marketSearchComplete: true,
        stage: "service-area",
      };
    },
  });
  try {
    await expect(p.page.getByTestId("bulk-row")).toHaveCount(4);
    await expect(rawRow(p.page, 101)).toContainText("Finding replacement");
    await expect(rawRow(p.page, 102)).toContainText(
      "Synthetic row eligibility failed",
    );
    await expect(rawRow(p.page, 103)).toContainText("No Replacement Found");
    await sharedReason(p.page);
    await confirm(p.page, 100);
    await review(p.page);
    await p.page
      .getByRole("button", {
        name: "Commit 1 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(rawRow(p.page, 100)).toContainText("Assignment completed");
    assert.equal(
      p.state.calls.filter((c) => c.action === "reschedule").length,
      1,
    );
    p.state.holdSearch.get(101)();
    p.state.holdSearch.delete(101);
  } finally {
    await p.close();
  }
});
for (const grants of [[], ["instructor_management"]])
  test(`existing backend module denial hides classes for ${JSON.stringify(grants)}`, async () => {
    const p = await screen({
      configure: (s) => {
        s.grants = grants;
      },
    });
    try {
      await expect(p.page.getByRole("alert")).toContainText(
        "access was denied",
      );
      await expect(p.page.getByTestId("bulk-row")).toHaveCount(0);
      assert.equal(
        p.state.calls.filter((c) => c.action === "reschedule").length,
        0,
      );
    } finally {
      await p.close();
    }
  });
test("incomplete zero-candidate search is unverified, not a No Replacement finding", async () => {
  const p = await screen({
    configure: (s) => {
      s.searches[103].candidates = [];
      s.searches[103].marketSearchComplete = false;
    },
  });
  try {
    await expect(p.page.getByTestId("bulk-row")).toHaveCount(4);
    await expect(rawRow(p.page, 103)).toContainText(
      "Replacement eligibility could not be fully checked",
    );
    await expect(p.page.getByTestId("bulk-summary")).toContainText(
      "0 no replacement",
    );
    await expect(
      rawRow(p.page, 103).getByLabel("Include class 103"),
    ).toBeDisabled();
    assert.equal(
      p.state.calls.filter((c) => c.action === "reschedule").length,
      0,
    );
  } finally {
    await p.close();
  }
});
test("anonymous entry does not mount discovery hooks", async () => {
  const p = await screen({ anonymous: true });
  try {
    await expect(
      p.page.getByText("Sign in required to use bulk reallocation."),
    ).toBeVisible();
    assert.equal(p.state.calls.length, 0);
  } finally {
    await p.close();
  }
});
test("backend View denial hides retained rows until successful access revalidation", async () => {
  const p = await screen();
  try {
    await loaded(p.page);
    p.state.grants = [];
    await p.page
      .getByRole("button", {
        name: "Refresh classes and failed rows",
        exact: true,
      })
      .click();
    await expect(p.page.getByRole("alert")).toContainText("access was denied");
    await expect(p.page.getByTestId("bulk-row")).toHaveCount(0);
    await expect(p.page.getByText("Learner A", { exact: true })).toHaveCount(0);
    p.state.grants = ["schedule_management"];
    await p.page
      .getByRole("button", { name: "Retry access", exact: true })
      .click();
    await loaded(p.page);
  } finally {
    await p.close();
  }
});
test("account switch never seeds another account's rows, choices or reasons from the shared QueryClient", async () => {
  const p = await screen();
  try {
    await loaded(p.page);
    await sharedReason(p.page);
    await confirm(p.page, 100);
    p.state.failRefresh = true;
    await p.page.evaluate(() => {
      window.__bulkState.user = { id: "different-account" };
      window.__bulkRerender();
    });
    await expect(p.page.getByTestId("bulk-row")).toHaveCount(0);
    await expect(p.page.getByRole("alert")).toContainText(
      "Discovery unavailable",
    );
    await expect(p.page.getByText("Learner A", { exact: true })).toHaveCount(0);
    p.state.failRefresh = false;
    p.state.context.learners[0].learner.name = "New account learner";
    await p.page
      .getByRole("button", {
        name: "Refresh classes and failed rows",
        exact: true,
      })
      .click();
    await loaded(p.page);
    await expect(
      row(p.page, 100).getByLabel("Reason for class 100"),
    ).toHaveValue("");
    await expect(
      row(p.page, 100).getByLabel("Include class 100"),
    ).not.toBeChecked();
    await expect(row(p.page, 100)).toContainText("New account learner");
  } finally {
    await p.close();
  }
});
test("existing super-admin bypass opens bulk workspace without grant rows", async () => {
  const p = await screen({
    permissions: [],
    superAdmin: true,
    configure: (s) => {
      s.superAdmin = true;
    },
  });
  try {
    await loaded(p.page);
  } finally {
    await p.close();
  }
});
test("backend permission revocation during commit rejects writes and stops later attempts", async () => {
  const p = await screen();
  try {
    await loaded(p.page);
    await sharedReason(p.page);
    await p.page
      .getByRole("button", {
        name: "Confirm all valid row choices",
        exact: true,
      })
      .click();
    await review(p.page);
    p.state.grants = [];
    await p.page
      .getByRole("button", {
        name: "Commit 4 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect(p.page.getByRole("alert")).toContainText("access was denied");
    await expect(p.page.getByTestId("bulk-row")).toHaveCount(0);
    assert.equal(
      p.state.calls.filter((c) => c.action === "reschedule").length,
      1,
    );
    assert.equal(
      p.state.context.learners.reduce(
        (n, l) => n + l.reallocatedClasses.length,
        0,
      ),
      0,
    );
    // Restoring the existing module grant is not an automatic retry. A fresh
    // authorized read can reveal the retained drafts, but cannot write them.
    p.state.grants = ["schedule_management"];
    await p.page
      .getByRole("button", { name: "Retry access", exact: true })
      .click();
    await p.page
      .getByRole("button", { name: "Back to all rows", exact: true })
      .click();
    await loaded(p.page);
    assert.equal(
      p.state.calls.filter((c) => c.action === "reschedule").length,
      1,
    );
  } finally {
    await p.close();
  }
});
test("refresh preserves other reviewed rows and invalidates only a materially changed class identity", async () => {
  const p = await screen();
  try {
    await loaded(p.page);
    await sharedReason(p.page);
    await confirm(p.page, 100);
    await confirm(p.page, 102);
    const s = p.state.context.learners[0].schedules[0];
    s.start_time = "08:00:00";
    s.end_time = "09:00:00";
    await p.page
      .getByRole("button", {
        name: "Refresh classes and failed rows",
        exact: true,
      })
      .click();
    await expect(
      row(p.page, 100).getByLabel("Include class 100"),
    ).not.toBeChecked();
    await expect(
      row(p.page, 102).getByLabel("Include class 102"),
    ).toBeChecked();
    await expect(row(p.page, 100)).toContainText("Class identity changed");
  } finally {
    await p.close();
  }
});
test("stop after current class preserves unsubmitted reviewed choices and never retries saved assignments", async () => {
  const p = await screen({
    configure: (s) => {
      s.holdCommit = true;
    },
  });
  try {
    await loaded(p.page);
    await sharedReason(p.page);
    await p.page
      .getByRole("button", {
        name: "Confirm all valid row choices",
        exact: true,
      })
      .click();
    await review(p.page);
    await p.page
      .getByRole("button", {
        name: "Commit 4 valid reviewed assignments",
        exact: true,
      })
      .click();
    await expect.poll(() => typeof p.state.release).toBe("function");
    await p.page
      .getByRole("button", { name: "Stop after current class", exact: true })
      .click();
    p.state.holdCommit = false;
    p.state.release();
    await expect(p.page.getByTestId("bulk-summary")).toContainText(
      "1 completed",
    );
    await expect(
      p.page.getByText(/Stopped after the current class/),
    ).toBeVisible();
    assert.equal(
      p.state.calls.filter((c) => c.action === "reschedule").length,
      1,
    );
  } finally {
    await p.close();
  }
});
test("filtering the row list retains simultaneous selections; review still includes hidden selections", async () => {
  const p = await screen();
  try {
    await loaded(p.page);
    await sharedReason(p.page);
    await confirm(p.page, 100);
    await confirm(p.page, 102);
    await p.page.getByLabel("Find bulk learner").fill("Learner B");
    await expect(p.page.getByTestId("bulk-row")).toHaveCount(1);
    await review(p.page);
    await expect(p.page.getByTestId("bulk-reviewed-row")).toHaveCount(2);
    await expect(p.page.getByTestId("bulk-review")).toContainText("Learner A");
    await expect(p.page.getByTestId("bulk-review")).toContainText("Learner B");
  } finally {
    await p.close();
  }
});
test("existing no-replacement cases retain manual resolution without a feature permission gate", async () => {
  const p = await screen({
    configure: (s) => {
      s.context.cases.push({
        id: "00000000-0000-4000-8000-000000000070",
        schedule_id: 102,
        status: "no_replacement",
        escalation_reason: "no_replacement:existing",
      });
      s.searches[102] = {
        candidates: [],
        marketSearchComplete: true,
        stage: "service-area",
      };
    },
  });
  try {
    await expect(rawRow(p.page, 102)).toContainText(
      "No Replacement Found · existing case",
    );
    await expect(
      rawRow(p.page, 102).getByRole("button", {
        name: "Resolve No Replacement case",
      }),
    ).toBeVisible();
    await expect(
      rawRow(p.page, 102).getByLabel("Replacement trainer for class 102"),
    ).toHaveCount(0);
    assert(!p.state.calls.some((c) => /override|reschedule/.test(c.action)));
  } finally {
    await p.close();
  }
});
