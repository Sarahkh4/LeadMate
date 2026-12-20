/**
 * seed:demo — a ready-made demo clinic to show LeadMate with.
 *
 *   bun run seed:demo                     (creates a demo login for it)
 *   bun run seed:demo you@yourmail.com    (also adds YOUR existing login as owner)
 *
 * Creates, in your Supabase project:
 *   - the org "Bright Smile Dental (demo)" and a demo owner login
 *   - a made-up sending number (555-01xx numbers are reserved for fiction)
 *   - one active campaign, "New patient enquiries – website form", with 5
 *     dental questions and a short FAQ
 *   - an API key named "Demo website form", and the public form page
 *     /f/new-patient-enquiries
 *   - 3 sample leads: one waiting to be texted, one mid-conversation, and one
 *     handed to staff
 *
 * Safe to run twice: it only adds what is missing and never deletes anything.
 * The one thing it changes on a re-run is the demo login's password (printed
 * below). The login and API key are saved in .demo.json (never committed).
 * All texts are made up and nothing is sent: the sample messages are stored
 * as already "simulated".
 */
import { createClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { displayPrefix, generateApiKey, hashApiKey } from "../src/lib/api-keys";
import { toScreenerQuestion, type EditorQuestion } from "../src/lib/campaigns/question-editor";
import { nextDayWindowOpen, renderOpening } from "../src/lib/leads/intake";
import { finalizeSmsBody, smsSegments } from "../src/lib/sms/rules";

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be in .env.");
  process.exit(1);
}
const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

const ORG_NAME = "Bright Smile Dental (demo)";
const BRAND = "Bright Smile Dental";
const ZONE = "America/Chicago";
const OUR_NUMBER = "+12145550150";
const CAMPAIGN_KEY = "new-patient-enquiries";
const KEY_NAME = "Demo website form";
const DEMO_EMAIL = "demo-owner@example.com";
const SAVED = join(import.meta.dirname, "..", ".demo.json");
const extraOwner = process.argv[2]?.trim().toLowerCase() || null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a seed script; rows are read right where they are made
function must(r: { data: unknown; error: { message: string } | null }, what: string): any {
  if (r.error) throw new Error(`${what}: ${r.error.message}`);
  return r.data;
}

// ── The org and who can open it ─────────────────────────────────────────────
async function findUser(email: string) {
  const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) throw error;
  return data.users.find((u) => u.email?.toLowerCase() === email) ?? null;
}

const orgId: string =
  (await admin.from("orgs").select("id").eq("name", ORG_NAME).maybeSingle()).data?.id ??
  must(await admin.from("orgs").insert({ name: ORG_NAME, help_message: `${BRAND}: for help call us on (214) 555-0150, Mon-Fri 8-6. Reply STOP to opt out.` }).select("id").single(), "create org").id;

const password = randomBytes(12).toString("base64url");
let demoUser = await findUser(DEMO_EMAIL);
if (demoUser) {
  const { error } = await admin.auth.admin.updateUserById(demoUser.id, { password });
  if (error) throw error;
} else {
  const { data, error } = await admin.auth.admin.createUser({ email: DEMO_EMAIL, password, email_confirm: true });
  if (error || !data.user) throw error ?? new Error("createUser returned no user");
  demoUser = data.user;
}
const owners = [{ id: demoUser.id, email: DEMO_EMAIL }];
if (extraOwner) {
  const you = await findUser(extraOwner);
  if (you) owners.push({ id: you.id, email: extraOwner });
  else console.warn(`No login with the email ${extraOwner} yet: sign up in the app first, then run this again.`);
}
for (const o of owners) {
  // ignoreDuplicates: an existing member keeps whatever role they have now.
  must(await admin.from("members").upsert({ org_id: orgId, user_id: o.id, role: "owner", email: o.email }, { onConflict: "org_id,user_id", ignoreDuplicates: true }), "add owner");
}

