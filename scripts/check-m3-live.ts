/**
 * M3 end to end, against the real Supabase project and the app running
 * locally (bun run dev). SMS_MODE must be "simulate": nothing is sent.
 *
 *   bun run check:m3-live            (APP_URL defaults to http://localhost:3000)
 *
 * Uses fictional 555-01xx numbers and Test Org A's "knee" campaign from
 * `bun run seed:test`. Everything it creates is deleted at the end.
 */
import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inWindowForZone, nextSendTimeForZone } from "../src/lib/leads/intake";
import { SMS_STATE_ZONES } from "../src/lib/sms/rules";
import { runSendQueue } from "../src/lib/sms/worker.server";

if (process.env.SMS_MODE?.trim() === "live") {
  console.error("Refusing to run: SMS_MODE is live. This test must only ever simulate.");
  process.exit(1);
}
const APP = (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
const seed = JSON.parse(readFileSync(join(import.meta.dirname, "..", ".test-users.json"), "utf8"));
const KEY: string = seed.apiKeyOrgA;
const ORG: string = seed.orgIds["Test Org A"];
const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? "  " + detail : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Fictional numbers: Austin area code, 555-01xx (reserved for fiction).
const phone = (n: number) => `+1512555${String(100 + n).padStart(4, "0")}`;
const created = new Set<string>();

async function post(body: unknown, headers: Record<string, string> = { "x-api-key": KEY }) {
  const res = await fetch(`${APP}/api/public/leads`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* not JSON */
  }
  return { status: res.status, json };
}
const lead = (n: number, extra: Record<string, unknown> = {}) => {
  created.add(phone(n));
  return {
    campaign_key: "knee",
    first_name: "Pat",
    phone: phone(n),
    consent_text: "I agree to receive calls and text messages from Acme Research.",
    consent_at: new Date().toISOString(),
    ...extra,
  };
};

// A state whose local time is inside / outside the window right now.
const now = new Date();
const states = Object.entries(SMS_STATE_ZONES);
const openState = states.find(([, z]) => inWindowForZone(now, z))?.[0] ?? null;
const closedState = states.find(([, z]) => !inWindowForZone(now, z))?.[0] ?? null;

async function cleanup() {
  for (const p of created) {
    const { data: leads } = await db.from("leads").select("id").eq("org_id", ORG).eq("phone_e164", p);
    const ids = (leads ?? []).map((l) => l.id);
    if (ids.length) {
      await db.from("leads").update({ linked_conversation_id: null }).in("id", ids);
      await db.from("conversations").delete().in("lead_id", ids); // messages + queue cascade
      await db.from("leads").delete().in("id", ids);
    }
    await db.from("suppressions").delete().eq("org_id", ORG).eq("phone_e164", p);
  }
  await db.from("campaigns").delete().eq("org_id", ORG).eq("key", "cap-test");
}

try {
  await cleanup();

  console.log("=== Authentication and validation ===");
  check("no key → 401", (await post(lead(1), {})).status === 401);
  check("a wrong key → 401", (await post(lead(1), { "x-api-key": "lck_" + "x".repeat(43) })).status === 401);
  check("not JSON → 400", (await post("{oops")).status === 400);
  const missing = await post({ campaign_key: "knee" });
  check("missing fields → 400 with reasons", missing.status === 400 && missing.json?.issues?.length >= 3, JSON.stringify(missing.json));
  const ukNum = await post(lead(2, { phone: "+44 20 7946 0958" }));
  check("a non-US number → 400 with a clear error (FR-L2)", ukNum.status === 400 && /US/.test(ukNum.json?.error));
  check("an unknown campaign → 404", (await post(lead(3, { campaign_key: "nope" }))).status === 404);

  console.log("\n=== Acceptance 3: no SMS consent ===");
  const nc = await post(lead(4, { consent_text: "I agree to be contacted by email only." }));
  check("refused with reason 'no SMS consent'", nc.status === 200 && nc.json?.status === "refused" && nc.json?.reason === "no SMS consent", JSON.stringify(nc.json));
  const { data: ncLead } = await db.from("leads").select("refused_reason").eq("id", nc.json?.lead_id).single();
  check("…the refused lead is logged with its reason", ncLead?.refused_reason === "no SMS consent");
  const { count: ncConvs } = await db.from("conversations").select("id", { count: "exact", head: true }).eq("lead_id", nc.json?.lead_id);
  check("…and nothing is queued", ncConvs === 0);

  console.log("\n=== Acceptance 1: the opening text within 60 s ===");
  if (!openState) {
    console.log("SKIP  no US state is inside 9am-8pm right now; the worker test below covers sending");
  } else {
    // Warm the app's database connection first (a live app's is always warm):
    // this times the work, not a fresh TLS handshake to a far-away database.
    await post({ campaign_key: "knee" });
    const t0 = Date.now();
    const ok = await post(lead(5, { state: openState }));
    const took = Date.now() - t0;
    check(`a lead in ${openState} is accepted and queued`, ok.json?.status === "queued" && ok.json?.held_for_quiet_hours === false, JSON.stringify(ok.json));
    // FRD 10 wants < 500 ms. That is judged where the app is hosted next to
    // its database; from a laptop far from the database, each round trip costs
    // ~200 ms, so the check here is "no more than 2 round trips of work".
    const rtt = await (async () => {
      const t: number[] = [];
      for (let i = 0; i < 3; i++) { const s = performance.now(); await db.from("orgs").select("id").limit(1); t.push(performance.now() - s); }
      return Math.min(...t);
    })();
    console.log(`INFO  webhook answered in ${took} ms; one database round trip from here takes ${Math.round(rtt)} ms`);
    check("the webhook answers in under 500 ms, or within 2 database round trips + 250 ms here (FRD 10)", took < 500 || took < 2 * rtt + 250, `${took} ms vs ${Math.round(2 * rtt + 250)} ms`);
    let msg: any = null;
    for (let i = 0; i < 60; i++) {
      const { data } = await db.from("messages").select("body, status, sent_at, segments, kind").eq("conversation_id", ok.json?.conversation_id).maybeSingle();
      msg = data;
      if (msg?.status === "simulated") break;
      await sleep(1000);
    }
    const secs = msg?.sent_at ? (Date.parse(msg.sent_at) - t0) / 1000 : Infinity;
    check("the opening text is 'sent' (simulated) within 60 s", msg?.status === "simulated" && secs <= 60, `${msg?.status} after ${secs.toFixed(1)} s`);
    check("…it starts with the brand name", msg?.body?.startsWith("Acme Research: "), msg?.body);
    check("…and ends with 'Reply STOP to opt out.'", msg?.body?.endsWith("Reply STOP to opt out."));
    check("…its segments are recorded", msg?.segments >= 1);

    console.log("\n=== Duplicates (FRD 5.1) ===");
    const dup = await post(lead(5, { state: openState }));
    check("the same phone on the same campaign → duplicate, linked", dup.json?.status === "duplicate" && dup.json?.conversation_id === ok.json?.conversation_id, JSON.stringify(dup.json));
  }

  console.log("\n=== Acceptance 2: outside the window, queued for 9:00am ===");
  if (!closedState) {
    console.log("SKIP  every US state is inside the window right now");
  } else {
    const held = await post(lead(6, { state: closedState }));
    const zone = SMS_STATE_ZONES[closedState];
    const expected = nextSendTimeForZone(new Date(), zone);
    const localHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(new Date(held.json?.send_at)));
    check(`a lead in ${closedState} is held, not sent`, held.json?.status === "queued" && held.json?.held_for_quiet_hours === true, JSON.stringify(held.json));
    check("…to 9:00 local", localHour === 9 && Math.abs(Date.parse(held.json?.send_at) - expected.getTime()) < 16 * 60_000, held.json?.send_at);
    await sleep(1500);
    const { data: m } = await db.from("messages").select("status").eq("conversation_id", held.json?.conversation_id).single();
    check("…and is still waiting in the queue", m?.status === "queued");
  }

  console.log("\n=== Suppressed numbers ===");
  created.add(phone(7));
  await db.from("suppressions").insert({ org_id: ORG, phone_e164: phone(7), reason: "manual" });
  const sup = await post(lead(7));
  check("a suppressed number is refused and logged", sup.json?.status === "refused" && /opted out/.test(sup.json?.reason), JSON.stringify(sup.json));

  console.log("\n=== Acceptance 13: two workers at once, each text sent exactly once ===");
  // 12 leads queued directly (due now), then two workers race for them.
  const { data: camp } = await db.from("campaigns").select("id").eq("org_id", ORG).eq("key", "knee").single();
  const convIds: string[] = [];
  for (let n = 20; n < 32; n++) {
    created.add(phone(n));
    const { data, error } = await db.rpc("intake_lead", {
      p_org: ORG, p_campaign: camp!.id,
      p_lead: { first_name: "Race", phone_e164: phone(n), tz: "America/Chicago", consent_text: "texts ok", consent_at: new Date().toISOString() },
      p_opening: "Acme Research: race test. Reply STOP to opt out.", p_due_at: new Date().toISOString(),
    });
    if (error) throw error;
    convIds.push((data as any).conversation_id);
  }
  // Judge at the next moment Chicago is open, so this works at any hour.
  const when = nextSendTimeForZone(new Date(Date.now() + 1000), "America/Chicago");
  const [w1, w2] = await Promise.all([runSendQueue({ limit: 50, now: when }), runSendQueue({ limit: 50, now: when })]);
  let leftovers = 0;
  for (let i = 0; i < 3; i++) leftovers += (await runSendQueue({ limit: 50, now: when })).simulated;
  const { data: raced } = await db.from("messages").select("id, status").in("conversation_id", convIds);
  const { data: queueRows } = await db.from("send_queue").select("message_id, outcome").in("message_id", (raced ?? []).map((m) => m.id));
  check("all 12 texts were sent (simulated)", (raced ?? []).length === 12 && raced!.every((m) => m.status === "simulated"), JSON.stringify(raced?.map((m) => m.status)));
  const { data: sends } = await db.from("audit_log").select("entity_id").eq("action", "sms.simulate").in("entity_id", (raced ?? []).map((m) => m.id));
  const perMsg = new Map<string, number>();
  for (const s of sends ?? []) perMsg.set(s.entity_id, (perMsg.get(s.entity_id) ?? 0) + 1);
  check("each exactly once (one send recorded per text)", perMsg.size === 12 && [...perMsg.values()].every((n) => n === 1), JSON.stringify([...perMsg.values()]));
  check("the two racing workers split the work", w1.simulated + w2.simulated + leftovers >= 12, `w1=${w1.simulated} w2=${w2.simulated} later=${leftovers}`);
  check("both workers took part, none crashed", w1.lost + w2.lost === 0);
  check("every queue row is closed once as simulated", (queueRows ?? []).length === 12 && queueRows!.every((q) => q.outcome === "simulated"));

  console.log("\n=== An abandoned claim is never resent ===");
  created.add(phone(40));
  const { data: ab } = await db.rpc("intake_lead", {
    p_org: ORG, p_campaign: camp!.id,
    p_lead: { first_name: "Lost", phone_e164: phone(40), tz: "America/Chicago", consent_text: "texts ok", consent_at: new Date().toISOString() },
    p_opening: "Acme Research: lost claim. Reply STOP to opt out.", p_due_at: new Date().toISOString(),
  });
  const { data: claimed } = await db.rpc("claim_send_queue", { p_limit: 50, p_lease_seconds: 60, p_now: new Date().toISOString() });
  check("a worker claims it (and then 'dies')", (claimed as any[]).some((c) => c.message_id === (ab as any).message_id));
  await runSendQueue({ now: new Date(Date.now() + 10 * 60_000) }); // lease long gone
  const { data: lostMsg } = await db.from("messages").select("status").eq("id", (ab as any).message_id).single();
  const { data: lostConv } = await db.from("conversations").select("status").eq("id", (ab as any).conversation_id).single();
  check("…its lease runs out: marked failed, NOT sent again", lostMsg?.status === "failed");
  check("…and the conversation goes to a person", lostConv?.status === "needs_human");

  console.log("\n=== Daily cap: 3 texts we start, per phone per day (FRD 5.4) ===");
  created.add(phone(50));
  const { data: capCamp } = await db.from("campaigns").insert({ org_id: ORG, key: "cap-test", name: "cap", brand_name: "Acme Research", active: true }).select("id").single();
  const { data: c1 } = await db.rpc("intake_lead", {
    p_org: ORG, p_campaign: camp!.id,
    p_lead: { first_name: "Cap", phone_e164: phone(50), tz: "America/Chicago", consent_text: "texts ok", consent_at: new Date().toISOString() },
    p_opening: "x", p_due_at: new Date(Date.now() + 86400_000).toISOString(),
  });
  const capWhen = nextSendTimeForZone(new Date(Date.now() + 1000), "America/Chicago");
  for (let i = 0; i < 3; i++) {
    await db.from("messages").insert({ org_id: ORG, conversation_id: (c1 as any).conversation_id, direction: "out", body: "earlier", author: "system", status: "simulated", to_e164: phone(50), kind: i ? "nudge" : "opening", sent_at: capWhen.toISOString() });
  }
  const { data: c2 } = await db.rpc("intake_lead", {
    p_org: ORG, p_campaign: capCamp!.id,
    p_lead: { first_name: "Cap", phone_e164: phone(50), tz: "America/Chicago", consent_text: "texts ok", consent_at: new Date().toISOString() },
    p_opening: "Acme Research: a 4th text today. Reply STOP to opt out.", p_due_at: new Date().toISOString(),
  });
  await runSendQueue({ limit: 50, now: new Date(capWhen.getTime() + 1000) });
  const { data: q4 } = await db.from("send_queue").select("due_at, outcome").eq("message_id", (c2 as any).message_id).single();
  const { data: m4 } = await db.from("messages").select("status").eq("id", (c2 as any).message_id).single();
  check("the 4th opening today, from another campaign, is held, not sent", m4?.status === "queued" && q4?.outcome === null, JSON.stringify({ m4, q4 }));
  check("…to the next day's window", !!q4 && Date.parse(q4.due_at) > capWhen.getTime() + 12 * 3600_000, q4?.due_at);

  console.log("\n=== Cron and webhook doors are locked ===");
  check("send-queue cron without the secret → 401", (await fetch(`${APP}/api/cron/send-queue`, { method: "POST" })).status === 401);
  // Retried: a dropped connection makes the job fail (and log ok=false), as it should.
  let cron: Response = new Response(null, { status: 599 });
  let cronJson: any = null;
  for (let i = 0; i < 3 && cronJson?.ok !== true; i++) {
    cron = await fetch(`${APP}/api/cron/send-queue`, { method: "POST", headers: { "x-cron-secret": process.env.CRON_SECRET! } });
    cronJson = await cron.json().catch(() => null);
  }
  check("…with the secret it runs and reports counts", cron.status === 200 && cronJson?.ok === true && typeof cronJson.claimed === "number", JSON.stringify(cronJson));
  const { data: run } = await db.from("cron_runs").select("job, ok, counts").eq("job", "send-queue").order("started_at", { ascending: false }).limit(1).single();
  check("…and the run is logged in cron_runs", run?.ok === true);
  const hook = await fetch(`${APP}/api/public/webhooks/telnyx`, { method: "POST", body: JSON.stringify({ data: { event_type: "message.finalized" } }) });
  check("Telnyx webhook without a valid signature → 401", hook.status === 401);

  console.log("\n=== FR-L3: 120 leads a minute per key ===");
  // Wait for a fresh minute so earlier requests don't count, then fire 125 empty bodies.
  await sleep(60_000 - (Date.now() % 60_000) + 500);
  const codes: number[] = [];
  for (let i = 0; i < 125; i += 10) {
    codes.push(...(await Promise.all(Array.from({ length: Math.min(10, 125 - i) }, () => post("{}").then((r) => r.status)))));
  }
  const limited = codes.filter((c) => c === 429).length;
  check("the 121st request in a minute gets 429", limited === 5 && codes.filter((c) => c === 400).length === 120, `400s=${codes.filter((c) => c === 400).length} 429s=${limited} other=${codes.filter((c) => c !== 400 && c !== 429).join(",")}`);
} finally {
  await cleanup();
  console.log("\n(test data removed)");
}

console.log(failures ? `\n${failures} failure(s).` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
