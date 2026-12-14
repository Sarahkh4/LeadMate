/**
 * M3 through the app's real web address: the lead webhook, consent,
 * suppression, duplicates, quiet hours, the opening text (simulated, never
 * sent), the cron door and the Telnyx door. FRD section 14 tests 1-3.
 */
import { expect, test, type APIRequestContext } from "@playwright/test";
import { inWindowForZone, nextSendTimeForZone } from "../../src/lib/leads/intake";
import { SMS_STATE_ZONES } from "../../src/lib/sms/rules";
import { admin, cleanupPhones, ORG_A, seed, testPhone } from "./helpers";

const KEY = seed.apiKeyOrgA;
const phones = [1, 2, 3, 4, 5, 6, 7].map(testPhone);
const lead = (n: number, extra: Record<string, unknown> = {}) => ({
  campaign_key: "knee",
  first_name: "Pat",
  phone: testPhone(n),
  consent_text: "I agree to receive calls and text messages from Acme Research.",
  consent_at: new Date().toISOString(),
  ...extra,
});
const post = (request: APIRequestContext, data: unknown, headers: Record<string, string> = { "x-api-key": KEY }) =>
  request.post("/api/public/leads", { headers, data: data as Record<string, unknown> });

const now = new Date();
const states = Object.entries(SMS_STATE_ZONES);
const openState = states.find(([, z]) => inWindowForZone(now, z))?.[0];
const closedState = states.find(([, z]) => !inWindowForZone(now, z))?.[0];

test.beforeAll(async () => {
  expect(process.env.SMS_MODE?.trim(), "these tests must never run in live mode").not.toBe("live");
  await cleanupPhones(phones);
});
test.afterAll(async () => cleanupPhones(phones));

test("the doors are locked: no key, wrong key, cron and Telnyx without secrets", async ({ request }) => {
  expect((await post(request, lead(1), {})).status()).toBe(401);
  expect((await post(request, lead(1), { "x-api-key": "lck_" + "x".repeat(43) })).status()).toBe(401);
  expect((await request.post("/api/cron/send-queue")).status()).toBe(401);
  expect((await request.post("/api/cron/send-queue", { headers: { "x-cron-secret": "wrong" } })).status()).toBe(401);
  expect((await request.post("/api/public/webhooks/telnyx", { data: { data: { event_type: "message.finalized" } } })).status()).toBe(401);
});

test("bad input is refused with reasons (FR-L1, FR-L2)", async ({ request }) => {
  const notJson = await request.post("/api/public/leads", { headers: { "x-api-key": KEY, "content-type": "application/json" }, data: "{oops" });
  expect(notJson.status()).toBe(400);
  const missing = await post(request, { campaign_key: "knee" });
  expect(missing.status()).toBe(400);
  expect((await missing.json()).issues.length).toBeGreaterThanOrEqual(3);
  const uk = await post(request, lead(1, { phone: "+44 20 7946 0958" }));
  expect(uk.status()).toBe(400);
  expect((await uk.json()).error).toMatch(/US/);
  expect((await post(request, lead(1, { campaign_key: "nope" }))).status()).toBe(404);
});

test("acceptance 3: no SMS consent → refused 'no SMS consent', logged, nothing queued", async ({ request }) => {
  const res = await post(request, lead(2, { consent_text: "You may contact me by email." }));
  const body = await res.json();
  expect(body).toMatchObject({ ok: false, status: "refused", reason: "no SMS consent" });
  const { data: l } = await admin.from("leads").select("refused_reason").eq("id", body.lead_id).single();
  expect(l?.refused_reason).toBe("no SMS consent");
  const { count } = await admin.from("conversations").select("id", { count: "exact", head: true }).eq("lead_id", body.lead_id);
  expect(count).toBe(0);
});