// ── Sending number and campaign ─────────────────────────────────────────────
const phoneId: string = must(
  await admin.from("phone_numbers").upsert({ org_id: orgId, e164: OUR_NUMBER, active: true }, { onConflict: "org_id,e164", ignoreDuplicates: false }).select("id").single(),
  "sending number",
).id;

const q = (x: Partial<EditorQuestion> & Pick<EditorQuestion, "id" | "type" | "prompt">): EditorQuestion =>
  ({ disqualifyOn: null, options: [], min: null, max: null, unit: null, ...x });
const opt = (value: string, label: string) => ({ value, label, disqualifies: false });
const QUESTIONS: EditorQuestion[] = [
  q({ id: "service", type: "choice", prompt: "What can we help you with?", options: [
    opt("checkup", "Check-up and cleaning"), opt("whitening", "Whitening"), opt("aligners", "Braces or clear aligners"),
    opt("implants", "Implants or dentures"), opt("emergency", "Toothache or emergency"), opt("other", "Something else"),
  ] }),
  q({ id: "patient_type", type: "choice", prompt: "Are you a new or an existing patient with us?", options: [opt("new", "New patient"), opt("existing", "Existing patient")] }),
  q({ id: "has_insurance", type: "yes_no", prompt: "Do you have dental insurance?" }),
  q({ id: "best_time", type: "choice", prompt: "When is the best time for you to visit?", options: [
    opt("morning", "Weekday morning"), opt("afternoon", "Weekday afternoon"), opt("evening", "Weekday evening"), opt("saturday", "Saturday"),
  ] }),
  q({ id: "pain_now", type: "choice", prompt: "Are you in any pain right now?", options: [
    opt("none", "No pain"), opt("mild", "A little"), opt("severe", "Yes, a lot"),
  ] }),
];
const FAQ = [
  { q: "Where are you?", a: "Bright Smile Dental is at 120 Main Street, Dallas, with free parking behind the building." },
  { q: "What are your hours?", a: "Monday to Friday 8am to 6pm, and Saturday 9am to 1pm." },
  { q: "Which insurance do you take?", a: "We accept most PPO dental plans. The team can check your plan before your visit." },
  { q: "Do you see emergencies?", a: "Yes, we keep same-day slots for toothaches and broken teeth on weekdays." },
];

let campaign = (await admin.from("campaigns").select("id, current_version").eq("org_id", orgId).eq("key", CAMPAIGN_KEY).maybeSingle()).data;
if (!campaign) {
  campaign = must(await admin.from("campaigns").insert({
    org_id: orgId,
    key: CAMPAIGN_KEY,
    name: "New patient enquiries – website form",
    brand_name: BRAND,
    phone_number_id: phoneId,
    tone: "friendly",
    timezone_default: ZONE,
    active: true,
    form_enabled: true, // its public form page: /f/new-patient-enquiries
    booking_url: "https://example.com/bright-smile/book",
    opening_text: "Hi {first_name}, thanks for contacting Bright Smile Dental! Can I ask a few quick questions so we can find you the right appointment?",
    pass_text: "Thanks {first_name}, that's everything we need! Pick a time that suits you here: {booking_url}",
    fail_text: "Thanks for your answers. A member of our team will be in touch to help with your request.",
    nudge_1_text: "Hi {first_name}, just checking in. Do you still have a minute for a couple of quick questions?",
    nudge_2_text: "Hi {first_name}, one last check-in from Bright Smile Dental. Reply any time if you'd still like to book.",
  }).select("id, current_version").single(), "create campaign");
}
const campaignId = campaign!.id as string;
const version = campaign!.current_version as number;
const hasVersion = (await admin.from("campaign_versions").select("id").eq("campaign_id", campaignId).eq("version", version).maybeSingle()).data;
if (!hasVersion) {
  must(await admin.from("campaign_versions").insert({
    org_id: orgId, campaign_id: campaignId, version, questions: QUESTIONS.map(toScreenerQuestion), faq: FAQ, rules: { reviewAt: 5, failAt: 25 },
  }), "campaign questions");
}

