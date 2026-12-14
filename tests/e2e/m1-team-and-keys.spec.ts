/**
 * M1 owner tools in a real browser: adding a teammate, roles, and API keys
 * (created in the page, used against the lead webhook, then revoked).
 */
import { expect, test } from "@playwright/test";
import { admin, cleanupPhones, ORG_A, seed, signIn, testPhone } from "./helpers";

test.describe("team (owner)", () => {
  const email = `e2e-agent-${Date.now()}@example.com`;
  const tempPassword = `Temp-${Date.now()}-pass`;

  test.afterAll(async () => {
    const { data } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    const u = data?.users.find((x) => x.email === email);
    if (u) await admin.auth.admin.deleteUser(u.id); // members row goes with it
  });

  test("owner adds an agent, who can then sign in to the right org", async ({ page, browser }) => {
    await signIn(page, seed.users.ownerA);
    await page.getByRole("link", { name: "Team" }).click();
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Role", { exact: true }).selectOption("agent");
    await page.getByLabel("Temporary password").fill(tempPassword);
    await page.getByRole("button", { name: "Add teammate" }).click();
    await expect(page.getByText(`Login created for ${email}`)).toBeVisible();
    await expect(page.getByRole("table", { name: "Team members" })).toContainText(email);

    // The new person signs in, in a separate browser session.
    const ctx = await browser.newContext();
    const theirs = await ctx.newPage();
    await signIn(theirs, { email, password: tempPassword });
    await expect(theirs.getByRole("heading", { level: 1 })).toHaveText("Test Org A");
    await expect(theirs.getByText("You're signed in as")).toContainText("Agent");
    await expect(theirs.getByRole("link", { name: "API keys" })).toHaveCount(0);
    await ctx.close();

    // Owner promotes them, then removes them; both are audited.
    await page.getByRole("combobox", { name: `Role for ${email}` }).selectOption("manager");
    await expect(page.getByText("Role updated")).toBeVisible();
    page.once("dialog", (d) => d.accept());
    await page.getByRole("row", { name: new RegExp(email) }).getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText("Removed from the organisation")).toBeVisible();
    await expect(page.getByRole("table", { name: "Team members" })).not.toContainText(email);

    const { data: audit } = await admin.from("audit_log").select("action").eq("org_id", ORG_A).in("action", ["member.add", "member.role", "member.remove"]).order("created_at", { ascending: false }).limit(3);
    expect(audit?.map((a) => a.action).sort()).toEqual(["member.add", "member.remove", "member.role"]);
  });

  test("the last owner can't be demoted", async ({ page }) => {
    await signIn(page, seed.users.ownerA);
    await page.getByRole("link", { name: "Team" }).click();
    await page.getByRole("combobox", { name: `Role for ${seed.users.ownerA.email}` }).selectOption("viewer");
    await expect(page.getByText("An organisation needs at least one owner")).toBeVisible();
    const { data } = await admin.from("members").select("role").eq("org_id", ORG_A).eq("email", seed.users.ownerA.email).single();
    expect(data?.role).toBe("owner");
  });
});

test.describe("API keys (owner)", () => {
  const phone = testPhone(60);
  test.afterAll(async () => {
    await cleanupPhones([phone]);
    await admin.from("api_keys").delete().eq("org_id", ORG_A).like("name", "E2E key%");
  });

  test("create a key, see it once, use it for a lead, revoke it", async ({ page, request }) => {
    await signIn(page, seed.users.ownerA);
    await page.getByRole("link", { name: "API keys" }).click();
    const name = `E2E key ${Date.now()}`;
    await page.getByLabel("Name (where it's used)").fill(name);
    await page.getByRole("button", { name: "Create key" }).click();

    const keyBox = page.getByRole("textbox", { name: "New API key" });
    await expect(keyBox).toBeVisible();
    const key = await keyBox.inputValue();
    expect(key).toMatch(/^lck_[A-Za-z0-9_-]{43}$/);

    // Only a hash is stored: the key itself is nowhere in the database.
    const { data: rows } = await admin.from("api_keys").select("key_hash, key_prefix").eq("org_id", ORG_A).eq("name", name);
    expect(rows).toHaveLength(1);
    expect(rows![0].key_hash).not.toContain(key);
    expect(key.startsWith(rows![0].key_prefix)).toBe(true);

    // After "I've saved it" the key is gone from the page for good.
    await page.getByRole("button", { name: "I've saved it" }).click();
    await expect(keyBox).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("row", { name: new RegExp(name) })).toContainText(key.slice(0, 8));
    await expect(page.getByText(key)).toHaveCount(0);

    // The key works on the lead webhook…
    const lead = {
      campaign_key: "knee", first_name: "Kim", phone,
      consent_text: "I agree to receive text messages from Acme Research.", consent_at: new Date().toISOString(),
    };
    const ok = await request.post("/api/public/leads", { headers: { "x-api-key": key }, data: lead });
    expect(ok.status()).toBe(200);
    expect((await ok.json()).status).toMatch(/queued|duplicate/);

    // …until it is revoked in the page.
    page.once("dialog", (d) => d.accept());
    await page.getByRole("row", { name: new RegExp(name) }).getByRole("button", { name: "Revoke" }).click();
    await expect(page.getByRole("row", { name: new RegExp(name) })).toContainText("Revoked");
    const after = await request.post("/api/public/leads", { headers: { "x-api-key": key }, data: lead });
    expect(after.status()).toBe(401);
    expect((await after.json()).error).toMatch(/revoked/i);
  });
});