test("acceptance 1: in the daytime, the opening text goes within 60 s (simulated)", async ({ request }) => {
  test.skip(!openState, "no US state is between 9am and 8pm right now");
  const t0 = Date.now();
  const res = await post(request, lead(3, { state: openState }));
  const body = await res.json();
  expect(body).toMatchObject({ ok: true, status: "queued", held_for_quiet_hours: false });

  let msg: { body: string; status: string; sent_at: string | null; kind: string } | null = null;
  await expect
    .poll(async () => {
      const { data } = await admin.from("messages").select("body, status, sent_at, kind").eq("conversation_id", body.conversation_id).maybeSingle();
      msg = data;
      return data?.status;
    }, { timeout: 60_000, intervals: [1000] })
    .toBe("simulated");
  expect(Date.parse(msg!.sent_at!) - t0).toBeLessThan(60_000);
  expect(msg!.kind).toBe("opening");
  expect(msg!.body.startsWith("Acme Research: ")).toBe(true);
  expect(msg!.body).toContain("Hi Pat,");
  expect(msg!.body.endsWith("Reply STOP to opt out.")).toBe(true);

  // Duplicate rule (FRD 5.1): same phone, same campaign → linked, not a second conversation.
  const dup = await (await post(request, lead(3, { state: openState }))).json();
  expect(dup).toMatchObject({ ok: true, status: "duplicate", conversation_id: body.conversation_id });
});

test("acceptance 2: at night, the text is held for 9:00am local, not sent", async ({ request }) => {
  test.skip(!closedState, "every US state is between 9am and 8pm right now");
  const zone = SMS_STATE_ZONES[closedState!];
  const body = await (await post(request, lead(4, { state: closedState }))).json();
  expect(body).toMatchObject({ ok: true, status: "queued", held_for_quiet_hours: true });
  const sendAt = new Date(body.send_at);
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(sendAt));
  expect(hour).toBe(9);
  expect(Math.abs(sendAt.getTime() - nextSendTimeForZone(new Date(), zone).getTime())).toBeLessThan(16 * 60_000);
  // Even when the worker runs, it stays queued.
  const cron = await request.post("/api/cron/send-queue", { headers: { "x-cron-secret": process.env.CRON_SECRET! } });
  expect(cron.status()).toBe(200);
  const { data: m } = await admin.from("messages").select("status").eq("conversation_id", body.conversation_id).single();
  expect(m?.status).toBe("queued");
});

test("an opted-out number is refused and logged", async ({ request }) => {
  await admin.from("suppressions").insert({ org_id: ORG_A, phone_e164: testPhone(5), reason: "manual" });
  const body = await (await post(request, lead(5))).json();
  expect(body).toMatchObject({ ok: false, status: "refused" });
  expect(body.reason).toMatch(/opted out/);
});

test("the time zone comes from state, then ZIP, then area code (FR-L5)", async ({ request }) => {
  const fromZip = await (await post(request, lead(6, { zip: "98101" }))).json(); // Seattle
  const fromArea = await (await post(request, lead(7))).json(); // 512 = Texas
  const { data: a } = await admin.from("leads").select("tz, state").eq("id", fromZip.lead_id).single();
  const { data: b } = await admin.from("leads").select("tz, state").eq("id", fromArea.lead_id).single();
  expect(a).toEqual({ tz: "America/Los_Angeles", state: "WA" });
  expect(b).toEqual({ tz: "America/Chicago", state: "TX" });
});

test("the cron worker runs with its secret and is logged in cron_runs", async ({ request }) => {
  const res = await request.post("/api/cron/send-queue", { headers: { "x-cron-secret": process.env.CRON_SECRET! } });
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body.ok).toBe(true);
  expect(typeof body.claimed).toBe("number");
  const { data } = await admin.from("cron_runs").select("ok, finished_at").eq("job", "send-queue").order("started_at", { ascending: false }).limit(1).single();
  expect(data?.ok).toBe(true);
  expect(data?.finished_at).not.toBeNull();
});
