import { expect, test } from "@playwright/test";
import { loadEnv } from "vite";

const project = new URL(
  loadEnv("development", process.cwd(), "VITE_SUPABASE_URL").VITE_SUPABASE_URL,
).hostname.split(".")[0];
async function setup(page: import("@playwright/test").Page) {
  const requests: unknown[] = [];
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.includes("/functions/v1/trainer-reallocation")) {
      requests.push(route.request().postDataJSON());
      return route.fulfill({
        status: 410,
        json: { error: "Learner decisions are no longer used" },
      });
    }
    if (url.pathname.includes("/rest/v1/")) return route.fulfill({ json: [] });
    if (url.pathname.includes("feature-flags"))
      return route.fulfill({
        json: { use_go_auth: false, shadow_auth_enabled: false },
      });
    if (url.origin === "http://localhost:4175") return route.continue();
    return route.abort();
  });
  await page.addInitScript(
    ({ project }) => {
      const user = {
        id: "40000000-0000-4000-8000-000000000001",
        phone: "919990000001",
        user_metadata: { user_role: "learner" },
        app_metadata: {},
        aud: "authenticated",
      };
      const token = `e30.${btoa(JSON.stringify({ exp: 4102444800, sub: user.id, role: "authenticated" }))}.test`;
      localStorage.setItem(
        `sb-${project}-auth-token`,
        JSON.stringify({
          access_token: token,
          refresh_token: "test",
          expires_at: 4102444800,
          expires_in: 999999,
          token_type: "bearer",
          user,
        }),
      );
    },
    { project },
  );
  return requests;
}
test("learner layout no longer polls for decisions or asks for instructor preferences", async ({
  page,
}) => {
  const requests = await setup(page);
  await page.goto("/help");
  await expect(
    page.getByRole("link", { name: "Help", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("complementary", {
      name: "Instructor preference requested",
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: /Keep Same Instructor|Choose New Instructor/,
    }),
  ).toHaveCount(0);
  expect(requests).toEqual([]);
});
test("old preference URLs leave the retired page without loading or saving choices", async ({
  page,
}) => {
  const requests = await setup(page);
  await page.goto(
    "/trainer-decisions?decision=30000000-0000-4000-8000-000000000001",
  );
  await expect(page).not.toHaveURL(/trainer-decisions/);
  await expect(
    page.getByRole("heading", { name: "Instructor preference", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: /Keep Same Instructor|Choose New Instructor/,
    }),
  ).toHaveCount(0);
  expect(requests).toEqual([]);
});
