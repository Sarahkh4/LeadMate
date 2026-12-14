/**
 * M3's queue guarantees, against the real database and the running app:
 * FRD 14 test 13 (two workers, each text once), abandoned claims, the daily
 * cap, the 120/minute limit, and Telnyx delivery receipts (FR-M5).
 * Simulate mode only: nothing is ever sent.
 */
import { expect, test } from "@playwright/test";
import { nextSendTimeForZone } from "../../src/lib/leads/intake";
import { runSendQueue } from "../../src/lib/sms/worker.server";
import { displayPrefix, generateApiKey, hashApiKey } from "../../src/lib/api-keys";
import { admin, cleanupPhones, ORG_A, testPhone } from "./helpers";
import { signTelnyx } from "./telnyx-test-key";

const racePhones = Array.from({ length: 12 }, (_, i) => testPhone(20 + i));
const allPhones = [...racePhones, testPhone(40), testPhone(50), testPhone(70), testPhone(71)];
let campaignId = "";

async function queueOpening(n: number, campaign = campaignId, dueAt = new Date()) {
  const { data, error } = await admin.rpc("intake_lead", {
    p_org: ORG_A,
    p_campaign: campaign,
    p_lead: { first_name: "Test", phone_e164: testPhone(n), tz: "America/Chicago", consent_text: "texts ok", consent_at: new Date().toISOString() },
    p_opening: `Acme Research: test ${n}. Reply STOP to opt out.`,
    p_due_at: dueAt.toISOString(),
  });
  if (error) throw error;
  return data as { lead_id: string; conversation_id: string; message_id: string };
}
/** A moment when Chicago is inside 9am-8pm, so these tests work at any hour. */
const chicagoOpen = () => nextSendTimeForZone(new Date(Date.now() + 1000), "America/Chicago");

test.beforeAll(async () => {
  expect(process.env.SMS_MODE?.trim()).not.toBe("live");
  const { data } = await admin.from("campaigns").select("id").eq("org_id", ORG_A).eq("key", "knee").single();
  campaignId = data!.id;
  await cleanupPhones(allPhones);
  await admin.from("campaigns").delete().eq("org_id", ORG_A).eq("key", "cap-test");
});
test.afterAll(async () => {
  await cleanupPhones(allPhones);
  await admin.from("campaigns").delete().eq("org_id", ORG_A).eq("key", "cap-test");
});

test("acceptance 13: two workers at once, every queued text sent exactly once", async () => {
  // ~12 database calls per text at ~0.25 s each from a laptop far from the database.
  test.setTimeout(300_000);
  const queued = [];
  for (let i = 0; i < racePhones.length; i++) queued.push(await queueOpening(20 + i));
  const ids = queued.map((q) => q.message_id);
  const when = chicagoOpen();
  const [w1, w2] = await Promise.all([runSendQueue({ limit: 50, now: when }), runSendQueue({ limit: 50, now: when })]);
  expect(w1.lost + w2.lost).toBe(0);
  for (let i = 0; i < 3; i++) await runSendQueue({ limit: 50, now: when }); // anything left for a third pass

  const { data: msgs } = await admin.from("messages").select("id, status").in("id", ids);
  expect(msgs!.every((m) => m.status === "simulated")).toBe(true);
  const { data: sends } = await admin.from("audit_log").select("entity_id").eq("action", "sms.simulate").in("entity_id", ids);
  const perText = new Map<string, number>();
  for (const s of sends ?? []) perText.set(s.entity_id, (perText.get(s.entity_id) ?? 0) + 1);
  expect(perText.size).toBe(12);
  expect([...perText.values()].every((n) => n === 1)).toBe(true);
  const { data: rows } = await admin.from("send_queue").select("outcome").in("message_id", ids);
  expect(rows!.every((r) => r.outcome === "simulated")).toBe(true);
});

test("a claim whose worker died is never sent again; a person is asked instead", async () => {
  const q = await queueOpening(40);
  const { data: claimed } = await admin.rpc("claim_send_queue", { p_limit: 50, p_lease_seconds: 60, p_now: new Date().toISOString() });
  expect((claimed as { message_id: string }[]).some((c) => c.message_id === q.message_id)).toBe(true);
  // The worker "dies". Ten minutes later the lease is long gone:
  await runSendQueue({ now: new Date(Date.now() + 10 * 60_000) });
  const { data: m } = await admin.from("messages").select("status").eq("id", q.message_id).single();
  const { data: c } = await admin.from("conversations").select("status").eq("id", q.conversation_id).single();
  expect(m?.status).toBe("failed");
  expect(c?.status).toBe("needs_human");
});

