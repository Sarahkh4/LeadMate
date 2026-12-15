/**
 * M6: nudges and closing (FRD 5.4), alerts (5.3), CSV upload (FR-L4) and
 * export, dashboard (FR-U4), opt-outs, settings with the AI spend cap
 * (FR-A3, FR-U5) and the audit log (FR-C5). Simulate mode: nothing is sent.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { inWindowForZone } from "../../src/lib/leads/intake";
import { SMS_STATE_ZONES } from "../../src/lib/sms/rules";
import { runSendQueue } from "../../src/lib/sms/worker.server";
import { admin, cleanupPhones, ORG_A, seed, signIn, testPhone } from "./helpers";
import { signTelnyx } from "./telnyx-test-key";

test.skip(process.env.E2E_REAL_AI === "1", "these tests drive the pretend AI");

const MOCK = "http://localhost:3101";
const phones = Array.from({ length: 12 }, (_, i) => testPhone(120 + i));
const dayState = Object.entries(SMS_STATE_ZONES).find(([, z]) => inWindowForZone(new Date(), z))?.[0] ?? "TX";
/** Somewhere it is daytime now, so these tests also run while the whole US sleeps. */
const dayZone = ["America/New_York", "America/Los_Angeles", "Pacific/Auckland", "Asia/Tokyo", "Asia/Karachi", "Europe/London"].find((z) => inWindowForZone(new Date(), z))!;
const HOUR = 3_600_000;

const reply = (r: Record<string, unknown>) => JSON.stringify({ reply: "Thanks!", extracted_answers: [], intent: "answering", action: "none", reason: "", ...r });
const menu = (page: Page, name: string) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name }).click();