// ── API key ─────────────────────────────────────────────────────────────────
const saved = existsSync(SAVED) ? (JSON.parse(readFileSync(SAVED, "utf8")) as { apiKey?: string }) : {};
const activeKey = (await admin.from("api_keys").select("id, key_prefix").eq("org_id", orgId).eq("name", KEY_NAME).is("revoked_at", null).maybeSingle()).data;
let apiKey: string;
if (activeKey && saved.apiKey && displayPrefix(saved.apiKey) === activeKey.key_prefix) {
  apiKey = saved.apiKey; // keep the key that is already in use
} else {
  // The full key is only shown once; if it was lost, replace it.
  if (activeKey) must(await admin.from("api_keys").update({ revoked_at: new Date().toISOString() }).eq("id", activeKey.id), "retire lost key");
  apiKey = generateApiKey();
  must(await admin.from("api_keys").insert({ org_id: orgId, name: KEY_NAME, key_hash: await hashApiKey(apiKey), key_prefix: displayPrefix(apiKey) }), "create API key");
}

// ── Sample leads ────────────────────────────────────────────────────────────
type Line = { from: "lead" | "ai"; text: string };
type Sample = {
  first: string; last: string; phone: string; email: string; minutesAgo: number;
  state: "queued" | "conversation" | "handed";
  lines?: Line[]; answers?: Record<string, string | boolean>; reason?: string;
};
const CONSENT = "I agree to receive text messages from Bright Smile Dental about my enquiry. Msg & data rates may apply. Reply STOP to opt out.";
const SAMPLES: Sample[] = [
  { first: "Maria", last: "Lopez", phone: "+12145550161", email: "maria.lopez@example.com", minutesAgo: 5, state: "queued" },
  {
    first: "James", last: "Carter", phone: "+12145550162", email: "james.carter@example.com", minutesAgo: 45, state: "conversation",
    lines: [
      { from: "lead", text: "Hi, sure" },
      { from: "ai", text: "Great! What can we help you with: a check-up and cleaning, whitening, braces or aligners, implants, a toothache, or something else?" },
      { from: "lead", text: "Just a cleaning, it's been a while" },
      { from: "ai", text: "No problem at all. Are you a new or an existing patient with us?" },
      { from: "lead", text: "I came once about 3 years ago" },
      { from: "ai", text: "Thanks James, welcome back! Do you have dental insurance?" },
    ],
    answers: { service: "checkup", patient_type: "existing" },
  },
  {
    first: "Aisha", last: "Khan", phone: "+12145550163", email: "aisha.khan@example.com", minutesAgo: 120, state: "handed",
    lines: [
      { from: "lead", text: "Yes please. I cracked a tooth last night" },
      { from: "ai", text: "I'm sorry to hear that. Are you a new or an existing patient with us?" },
      { from: "lead", text: "New. I have a PPO plan through work" },
      { from: "ai", text: "Thanks Aisha. Are you in any pain right now?" },
      { from: "lead", text: "Yes it really hurts, can someone see me today??" },
      { from: "ai", text: "I'm so sorry you're in pain. I've asked our front desk to call you right away about a same-day appointment." },
    ],
    answers: { service: "emergency", patient_type: "new", has_insurance: true, pain_now: "severe" },
    reason: "In a lot of pain and asking to be seen today",
  },
];

const now = Date.now();
const at = (minutesAgo: number, plusSeconds = 0) => new Date(now - minutesAgo * 60_000 + plusSeconds * 1000).toISOString();
const created: string[] = [];

