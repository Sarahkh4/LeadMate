/**
 * Makes test logins and two test orgs in your Supabase project, so M1 can be
 * tried by hand and by `bun run check:rls-live`. Safe to run again.
 *
 *   Test Org A: owner-a@example.com (owner), viewer-a@example.com (viewer),
 *               manager-a@example.com (manager), agent-a@example.com (agent)
 *   Test Org B: owner-b@example.com (owner)
 *
 * Each org gets one sample campaign. Test Org A also gets an active campaign
 * "knee" with a made-up sending number (555-01xx numbers are reserved for
 * fiction) and an API key, for the lead webhook. Passwords and the key are
 * random and written to
 * .test-users.json (never committed) and printed below.
 */
import { createClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";
import { displayPrefix, generateApiKey, hashApiKey } from "../src/lib/api-keys";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be in .env.");
  process.exit(1);
}
const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

const PEOPLE = [
  { key: "ownerA", email: "owner-a@example.com", org: "Test Org A", role: "owner" },
  { key: "viewerA", email: "viewer-a@example.com", org: "Test Org A", role: "viewer" },
  { key: "managerA", email: "manager-a@example.com", org: "Test Org A", role: "manager" },
  { key: "agentA", email: "agent-a@example.com", org: "Test Org A", role: "agent" },
  { key: "ownerB", email: "owner-b@example.com", org: "Test Org B", role: "owner" },
] as const;

async function userIdFor(email: string, password: string): Promise<string> {
  const { data: list, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) throw error;
  const found = list.users.find((u) => u.email === email);
  if (found) {
    const { error: e } = await admin.auth.admin.updateUserById(found.id, { password });
    if (e) throw e;
    return found.id;
  }
  const { data, error: e } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (e || !data.user) throw e ?? new Error("createUser returned no user");
  return data.user.id;
}

async function orgIdFor(name: string): Promise<string> {
  const { data: found } = await admin.from("orgs").select("id").eq("name", name).maybeSingle();
  if (found) return found.id;
  const { data, error } = await admin.from("orgs").insert({ name }).select("id").single();
  if (error) throw error;
  return data.id;
}

const creds: Record<string, { email: string; password: string; org: string; role: string }> = {};
const orgIds: Record<string, string> = {};
for (const p of PEOPLE) {
  const password = randomBytes(12).toString("base64url");
  const userId = await userIdFor(p.email, password);
  const orgId = (orgIds[p.org] ??= await orgIdFor(p.org));
  const { error } = await admin
    .from("members")
    .upsert({ org_id: orgId, user_id: userId, role: p.role, email: p.email }, { onConflict: "org_id,user_id" });
  if (error) throw error;
  creds[p.key] = { email: p.email, password, org: p.org, role: p.role };
}

for (const [org, id] of Object.entries(orgIds)) {
  const { error } = await admin.from("campaigns").upsert(
    { org_id: id, key: "sample", name: `${org} sample campaign`, brand_name: org },
    { onConflict: "org_id,key" },
  );
  if (error) throw error;
}

// M3: an active campaign with an opening text, a (fictional) number, and an API key.
const orgA = orgIds["Test Org A"];
const { data: pn, error: pnErr } = await admin
  .from("phone_numbers")
  .upsert({ org_id: orgA, e164: "+15125550100", active: true }, { onConflict: "org_id,e164" })
  .select("id")
  .single();
if (pnErr) throw pnErr;
{
  const { error } = await admin.from("campaigns").upsert(
    {
      org_id: orgA,
      key: "knee",
      name: "Knee pain study (test)",
      brand_name: "Acme Research",
      phone_number_id: pn.id,
      opening_text: "Hi {first_name}, thanks for asking about the knee pain study. Can I ask you 3 quick questions to see if it is a fit?",
      timezone_default: "America/Chicago",
      active: true,
      form_enabled: true, // M7: its public form page, /f/knee
      tone: "friendly",
      booking_url: "https://example.com/book/knee-study",
      pass_text: "Great news, you may be a fit for the knee pain study! Pick a time for a quick call here: {booking_url}",
      fail_text: "Thanks so much for your answers. This study isn't a fit right now, but we appreciate your time.",
    },
    { onConflict: "org_id,key" },
  );
  if (error) throw error;
}
// M4: the script (FRD 4): 3 questions in Risen's screener model, and a FAQ that
// deliberately has NO pay information (FRD 14 test 9).
{
  const { data: knee } = await admin.from("campaigns").select("id").eq("org_id", orgA).eq("key", "knee").single();
  const base = { section: "medical", required: true, weight: 100, severity: "fatal" };
  const questions = [
    { ...base, id: "knee_pain", type: "boolean", prompt: "Do you have knee pain on most days?", disqualifyOn: "no" },
    { ...base, id: "age_years", type: "number", prompt: "How old are you?", min: 18, max: 75, unit: "years" },
    {
      ...base, id: "recent_surgery", type: "single", prompt: "Have you had knee surgery in the last 6 months?",
      options: [{ value: "yes", label: "Yes", disqualifies: true }, { value: "no", label: "No" }],
    },
  ];
  const faq = [
    { q: "Where is the study?", a: "The study clinic is in Austin, Texas." },
    { q: "How long does the study last?", a: "About 12 weeks, with 4 visits to the clinic." },
    { q: "Who runs the study?", a: "Acme Research runs it with a licensed medical team." },
  ];
  const { error } = await admin
    .from("campaign_versions")
    .upsert({ org_id: orgA, campaign_id: knee!.id, version: 1, questions, faq, rules: { reviewAt: 5, failAt: 25 } }, { onConflict: "campaign_id,version" });
  if (error) throw error;
  await admin.from("orgs").update({ help_message: "Acme Research: for help call our team on weekdays 9-5 or email help@example.com. Reply STOP to opt out." }).eq("id", orgA);
}
await admin.from("api_keys").update({ revoked_at: new Date().toISOString() }).eq("org_id", orgA).eq("name", "seed:test").is("revoked_at", null);
const apiKey = generateApiKey();
{
  const { error } = await admin.from("api_keys").insert({ org_id: orgA, name: "seed:test", key_hash: await hashApiKey(apiKey), key_prefix: displayPrefix(apiKey) });
  if (error) throw error;
}

writeFileSync(join(import.meta.dirname, "..", ".test-users.json"), JSON.stringify({ orgIds, users: creds, apiKeyOrgA: apiKey }, null, 2));
console.log("Test logins and an Org A API key (saved in .test-users.json):\n");
for (const c of Object.values(creds)) console.log(`  ${c.org.padEnd(11)} ${c.role.padEnd(7)} ${c.email.padEnd(22)} ${c.password}`);
