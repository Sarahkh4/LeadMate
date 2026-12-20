/**
 * M7 stage 2: the public lead form at /f/<campaign key>, as a visitor uses it.
 * Test Org A's "knee" campaign has its form switched on (bun run seed:test).
 * Texts are simulated, never sent.
 */
import { expect, test, type Page } from "@playwright/test";
import { admin, cleanupPhones, ORG_A, testPhone } from "./helpers";

const phones = [150, 151, 152, 153, 154, 155].map(testPhone);
/** "(512) 555-0250" style, as a person types it. */
const typed = (e164: string) => `(${e164.slice(2, 5)}) ${e164.slice(5, 8)}-${e164.slice(8)}`;

test.beforeAll(async () => {
  expect(process.env.SMS_MODE?.trim(), "these tests must never run in live mode").not.toBe("live");
  await cleanupPhones(phones);
});
test.afterAll(async () => cleanupPhones(phones));

// Each test is its own "visitor", so the per-visitor limit of one test can't block another.
let visitor = 0;
test.beforeEach(async ({ page }) => {
  visitor++;
  await page.setExtraHTTPHeaders({ "x-forwarded-for": `203.0.113.${(Date.now() % 200) + visitor}` });
});

async function fill(page: Page, f: { phone: string; consent?: boolean; zip?: string }) {
  await page.goto("/f/knee");
  await expect(page.getByRole("heading", { name: "Contact Acme Research" })).toBeVisible();
  await page.getByLabel("First name").fill("Jordan");
  await page.getByLabel("Last name").fill("Reyes");
  await page.getByLabel("Mobile phone").fill(f.phone);
  await page.getByLabel("Email (optional)").fill("jordan@example.com");
  await page.getByLabel("ZIP code").fill(f.zip ?? "78701");
  await page.getByLabel("What are you interested in?").fill("A first visit");
  if (f.consent !== false) await page.getByRole("checkbox").check();
}
const send = (page: Page) => page.getByRole("button", { name: "Send" }).click();
const leadsFor = async (phone: string) =>
  (await admin.from("leads").select("id, first_name, last_name, email, zip, consent_text, consent_url, source, custom, refused_reason").eq("org_id", ORG_A).eq("phone_e164", phone)).data ?? [];

test("a valid enquiry is saved with the exact consent words, and the first text is queued", async ({ page }) => {
  await fill(page, { phone: typed(phones[0]) });
  const shownConsent = (await page.locator("label[for=consent]").textContent())!.trim();
  await send(page);
  await expect(page.getByRole("status")).toContainText("Thanks, Jordan!");
  await expect(page.getByRole("status")).toContainText("Acme Research will text you");

  const leads = await leadsFor(phones[0]);
  expect(leads).toHaveLength(1);
  const l = leads[0];
  expect(l).toMatchObject({ first_name: "Jordan", last_name: "Reyes", email: "jordan@example.com", zip: "78701", source: "Website form", refused_reason: null });
  expect(l.consent_text).toBe(shownConsent);
  expect(l.consent_url).toMatch(/\/f\/knee$/);
  expect(l.custom).toEqual({ service_interest: "A first visit" });
  const { data: conv } = await admin.from("conversations").select("id").eq("lead_id", l.id).single();
  const { data: opening } = await admin.from("messages").select("kind, body").eq("conversation_id", conv!.id).eq("kind", "opening").single();
  expect(opening!.body.startsWith("Acme Research: Hi Jordan")).toBe(true);
});

test("an invalid phone number is explained next to the field, and nothing is saved", async ({ page }) => {
  const leadCount = async () => (await admin.from("leads").select("id", { count: "exact", head: true }).eq("org_id", ORG_A)).count;
  const before = await leadCount();
  await fill(page, { phone: "12345" });
  await send(page);
  await expect(page.getByText("Please enter a valid US mobile number")).toBeVisible();
  await expect(page.getByLabel("Mobile phone")).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByRole("status")).toHaveCount(0);
  expect(await leadCount()).toBe(before);
});

test("without ticking the consent box, the form asks for it and saves nothing", async ({ page }) => {
  await fill(page, { phone: typed(phones[1]), consent: false });
  await send(page);
  await expect(page.getByText("Please tick the box to agree to text messages")).toBeVisible();
  expect(await leadsFor(phones[1])).toHaveLength(0);
  // Ticking it then sends fine.
  await page.getByRole("checkbox").check();
  await send(page);
  await expect(page.getByRole("status")).toContainText("Thanks, Jordan!");
  expect(await leadsFor(phones[1])).toHaveLength(1);
});

test("the same person sending twice is told we already have their details", async ({ page }) => {
  await fill(page, { phone: typed(phones[2]) });
  await send(page);
  await expect(page.getByRole("status")).toContainText("Thanks, Jordan!");
  await fill(page, { phone: typed(phones[2]) });
  await send(page);
  await expect(page.getByRole("status")).toContainText("We already have your details, we'll text you shortly.");
  const leads = await leadsFor(phones[2]);
  expect(leads.map((l) => l.refused_reason).sort()).toEqual(["duplicate", null].sort());
  const { count } = await admin.from("conversations").select("id", { count: "exact", head: true }).in("lead_id", leads.map((l) => l.id));
  expect(count).toBe(1); // still one conversation, so one opening text
});

test("a bot that fills the hidden field sees 'thanks', but nothing is saved", async ({ page }) => {
  await fill(page, { phone: typed(phones[3]) });
  await page.locator("#website").fill("https://spam.example.com", { force: true });
  await send(page);
  await expect(page.getByRole("status")).toContainText("Thanks");
  expect(await leadsFor(phones[3])).toHaveLength(0);
});

test("one visitor sending too many times is slowed down", async ({ page }) => {
  // The limit is 5 a visitor per 10 minutes; tries 1-5 get answers (here: a bad ZIP).
  await fill(page, { phone: typed(phones[4]), zip: "12" });
  for (let i = 0; i < 5; i++) {
    await send(page);
    await expect(page.getByText("Please enter your 5-digit ZIP code.")).toBeVisible();
  }
  await page.getByLabel("ZIP code").fill("78701");
  await send(page);
  await expect(page.getByRole("alert").filter({ hasText: "Too many tries from this device" })).toBeVisible();
  expect(await leadsFor(phones[4])).toHaveLength(0);
});

test("a form that doesn't exist (or is switched off) says so", async ({ page }) => {
  await page.goto("/f/no-such-form");
  await expect(page.getByRole("heading", { name: "Form not found" })).toBeVisible();
  // Test Org A's "sample" campaign exists but its form is off.
  await page.goto("/f/sample");
  await expect(page.getByRole("heading", { name: "Form not found" })).toBeVisible();
});
