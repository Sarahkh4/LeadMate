/**
 * M5 in a real browser: the campaign editor, the Test conversation panel,
 * the live inbox, the conversation page, take-over, agent texts, notes,
 * outcomes, roles (FRD 14 test 14) and script versions (FR-S4).
 * M5's goal: "A manager builds a campaign and runs it without code."
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { inWindowForZone } from "../../src/lib/leads/intake";
import { SMS_STATE_ZONES } from "../../src/lib/sms/rules";
import { admin, cleanupPhones, ORG_A, seed, signIn, testPhone } from "./helpers";
import { signTelnyx } from "./telnyx-test-key";

test.skip(process.env.E2E_REAL_AI === "1", "these tests drive the pretend AI");
test.describe.configure({ mode: "serial" });

const MOCK = "http://localhost:3101";
const KEY = `e2e-built-${Date.now().toString(36)}`;
const phones = [110, 111, 112, 113].map(testPhone);
const dayState = Object.entries(SMS_STATE_ZONES).find(([, z]) => inWindowForZone(new Date(), z))?.[0] ?? "TX";
let campaignId = "";
let conversationId = "";
/** The real "Take over" request an agent's page sent, replayed later as a Viewer. */
let takeOverRequest: { url: string; body: string; headers: Record<string, string> } | null = null;

