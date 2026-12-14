/**
 * M1 in a real browser: sign-in, org isolation, roles, first-run onboarding.
 * Uses the test logins from `bun run seed:test`.
 */
import { expect, test } from "@playwright/test";
import { admin, seed, signIn } from "./helpers";

test.describe("signing in", () => {
  test("logged out, /app sends you to the sign-in page", async ({ page }) => {
    await page.goto("/app");
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  });

  test("a wrong password shows a clear error and stays on sign-in", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(seed.users.ownerA.email);
    await page.getByLabel("Password").fill("definitely-not-the-password");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toHaveText("Wrong email or password.");
    await expect(page).toHaveURL(/\/login/);
  });

  test("owner A signs in, sees her org and role, and can sign out", async ({ page }) => {
    await signIn(page, seed.users.ownerA);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Test Org A");
    await expect(page.getByText("You're signed in as")).toContainText("Owner");
    await expect(page.getByText(/simulate/)).toBeVisible();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login/);
    await page.goto("/app");
    await expect(page).toHaveURL(/\/login/);
  });
});

test.describe("another org's data is invisible (M1 acceptance)", () => {
  test("owner A sees only Org A, and only Org A's team", async ({ page }) => {
    await signIn(page, seed.users.ownerA);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Test Org A");
    await expect(page.getByRole("combobox", { name: "Organisation" })).toHaveCount(0); // only one org to switch to
    await page.getByRole("link", { name: "Team" }).click();
    const table = page.getByRole("table", { name: "Team members" });
    await expect(table).toContainText(seed.users.ownerA.email);
    await expect(table).toContainText(seed.users.viewerA.email);
    await expect(table).not.toContainText(seed.users.ownerB.email);
  });

  test("owner B sees only Org B, never Org A's people", async ({ page }) => {
    await signIn(page, seed.users.ownerB);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Test Org B");
    await page.getByRole("link", { name: "Team" }).click();
    const table = page.getByRole("table", { name: "Team members" });
    await expect(table).toContainText(seed.users.ownerB.email);
    await expect(table).not.toContainText(seed.users.ownerA.email);
    await expect(table).not.toContainText(seed.users.viewerA.email);
  });

  test("the browser's own database access can't read Org B either", async ({ page }) => {
    await signIn(page, seed.users.ownerA);
    // Ask Supabase directly from inside the signed-in page, as a curious user could.
    const seen = await page.evaluate(
      async ({ url, anon, orgB }) => {
        const key = Object.keys(localStorage).find((k) => k.startsWith("sb-") && k.endsWith("-auth-token"))!;
        const token = JSON.parse(localStorage.getItem(key)!).access_token;
        const headers = { apikey: anon, Authorization: `Bearer ${token}` };
        const get = async (path: string) => (await fetch(`${url}/rest/v1/${path}`, { headers })).json();
        return {
          orgB: await get(`orgs?id=eq.${orgB}&select=id`),
          campaignsB: await get(`campaigns?org_id=eq.${orgB}&select=id`),
          allOrgs: await get(`orgs?select=name`),
        };
      },
      { url: process.env.VITE_SUPABASE_URL!, anon: process.env.VITE_SUPABASE_ANON_KEY!, orgB: seed.orgIds["Test Org B"] },
    );
    expect(seen.orgB).toEqual([]);
    expect(seen.campaignsB).toEqual([]);
    expect(seen.allOrgs).toEqual([{ name: "Test Org A" }]);
  });
});

test.describe("a Viewer is read-only (FRD 3)", () => {
  test("no API keys page, no team controls", async ({ page }) => {
    await signIn(page, seed.users.viewerA);
    await expect(page.getByText("You're signed in as")).toContainText("Viewer");
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("link", { name: "API keys" })).toHaveCount(0);

    await page.goto("/app/api-keys");
    await expect(page.getByText("Only the organisation's owner can manage API keys.")).toBeVisible();

    await page.goto("/app/team");
    await expect(page.getByRole("table", { name: "Team members" })).toContainText(seed.users.ownerA.email);
    await expect(page.getByRole("combobox", { name: /Role for/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Add a teammate" })).toHaveCount(0);
  });
});

test.describe("first run: a new user names their organisation", () => {
  const email = `e2e-onboard-${Date.now()}@example.com`;
  const password = `E2e-${Date.now()}-pw`;
  let userId = "";

  test.beforeAll(async () => {
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (error) throw error;
    userId = data.user.id;
  });
  test.afterAll(async () => {
    const { data: mem } = await admin.from("members").select("org_id").eq("user_id", userId);
    for (const m of mem ?? []) await admin.from("orgs").delete().eq("id", m.org_id);
    await admin.auth.admin.deleteUser(userId);
  });

  test("creates the org and becomes its owner", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("Name your organisation")).toBeVisible();

    await page.getByLabel("Organisation name").fill("E2E Onboarding Org");
    await page.getByRole("button", { name: "Create organisation" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("E2E Onboarding Org");
    await expect(page.getByText("You're signed in as")).toContainText("Owner");

    const { data: audit } = await admin.from("audit_log").select("action, org_id").eq("actor_id", userId);
    expect(audit?.map((a) => a.action)).toContain("org.create");
  });
});