test("daily cap: a 4th text we start to one phone today waits for tomorrow (FRD 5.4)", async () => {
  const when = chicagoOpen();
  const first = await queueOpening(50, campaignId, new Date(Date.now() + 86_400_000));
  for (let i = 0; i < 3; i++) {
    await admin.from("messages").insert({
      org_id: ORG_A, conversation_id: first.conversation_id, direction: "out", body: "earlier", author: "system",
      status: "simulated", to_e164: testPhone(50), kind: i ? "nudge" : "opening", sent_at: when.toISOString(),
    });
  }
  const { data: other } = await admin.from("campaigns").insert({ org_id: ORG_A, key: "cap-test", name: "cap", brand_name: "Acme Research", active: true }).select("id").single();
  const fourth = await queueOpening(50, other!.id);
  await runSendQueue({ limit: 50, now: new Date(when.getTime() + 1000) });
  const { data: m } = await admin.from("messages").select("status").eq("id", fourth.message_id).single();
  const { data: q } = await admin.from("send_queue").select("due_at, outcome").eq("message_id", fourth.message_id).single();
  expect(m?.status).toBe("queued");
  expect(q?.outcome).toBeNull();
  expect(Date.parse(q!.due_at)).toBeGreaterThan(when.getTime() + 12 * 3_600_000);
});

test("FR-L3: the 121st request in one minute from a key gets 429", async ({ request }) => {
  test.setTimeout(150_000);
  // Its own key, so using up this key's minute can't refuse the next tests' leads.
  const key = generateApiKey();
  const { data: row } = await admin.from("api_keys").insert({ org_id: ORG_A, name: "e2e rate-limit key", key_hash: await hashApiKey(key), key_prefix: displayPrefix(key) }).select("id").single();
  try {
  // Start on a fresh minute so earlier tests don't count.
  await new Promise((r) => setTimeout(r, 60_000 - (Date.now() % 60_000) + 500));
  const codes: number[] = [];
  for (let i = 0; i < 125; i += 10) {
    const batch = Array.from({ length: Math.min(10, 125 - i) }, () =>
      request.post("/api/public/leads", { headers: { "x-api-key": key }, data: {} }).then((r) => r.status()),
    );
    codes.push(...(await Promise.all(batch)));
  }
  const ok = codes.filter((c) => c === 400).length; // got past the limit (then refused: empty body)
  const limited = codes.filter((c) => c === 429).length;
  const network = codes.filter((c) => c === 500).length; // the database could not be reached at all
  console.log(`rate limit: ${ok} let through, ${limited} limited, ${network} lost to the network`);
  // Never more than 120 through, and every other request limited or lost.
  expect(ok).toBe(120);
  expect(limited + network).toBe(5);
  expect(limited).toBeGreaterThanOrEqual(1);
  expect(codes.every((c) => c === 400 || c === 429 || c === 500)).toBe(true);
  } finally {
    await admin.from("api_keys").delete().eq("id", row!.id);
  }
});

test("Telnyx receipts: signed delivery reports update the text, stored once (FR-M5, FR-M6)", async ({ request }) => {
  test.skip(!process.env.E2E_TELNYX_TEST_KEY, "a real TELNYX_PUBLIC_KEY is set; fake receipts can't be signed");
  const delivered = await queueOpening(70);
  const failed = await queueOpening(71);
  await runSendQueue({ limit: 50, now: chicagoOpen() });
  const { data: msgs } = await admin.from("messages").select("id, telnyx_message_id").in("id", [delivered.message_id, failed.message_id]);
  const tid = (id: string) => msgs!.find((m) => m.id === id)!.telnyx_message_id!;
  expect(tid(delivered.message_id)).toMatch(/^sim_/);

  const receipt = (eventId: string, messageId: string, status: string) =>
    JSON.stringify({ data: { id: eventId, event_type: "message.finalized", occurred_at: new Date().toISOString(), payload: { id: messageId, to: [{ status }] } } });
  const send = (body: string, headers = signTelnyx(body)) => request.post("/api/public/webhooks/telnyx", { headers, data: body });

  // A forged signature is refused.
  const forged = receipt(`ev-forged-${Date.now()}`, tid(delivered.message_id), "delivered");
  expect((await send(forged, { ...signTelnyx("something else"), "content-type": "application/json" })).status()).toBe(401);

  const ev = `ev-ok-${Date.now()}`;
  const ok = receipt(ev, tid(delivered.message_id), "delivered");
  expect((await send(ok)).status()).toBe(200);
  expect((await send(ok)).status()).toBe(200); // Telnyx repeats itself sometimes
  const { data: m1 } = await admin.from("messages").select("status").eq("id", delivered.message_id).single();
  expect(m1?.status).toBe("delivered");
  const { count } = await admin.from("delivery_events").select("id", { count: "exact", head: true }).eq("telnyx_event_id", ev);
  expect(count).toBe(1);

  expect((await send(receipt(`ev-fail-${Date.now()}`, tid(failed.message_id), "delivery_failed"))).status()).toBe(200);
  const { data: m2 } = await admin.from("messages").select("status").eq("id", failed.message_id).single();
  const { data: c2 } = await admin.from("conversations").select("status").eq("id", failed.conversation_id).single();
  expect(m2?.status).toBe("failed");
  expect(c2?.status).toBe("needs_human");

  await admin.from("delivery_events").delete().like("telnyx_event_id", "ev-%");
});