async function newLead(request: APIRequestContext, n: number): Promise<string> {
  const res = await request.post("/api/public/leads", {
    headers: { "x-api-key": seed.apiKeyOrgA },
    data: { campaign_key: "knee", first_name: "Robin", last_name: "Vale", phone: testPhone(n), state: dayState, consent_text: "I agree to receive text messages.", consent_at: new Date().toISOString() },
  });
  const body = await res.json();
  expect(body.status, JSON.stringify(body)).toBe("queued");
  if (body.held_for_quiet_hours) {
    await admin.from("leads").update({ tz: dayZone }).eq("id", body.lead_id);
    const { data: m } = await admin.from("messages").select("id").eq("conversation_id", body.conversation_id).single();
    await admin.from("send_queue").update({ due_at: new Date().toISOString() }).eq("message_id", m!.id);
    await request.post("/api/cron/send-queue", { headers: { "x-cron-secret": process.env.CRON_SECRET! } });
  }
  await expect.poll(async () => (await admin.from("messages").select("status").eq("conversation_id", body.conversation_id).single()).data?.status, { timeout: 30_000 }).toBe("simulated");
  return body.conversation_id;
}
async function leadTexts(request: APIRequestContext, n: number, text: string) {
  const id = `m6-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const body = JSON.stringify({ data: { id: `ev-${id}`, event_type: "message.received", payload: { id, text, from: { phone_number: testPhone(n) }, to: [{ phone_number: "+15125550100" }] } } });
  expect((await request.post("/api/public/webhooks/telnyx", { headers: signTelnyx(body), data: body })).status()).toBe(200);
}
/** Pretend every text in this conversation happened `hours` earlier. */
async function age(conversation: string, hours: number) {
  const { data } = await admin.from("messages").select("id, sent_at, created_at").eq("conversation_id", conversation);
  for (const m of data ?? []) {
    const back = (t: string | null) => (t ? new Date(Date.parse(t) - hours * HOUR).toISOString() : null);
    await admin.from("messages").update({ sent_at: back(m.sent_at), created_at: back(m.created_at)! }).eq("id", m.id);
  }
}
const runJob = async (request: APIRequestContext) => {
  const res = await request.post("/api/cron/nudges", { headers: { "x-cron-secret": process.env.CRON_SECRET! } });
  expect(res.status()).toBe(200);
  return res.json();
};
const nudges = async (c: string) => (await admin.from("messages").select("body, status").eq("conversation_id", c).eq("kind", "nudge").order("created_at")).data ?? [];
const conv = async (c: string) => (await admin.from("conversations").select("status, nudges_sent").eq("id", c).single()).data!;

test.beforeAll(async ({ request }) => {
  expect(process.env.SMS_MODE?.trim()).not.toBe("live");
  await request.post(`${MOCK}/__reset`);
  await cleanupPhones(phones);
});
test.afterAll(async () => {
  await cleanupPhones(phones);
  await admin.from("orgs").update({ ai_monthly_cap_cents: 500 }).eq("id", ORG_A);
});

test("the new timed jobs are locked without the secret", async ({ request }) => {
  expect((await request.post("/api/cron/nudges")).status()).toBe(401);
  expect((await request.post("/api/cron/retention")).status()).toBe(401);
});

test("a silent lead gets one nudge after 2 h, one after 24 h, then is closed; a late reply reopens", async ({ request }) => {
  const c = await newLead(request, 120);
  await runJob(request);
  expect(await nudges(c)).toHaveLength(0); // too early

  await age(c, 2.1);
  await runJob(request);
  await runJob(request); // running again straight away must not repeat it
  let n = await nudges(c);
  expect(n).toHaveLength(1);
  expect(n[0].body).toMatch(/^Acme Research: Hi Robin/);
  expect(n[0].status).toBe("simulated");

  await age(c, 23);
  await runJob(request);
  n = await nudges(c);
  expect(n).toHaveLength(2);

  await age(c, 24.1);
  await runJob(request);
  expect(await nudges(c)).toHaveLength(2); // never a third
  expect((await conv(c)).status).toBe("no_response");

  await request.post(`${MOCK}/__queue`, { data: { replies: [reply({ reply: "Welcome back! How old are you?", extracted_answers: [{ question_id: "knee_pain", value: true }] })] } });
  await leadTexts(request, 120, "sorry, was away. yes my knee hurts");
  await expect.poll(async () => (await conv(c)).status, { timeout: 30_000 }).toBe("active");
});

test("a nudge still waiting is cancelled when the lead answers first", async ({ request }) => {
  const c = await newLead(request, 121);
  const { data: id } = await admin.rpc("queue_nudge", { p_conversation: c, p_expected: 0, p_body: "Acme Research: still there?", p_due_at: new Date(Date.now() + HOUR).toISOString() });
  await admin.from("messages").insert({ org_id: ORG_A, conversation_id: c, direction: "in", body: "I'm here", author: "lead", status: "received" });
  await runSendQueue({ limit: 50, now: new Date(Date.now() + 2 * HOUR) });
  const { data: m } = await admin.from("messages").select("status").eq("id", id).single();
  expect(m?.status).toBe("cancelled");
});

test("staff are alerted live when a lead needs a person, and can open it", async ({ page, request }) => {
  await signIn(page, seed.users.agentA);
  const link = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /Alerts/ });
  const c = await newLead(request, 122);
  await request.post(`${MOCK}/__queue`, { data: { replies: [reply({ reply: "A member of our team will follow up.", intent: "question", action: "escalate" }), JSON.stringify({ summary: "Robin asked about pay and wants a call." })] } });
  await leadTexts(request, 122, "how much does it pay?");
  await expect(link).toContainText("unread", { timeout: 30_000 }); // no reload
  await link.click();
  const alert = page.getByRole("list", { name: "Alerts" }).getByRole("button").filter({ hasText: "Robin asked about pay" });
  await alert.click();
  await expect(page).toHaveURL(new RegExp(`/app/conversations/${c}`));
  await expect.poll(async () => (await admin.from("notifications").select("read_at").eq("conversation_id", c).single()).data?.read_at).not.toBeNull();
});

test("CSV upload: the preview says what is refused and why, then only good rows are added", async ({ page }) => {
  await admin.from("suppressions").insert({ org_id: ORG_A, phone_e164: testPhone(124), reason: "manual" });
  const ok = `I agree to receive text messages,${new Date().toISOString()},${dayState}`;
  const csv = [
    "First Name,Last Name,Phone,Consent,Consent Date,State,Notes",
    `Uma,"Stone, Jr",${testPhone(123)},${ok},"likes ""mornings"""`,
    `Opted,Out,${testPhone(124)},${ok},`,
    `No,Consent,${testPhone(125)},email only,2026-01-01,${dayState},`,
    `Twice,Same,${testPhone(123)},${ok},`,
    `Bad,Phone,12345,${ok},`,
  ].join("\r\n");
  await signIn(page, seed.users.managerA);
  await menu(page, "Upload leads");
  await page.getByLabel("Campaign").selectOption({ label: "Knee pain study (test)" });
  await page.getByLabel("CSV file").setInputFiles({ name: "leads.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await page.getByRole("button", { name: "Preview" }).click();
  const table = page.getByRole("table", { name: "Rows in the file" });
  await expect(page.getByText(/1 will be texted.*3 refused, 1 can't be read/)).toBeVisible();
  await expect(table.getByRole("row", { name: /Opted Out/ })).toContainText("number is opted out");
  await expect(table.getByRole("row", { name: /No Consent/ })).toContainText("no SMS consent");
  await expect(table.getByRole("row", { name: /Twice Same/ })).toContainText("earlier in this file");
  const { count: before } = await admin.from("leads").select("id", { count: "exact", head: true }).eq("org_id", ORG_A).eq("phone_e164", testPhone(123));
  expect(before).toBe(0); // a preview adds nothing

  await page.getByRole("button", { name: "Add 1 lead and text them" }).click();
  await expect(page.getByText("1 added, 1 duplicates, 2 refused, 1 couldn't be read.")).toBeVisible();
  const { data: leads } = await admin.from("leads").select("last_name, custom, refused_reason").eq("org_id", ORG_A).eq("phone_e164", testPhone(123)).is("refused_reason", null);
  expect(leads).toEqual([{ last_name: "Stone, Jr", custom: { Notes: 'likes "mornings"' }, refused_reason: null }]);
});

test("a manager can export conversations; an agent can't", async ({ page, browser }) => {
  await signIn(page, seed.users.managerA);
  await menu(page, "Inbox");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const csv = readFileSync(await (await download).path(), "utf8");
  expect(csv).toContain("Started,Campaign,First name");
  expect(csv).toContain(testPhone(123));
  expect(csv).toContain('"Stone, Jr"');

  const ctx = await browser.newContext();
  const agent = await ctx.newPage();
  await signIn(agent, seed.users.agentA);
  await agent.goto("/app/inbox");
  await expect(agent.getByText(/\d+ shown/)).toBeVisible();
  await expect(agent.getByRole("button", { name: "Export CSV" })).toHaveCount(0);
  await agent.goto("/app/import");
  await expect(agent.getByText("Only owners and managers can upload leads.")).toBeVisible();
  await ctx.close();
});

test("the dashboard shows this period's figures, per campaign; agents don't get it", async ({ page, browser }) => {
  await signIn(page, seed.users.viewerA);
  await menu(page, "Dashboard");
  await expect(page.getByText("Time to first text", { exact: true })).toBeVisible();
  const row = page.getByRole("table", { name: "By campaign" }).getByRole("row", { name: /Knee pain study/ });
  const leadsIn = Number(await row.getByRole("cell").first().textContent());
  const from = new Date(Date.now() - 24 * HOUR).toISOString();
  const { data: knee } = await admin.from("campaigns").select("id").eq("org_id", ORG_A).eq("key", "knee").single();
  const { count } = await admin.from("leads").select("id", { count: "exact", head: true }).eq("campaign_id", knee!.id).gte("created_at", from);
  expect(leadsIn).toBe(count);

  const ctx = await browser.newContext();
  const agent = await ctx.newPage();
  await signIn(agent, seed.users.agentA);
  await expect(agent.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Dashboard" })).toHaveCount(0);
  await agent.goto("/app/dashboard");
  await expect(agent.getByText("The dashboard is for owners")).toBeVisible();
  await ctx.close();
});

test("opt-outs: staff can add and remove their own, never a STOP", async ({ page }) => {
  await admin.from("suppressions").insert({ org_id: ORG_A, phone_e164: testPhone(126), reason: "stop" });
  await signIn(page, seed.users.managerA);
  await menu(page, "Opt-outs");
  await page.getByLabel("Phone number").fill("123");
  await page.getByRole("button", { name: "Never text this number" }).click();
  await expect(page.getByRole("alert")).toHaveText("Enter a valid US phone number.");
  await page.getByLabel("Phone number").fill(testPhone(127));
  await page.getByRole("button", { name: "Never text this number" }).click();
  const row = page.getByRole("row", { name: new RegExp(testPhone(127).slice(1)) });
  await expect(row).toContainText("Added by staff");
  const stopRow = page.getByRole("row", { name: new RegExp(testPhone(126).slice(1)) });
  await expect(stopRow).toContainText("Texted STOP");
  await expect(stopRow.getByRole("button")).toHaveCount(0);
  page.once("dialog", (d) => d.accept());
  await row.getByRole("button", { name: /Remove/ }).click();
  await expect(row).toHaveCount(0);
});

test("settings: plain errors, a saved cap that pauses the AI, and the change in the audit log", async ({ page }) => {
  await signIn(page, seed.users.ownerA);
  await menu(page, "Settings");
  await expect(page.getByText("Texting is in")).toContainText("simulate");
  await page.getByLabel("Default time zone").fill("Mars/Base");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByRole("alert")).toHaveText("Not a time zone (e.g. America/New_York).");
  await page.getByLabel("Default time zone").fill("America/New_York");
  await page.getByLabel("Monthly spend cap").fill("0");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await expect(page.getByText("Cap reached: the AI is paused")).toBeVisible();

  await menu(page, "Audit log");
  await page.getByLabel("Show").selectOption("settings");
  const entry = page.getByRole("table").getByRole("row").nth(1);
  await expect(entry).toContainText(seed.users.ownerA.email);
  await expect(entry).toContainText('"ai_monthly_cap_cents":500');
  await expect(entry).toContainText('"ai_monthly_cap_cents":0');
});

test("a manager sees the audit log but not settings", async ({ page }) => {
  await signIn(page, seed.users.managerA);
  await menu(page, "Audit log");
  await page.getByLabel("Only what people did").check();
  await expect(page.getByRole("table")).toContainText("optout.add");
  await page.goto("/app/settings");
  await expect(page.getByText("Only the organisation's owner can change settings.")).toBeVisible();
});