const reply = (r: Record<string, unknown>) => JSON.stringify({ reply: "Thanks!", extracted_answers: [], intent: "answering", action: "none", reason: "", ...r });
async function mockQueue(request: APIRequestContext, ...replies: string[]) {
  await request.post(`${MOCK}/__queue`, { data: { replies } });
}
async function newLead(request: APIRequestContext, n: number, campaignKey = KEY) {
  const res = await request.post("/api/public/leads", {
    headers: { "x-api-key": seed.apiKeyOrgA },
    data: { campaign_key: campaignKey, first_name: "Jordan", last_name: "Lee", phone: testPhone(n), state: dayState, consent_text: "I agree to receive text messages.", consent_at: new Date().toISOString(), source: "e2e" },
  });
  const body = await res.json();
  expect(body.status, JSON.stringify(body)).toBe("queued");
  return body.conversation_id as string;
}
async function leadTexts(request: APIRequestContext, n: number, text: string) {
  const id = `m5-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const body = JSON.stringify({ data: { id: `ev-${id}`, event_type: "message.received", payload: { id, text, from: { phone_number: testPhone(n) }, to: [{ phone_number: "+15125550100" }] } } });
  expect((await request.post("/api/public/webhooks/telnyx", { headers: signTelnyx(body), data: body })).status()).toBe(200);
}
async function openConversation(page: Page, id: string) {
  await page.goto(`/app/conversations/${id}`);
  await expect(page.getByRole("list", { name: "Text thread" })).toBeVisible();
}

test.beforeAll(async ({ request }) => {
  await request.post(`${MOCK}/__reset`);
  await cleanupPhones(phones);
});
test.afterAll(async () => {
  await cleanupPhones(phones);
  const { data: c } = await admin.from("campaigns").select("id").eq("org_id", ORG_A).like("key", "e2e-built-%");
  for (const row of c ?? []) {
    await admin.from("conversations").delete().eq("campaign_id", row.id);
    await admin.from("campaigns").delete().eq("id", row.id);
  }
});

test("a manager builds a campaign in the editor, without code", async ({ page }) => {
  await signIn(page, seed.users.managerA);
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Campaigns" }).click();
  await page.getByRole("link", { name: "New campaign" }).click();
  await expect(page.getByRole("heading", { name: "New campaign" })).toBeVisible();

  await page.getByLabel("Campaign name").fill("E2E hip study");
  await page.getByLabel("Key (used by your form or website)").fill(KEY);
  await page.getByLabel("Brand name").fill("Hip Health");
  await page.getByLabel("Booking link (optional)").fill("https://example.com/book/hip");

  // Question 1: yes/no, not a fit if "no".
  await page.getByRole("button", { name: "Yes / No" }).click();
  const q1 = page.getByRole("group", { name: "Question 1" });
  await q1.getByLabel("Wording").fill("Do you have hip pain most days?");
  await q1.getByLabel("Wording").blur();
  await q1.getByLabel("Not a fit if they answer").selectOption("no");
  await expect(q1.getByLabel("Answer id")).toHaveValue("do_you_have_hip_pain_most_days");

  // Question 2: a number between 30 and 80.
  await page.getByRole("button", { name: "Number" }).click();
  const q2 = page.getByRole("group", { name: "Question 2" });
  await q2.getByLabel("Wording").fill("How old are you?");
  await q2.getByLabel("Answer id").fill("age_years");
  await q2.getByLabel("Lowest allowed").fill("30");
  await q2.getByLabel("Highest allowed").fill("80");

  // A reserved id is refused with a clear message.
  await q2.getByLabel("Answer id").fill("age");
  await expect(page.getByText(/the id "age" is reserved/)).toBeVisible();
  await q2.getByLabel("Answer id").fill("age_years");

  await page.getByRole("button", { name: "Add FAQ" }).click();
  await page.locator("#faq-q-0").fill("Where is the clinic?");
  await page.locator("#faq-a-0").fill("In Dallas, Texas.");
  await page.getByLabel("Campaign is on (new leads get texted)").check();
  await page.getByRole("button", { name: "Save campaign" }).click();

  await expect(page.getByText("Campaign saved")).toBeVisible();
  await expect(page).toHaveURL(/\/app\/campaigns\/[0-9a-f-]{36}$/);
  campaignId = page.url().split("/").pop()!;
  await expect(page.getByText("Script version 1")).toBeVisible();

  const { data: c } = await admin.from("campaigns").select("key, brand_name, active, booking_url, current_version").eq("id", campaignId).single();
  expect(c).toMatchObject({ key: KEY, brand_name: "Hip Health", active: true, booking_url: "https://example.com/book/hip", current_version: 1 });
  const { data: v } = await admin.from("campaign_versions").select("questions, faq").eq("campaign_id", campaignId).eq("version", 1).single();
  expect((v!.questions as Array<{ id: string }>).map((q) => q.id)).toEqual(["do_you_have_hip_pain_most_days", "age_years"]);
  expect(v!.faq).toEqual([{ q: "Where is the clinic?", a: "In Dallas, Texas." }]);
});

test("the Test conversation panel shows the AI's reply and answers, and stores or sends nothing", async ({ page, request }) => {
  await signIn(page, seed.users.managerA);
  await page.goto(`/app/campaigns/${campaignId}`);
  const thread = page.getByRole("list", { name: "Test thread" });
  await expect(thread).toContainText("Hip Health: Hi Alex");
  await mockQueue(request, reply({ reply: "Got it. How old are you?", extracted_answers: [{ question_id: "do_you_have_hip_pain_most_days", value: true }] }));

  const { count: before } = await admin.from("messages").select("id", { count: "exact", head: true }).eq("org_id", ORG_A);
  await page.getByLabel("Your reply as the lead").fill("yes, every day");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(thread).toContainText("Hip Health: Got it. How old are you?");
  await expect(page.getByText("do_you_have_hip_pain_most_days: true")).toBeVisible();
  await expect(page.getByText("Next question: How old are you?")).toBeVisible();

  // A dropped AI reply is shown as such.
  await mockQueue(request, reply({ reply: "Visit hipcure.com for $500 off!" }));
  await page.getByLabel("Your reply as the lead").fill("tell me more");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText(/AI reply dropped|Goes to a person/)).toBeVisible();

  const { count: after } = await admin.from("messages").select("id", { count: "exact", head: true }).eq("org_id", ORG_A);
  expect(after).toBe(before);
});

test("a new lead appears in the inbox live, and runs on the built campaign", async ({ page, request }) => {
  await signIn(page, seed.users.ownerA);
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Inbox" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  // Let the live connection settle, then a lead arrives while the page is open.
  await page.waitForTimeout(2000);
  conversationId = await newLead(request, 110);
  const row = page.getByRole("link", { name: /Jordan Lee/ });
  await expect(row).toBeVisible({ timeout: 30_000 }); // no reload: the inbox updates itself
  await expect(row).toContainText("E2E hip study");

  await mockQueue(request, reply({ reply: "Thanks! How old are you?", extracted_answers: [{ question_id: "do_you_have_hip_pain_most_days", value: true }] }));
  await leadTexts(request, 110, "yes I do");
  await row.click();
  const thread = page.getByRole("list", { name: "Text thread" });
  await expect(thread).toContainText("Hip Health: Hi Jordan");
  await expect(thread).toContainText("yes I do", { timeout: 30_000 });
  await expect(thread).toContainText("Hip Health: Thanks! How old are you?", { timeout: 30_000 });
  await expect(page.getByText("Hip pain most days?").or(page.getByText("Do you have hip pain most days?"))).toBeVisible();
  await expect(page.getByText("I agree to receive text messages.")).toBeVisible(); // consent record
});

test("a lead that arrives before the live connection is ready is not missed", async ({ page, request }) => {
  // Hold the live connection back 4 s, as a slow or dropped network would.
  await page.routeWebSocket(/realtime/, async (ws) => {
    await new Promise((r) => setTimeout(r, 4000));
    ws.connectToServer();
  });
  await signIn(page, seed.users.ownerA);
  await page.goto("/app/inbox");
  await expect(page.getByText(/\d+ shown/)).toBeVisible();
  const id = await newLead(request, 113);
  await expect(page.locator(`a[href="/app/conversations/${id}"]`)).toBeVisible({ timeout: 25_000 });
});

test("take over, text the lead (STOP line on the first text), add a note, hand back, mark the outcome", async ({ page, request }) => {
  await signIn(page, seed.users.agentA);
  await openConversation(page, conversationId);
  const sent = page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/_serverFn/"));
  await page.getByRole("button", { name: "Take over" }).click();
  const req = await sent;
  takeOverRequest = { url: req.url(), body: req.postData() ?? "", headers: req.headers() };
  await expect(page.getByText("You've taken over")).toBeVisible();

  // While taken over, the AI stays silent (FRD 14 test 12).
  await mockQueue(request, reply({ reply: "AI should stay quiet" }));
  await leadTexts(request, 110, "hello? still there?");
  await expect(page.getByRole("list", { name: "Text thread" })).toContainText("hello? still there?", { timeout: 30_000 });

  await page.getByLabel(/Your text to/).fill("Hi Jordan, this is Sam from the clinic. Can I call you at 3pm?");
  await page.getByRole("button", { name: "Send text" }).click();
  const thread = page.getByRole("list", { name: "Text thread" });
  await expect(thread).toContainText("Hip Health: Hi Jordan, this is Sam from the clinic. Can I call you at 3pm? Reply STOP to opt out.", { timeout: 30_000 });
  await page.getByLabel(/Your text to/).fill("Great, talk soon.");
  await page.getByRole("button", { name: "Send text" }).click();
  await expect(thread).toContainText("Hip Health: Great, talk soon.", { timeout: 30_000 });
  await expect(thread).not.toContainText("Great, talk soon. Reply STOP");
  await expect(thread).not.toContainText("AI should stay quiet");

  await page.getByLabel("Add a note").fill("Prefers calls after 3pm.");
  await page.getByRole("button", { name: "Add note" }).click();
  await expect(page.getByRole("list", { name: "Notes" })).toContainText("Prefers calls after 3pm.");

  await page.getByRole("button", { name: "Hand back to AI" }).click();
  await expect(page.getByText("Handed back to the AI")).toBeVisible();
  await page.getByLabel("Mark outcome").selectOption("qualified");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Outcome saved")).toBeVisible();

  const { data: conv } = await admin.from("conversations").select("status, ai_paused, assigned_to").eq("id", conversationId).single();
  expect(conv).toMatchObject({ status: "qualified", ai_paused: false });
  const { data: audit } = await admin.from("audit_log").select("action").eq("entity_id", conversationId).in("action", ["convo.take_over", "convo.hand_back", "convo.outcome", "convo.note"]);
  expect(new Set(audit?.map((a) => a.action))).toEqual(new Set(["convo.take_over", "convo.hand_back", "convo.outcome", "convo.note"]));
});

test("acceptance 14: a Viewer sees masked phone numbers and no take-over button", async ({ page }) => {
  await signIn(page, seed.users.viewerA);
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Inbox" }).click();
  const row = page.locator(`a[href="/app/conversations/${conversationId}"]`);
  await expect(row).toContainText(`(•••) •••-${testPhone(110).slice(-4)}`);
  await expect(row).not.toContainText(testPhone(110));
  await row.click();
  await expect(page.getByLabel("Phone")).toHaveText(`(•••) •••-${testPhone(110).slice(-4)}`);
  await expect(page.getByRole("button", { name: "Take over" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Hand back to AI" })).toHaveCount(0);
  await expect(page.getByLabel("Add a note")).toHaveCount(0);
  // The button being hidden is not the protection: the SERVER must refuse. Send
  // the exact request the agent's page sent, with the Viewer's own login.
  expect(takeOverRequest).not.toBeNull();
  const token = await page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => x.startsWith("sb-") && x.endsWith("-auth-token"))!;
    return JSON.parse(localStorage.getItem(k)!).access_token as string;
  });
  const { "content-length": _len, cookie: _c, host: _h, ...headers } = takeOverRequest!.headers;
  const res = await page.request.post(takeOverRequest!.url, { headers: { ...headers, authorization: `Bearer ${token}` }, data: takeOverRequest!.body });
  expect(await res.text()).toContain("can only read conversations");
  const { data: untouched } = await admin.from("conversations").select("ai_paused").eq("id", conversationId).single();
  expect(untouched?.ai_paused).toBe(false);
});

test("agents see only conversations assigned to them or to nobody", async ({ page, request }) => {
  const other = await newLead(request, 111);
  const { data: mgr } = await admin.from("members").select("user_id").eq("org_id", ORG_A).eq("email", seed.users.managerA.email).single();
  await admin.from("conversations").update({ assigned_to: mgr!.user_id }).eq("id", other);
  const mine = await newLead(request, 112);

  await signIn(page, seed.users.agentA);
  await page.goto("/app/inbox");
  const list = page.getByRole("list", { name: "Conversations" });
  await expect(list).toBeVisible();
  await expect(page.locator(`a[href="/app/conversations/${mine}"]`)).toBeVisible();
  await expect(page.locator(`a[href="/app/conversations/${other}"]`)).toHaveCount(0);
  await page.goto(`/app/conversations/${other}`);
  await expect(page.getByText("assigned to someone else")).toBeVisible();
});

test("FR-S4: changing the questions of a campaign in use saves a new version; running conversations keep theirs", async ({ page }) => {
  await signIn(page, seed.users.managerA);
  await page.goto(`/app/campaigns/${campaignId}`);
  await expect(page.getByText(/conversation\(s\) use it/)).toBeVisible();
  const q2 = page.getByRole("group", { name: "Question 2" });
  await q2.getByLabel("Highest allowed").fill("85");
  await page.getByRole("button", { name: "Save campaign" }).click();
  await expect(page.getByText("Saved as version 2")).toBeVisible();

  const { data: c } = await admin.from("campaigns").select("current_version").eq("id", campaignId).single();
  expect(c?.current_version).toBe(2);
  const { data: conv } = await admin.from("conversations").select("campaign_version").eq("id", conversationId).single();
  expect(conv?.campaign_version).toBe(1);
  const { data: versions } = await admin.from("campaign_versions").select("version, questions").eq("campaign_id", campaignId).order("version");
  expect(versions?.map((v) => v.version)).toEqual([1, 2]);
  expect((versions![0].questions as Array<{ max?: number }>)[1].max).toBe(80);
  expect((versions![1].questions as Array<{ max?: number }>)[1].max).toBe(85);
});

test("a Viewer can't change a campaign", async ({ page }) => {
  await signIn(page, seed.users.viewerA);
  await page.goto(`/app/campaigns/${campaignId}`);
  await expect(page.getByText("Read only")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save campaign" })).toHaveCount(0);
  await expect(page.getByLabel("Campaign name")).toBeDisabled();
});