for (const s of SAMPLES) {
  const exists = (await admin.from("leads").select("id").eq("campaign_id", campaignId).eq("phone_e164", s.phone).limit(1)).data;
  if (exists?.length) continue; // already there: leave it (and anything staff did with it) alone

  const dueAt = s.state === "queued" ? nextDayWindowOpen(new Date(now), ZONE) : new Date(now);
  const r = must(await admin.rpc("intake_lead", {
    p_org: orgId,
    p_campaign: campaignId,
    p_lead: {
      first_name: s.first, last_name: s.last, phone_e164: s.phone, email: s.email, state: "TX", tz: ZONE,
      consent_text: CONSENT, consent_at: at(s.minutesAgo), consent_url: "https://example.com/bright-smile/contact", source: "Website contact form",
    },
    p_opening: renderOpening("Hi {first_name}, thanks for contacting Bright Smile Dental! Can I ask a few quick questions so we can find you the right appointment?", s.first, BRAND),
    p_due_at: dueAt.toISOString(),
  }), `lead ${s.first}`) as { status: string; lead_id: string; conversation_id: string; message_id: string };
  if (r.status !== "queued") throw new Error(`lead ${s.first} was not accepted (${r.status})`);

  must(await admin.from("leads").update({ created_at: at(s.minutesAgo) }).eq("id", r.lead_id), "date lead");
  must(await admin.from("conversations").update({ created_at: at(s.minutesAgo) }).eq("id", r.conversation_id), "date conversation");
  must(await admin.from("messages").update({ created_at: at(s.minutesAgo, 1) }).eq("id", r.message_id), "date opening");
  created.push(`${s.first} ${s.last} (${s.state === "queued" ? "waiting to be texted" : s.state === "handed" ? "handed to staff" : "in conversation"})`);
  if (s.state === "queued") continue; // the opening text waits in the queue for tomorrow 9am

  // Mark the opening as already sent (simulated: no real text) and close its queue row.
  must(await admin.from("messages").update({ status: "simulated", sent_at: at(s.minutesAgo, 20), segments: 1 }).eq("id", r.message_id), "opening sent");
  must(await admin.from("send_queue").update({ outcome: "simulated", attempts: 1, finished_at: at(s.minutesAgo, 20) }).eq("message_id", r.message_id), "close queue row");

  const lines = s.lines ?? [];
  const rows = lines.map((l, i) => {
    const when = at(s.minutesAgo, 60 + i * 90);
    const body = l.from === "ai" ? finalizeSmsBody(l.text, BRAND, { stopLine: false }) : l.text;
    return l.from === "lead"
      ? { org_id: orgId, conversation_id: r.conversation_id, direction: "in", body, author: "lead", status: "received", created_at: when }
      : { org_id: orgId, conversation_id: r.conversation_id, direction: "out", body, author: "ai", status: "simulated", kind: "reply", to_e164: s.phone, sent_at: when, segments: smsSegments(body).segments, created_at: when };
  });
  must(await admin.from("messages").insert(rows), "sample messages");

  const lastIn = [...rows].reverse().find((m) => m.direction === "in")?.created_at ?? null;
  const lastOut = [...rows].reverse().find((m) => m.direction === "out")?.created_at ?? at(s.minutesAgo, 20);
  const handed = s.state === "handed";
  must(await admin.from("conversations").update({
    status: handed ? "needs_human" : "active",
    answers: s.answers ?? {},
    needs_human_reason: s.reason ?? null,
    handed_off_at: handed ? lastOut : null,
    last_inbound_at: lastIn,
    last_outbound_at: lastOut,
    turn_version: lines.length,
  }).eq("id", r.conversation_id), "conversation state");
  if (handed) {
    must(await admin.from("notifications").insert({ org_id: orgId, user_id: null, conversation_id: r.conversation_id, kind: "needs_human", body: `${s.first} needs a person: ${s.reason}` }), "alert");
  }
}

writeFileSync(SAVED, JSON.stringify({ org: ORG_NAME, login: { email: DEMO_EMAIL, password }, apiKey, campaignKey: CAMPAIGN_KEY }, null, 2));
console.log(`\n${ORG_NAME} is ready (saved in .demo.json).\n`);
console.log(`  Demo login:   ${DEMO_EMAIL}   password: ${password}`);
if (owners.length > 1) console.log(`  Also owner:   ${owners[1].email} (your own login)`);
console.log(`  Campaign key: ${CAMPAIGN_KEY}   form page: /f/${CAMPAIGN_KEY}`);
console.log(`  API key:      ${apiKey}`);
console.log(created.length ? `  New sample leads: ${created.join(", ")}` : "  Sample leads were already there; nothing added.");
