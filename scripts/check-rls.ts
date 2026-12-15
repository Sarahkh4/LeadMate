/**
 * Proves the schema's row-level security (M1: "another org's rows are invisible").
 *
 * Runs every migration in an in-memory Postgres (PGlite), after a small shim
 * that recreates the bits of Supabase the schema leans on: the anon /
 * authenticated / service_role roles, auth.users and auth.uid(). Then it acts
 * as different users and checks what each can see and change.
 *
 * No network, no Supabase project, nothing to clean up.
 */
import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SHIM = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant usage on schema public to anon;
-- Like a new Supabase project: NO automatic table grants to the API roles.
-- The migrations must grant access themselves (0002_api_grants.sql).
`;

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  (${detail})` : ""}`);
}

const db = new PGlite();
await db.exec(SHIM);
const dir = join(import.meta.dirname, "..", "supabase", "migrations");
for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) {
  await db.exec(readFileSync(join(dir, f), "utf8"));
}

const U = {
  alice: "00000000-0000-0000-0000-00000000000a", // owner, Org A
  bob: "00000000-0000-0000-0000-00000000000b", // owner, Org B
  vera: "00000000-0000-0000-0000-00000000000c", // viewer, Org A
  owen: "00000000-0000-0000-0000-00000000000d", // signed in, no org
  adam: "00000000-0000-0000-0000-00000000000e", // agent, Org A
};
for (const [name, id] of Object.entries(U)) {
  await db.query("insert into auth.users (id, email) values ($1, $2)", [id, `${name}@example.test`]);
}

/** Run fn as a signed-in user (or anon when userId is null), then go back to superuser. */
async function as<T>(userId: string | null, fn: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${userId ? "authenticated" : "anon"}`);
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId ?? ""]);
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
  }
}
async function fails(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}
const count = async (table: string) =>
  Number((await db.query<{ n: number }>(`select count(*)::int as n from public.${table}`)).rows[0].n);

// --- Each owner makes an org through the real RPC ------------------------
const orgA = await as(U.alice, async () => (await db.query<{ id: string }>("select public.create_org('Org A') as id")).rows[0].id);
const orgB = await as(U.bob, async () => (await db.query<{ id: string }>("select public.create_org('Org B') as id")).rows[0].id);
check("create_org makes the caller the owner", (await db.query("select 1 from members where org_id=$1 and user_id=$2 and role='owner'", [orgA, U.alice])).rows.length === 1);
check("anon cannot call create_org", await fails(() => as(null, () => db.query("select public.create_org('Sneaky')"))));

// --- Seed one of everything in both orgs (as superuser, like the server) ---
await db.query("insert into members (org_id, user_id, role, email) values ($1, $2, 'viewer', 'vera@example.test')", [orgA, U.vera]);
async function seed(org: string, tag: string) {
  const pn = (await db.query<{ id: string }>("insert into phone_numbers (org_id, e164) values ($1, $2) returning id", [org, tag === "A" ? "+15125550100" : "+15125550200"])).rows[0].id;
  const c = (await db.query<{ id: string }>("insert into campaigns (org_id, key, name, brand_name, phone_number_id) values ($1, 'knee', 'Knee study', 'Brand ' || $2, $3) returning id", [org, tag, pn])).rows[0].id;
  await db.query("insert into campaign_versions (org_id, campaign_id, version) values ($1, $2, 1)", [org, c]);
  const l = (await db.query<{ id: string }>("insert into leads (org_id, campaign_id, first_name, phone_e164, consent_text, consent_at) values ($1, $2, 'Pat', '+15125551234', 'I agree to texts', now()) returning id", [org, c])).rows[0].id;
  const cv = (await db.query<{ id: string }>("insert into conversations (org_id, lead_id, campaign_id, campaign_version) values ($1, $2, $3, 1) returning id", [org, l, c])).rows[0].id;
  const m = (await db.query<{ id: string }>("insert into messages (org_id, conversation_id, direction, body, author) values ($1, $2, 'out', 'Hi', 'ai') returning id", [org, cv])).rows[0].id;
  await db.query("insert into send_queue (org_id, message_id, due_at) values ($1, $2, now())", [org, m]);
  await db.query("insert into suppressions (org_id, phone_e164, reason) values ($1, '+15125559999', 'manual')", [org]);
  await db.query("insert into api_keys (org_id, name, key_hash, key_prefix) values ($1, 'site', $2, 'lck_x')", [org, `hash-${tag}`]);
  await db.query("insert into ai_calls (org_id, task, ok) values ($1, 'reply', true)", [org]);
  await db.query("insert into delivery_events (org_id, telnyx_event_id, event_type) values ($1, $2, 'message.sent')", [org, `ev-${tag}`]);
  return { c, l, cv };
}
const a = await seed(orgA, "A");
const b = await seed(orgB, "B");
await db.query("insert into cron_runs (job) values ('send-queue')");

// --- Alice (owner of A) sees only Org A -----------------------------------
const orgTables = ["orgs", "phone_numbers", "campaigns", "campaign_versions", "leads", "conversations", "messages", "suppressions", "api_keys", "ai_calls"];
await as(U.alice, async () => {
  for (const t of orgTables) {
    const rows = (await db.query<{ org: string }>(t === "orgs" ? "select id as org from orgs" : `select org_id as org from ${t}`)).rows;
    check(`owner sees only own org in ${t}`, rows.length > 0 && rows.every((r) => r.org === orgA), `${rows.length} rows`);
  }
  check("owner sees the audit entry for her org only", (await db.query<{ org_id: string }>("select org_id from audit_log")).rows.every((r) => r.org_id === orgA));
  check("members list shows only Org A's team (owner + viewer)", (await count("members")) === 2);
  for (const t of ["send_queue", "delivery_events", "cron_runs"]) {
    check(`server-only table ${t} is invisible`, (await count(t)) === 0);
  }

  // Writes into the other org are refused or touch nothing.
  check("cannot insert a campaign into Org B", await fails(() => db.query("insert into campaigns (org_id, key, name, brand_name) values ($1, 'evil', 'x', 'x')", [orgB])));
  const upd = await db.query("update orgs set name = 'hacked' where id = $1", [orgB]);
  check("cannot rename Org B", (upd.affectedRows ?? 0) === 0);
  const del = await db.query("delete from campaigns where org_id = $1", [orgB]);
  check("cannot delete Org B's campaigns", (del.affectedRows ?? 0) === 0);
  check("cannot add herself to Org B", await fails(() => db.query("insert into members (org_id, user_id, role) values ($1, $2, 'owner')", [orgB, U.alice])));
  check("cannot write messages directly (server only)", await fails(() => db.query("insert into messages (org_id, conversation_id, direction, body, author) values ($1, $2, 'out', 'x', 'agent')", [orgA, a.cv])));
  check("cannot write the audit log directly", await fails(() => db.query("insert into audit_log (org_id, action, entity) values ($1, 'x', 'y')", [orgA])));

  // Even in her own org, changes go through the server, which audits them (0008).
  const own = await db.query("update orgs set help_message = 'Call us' where id = $1", [orgA]);
  check("settings cannot be changed around the audit log", (own.affectedRows ?? 0) === 0);
  const sup = await db.query("delete from suppressions where org_id = $1", [orgA]);
  check("an opt-out cannot be deleted directly", (sup.affectedRows ?? 0) === 0);
});
check("Org B's name is untouched", (await db.query<{ name: string }>("select name from orgs where id=$1", [orgB])).rows[0].name === "Org B");

// --- Vera (viewer in A) ---------------------------------------------------
await as(U.vera, async () => {
  check("viewer sees Org A's conversations", (await count("conversations")) === 1);
  check("viewer cannot read leads directly (phones are masked via server)", (await count("leads")) === 0);
  check("viewer cannot see API keys", (await count("api_keys")) === 0);
  check("viewer cannot see suppressions", (await count("suppressions")) === 0);
  const u = await db.query("update conversations set ai_paused = true where id = $1", [a.cv]);
  check("viewer cannot take over a conversation", (u.affectedRows ?? 0) === 0);
  const r = await db.query("update orgs set name = 'x' where id = $1", [orgA]);
  check("viewer cannot change org settings", (r.affectedRows ?? 0) === 0);
});

// --- What the screens hide, the database must refuse too (0007) ------------
await as(U.vera, async () => {
  check("viewer can read message text", (await db.query("select body, status, kind from messages")).rows.length === 1);
  check("viewer CANNOT read the phone number on a message", await fails(() => db.query("select to_e164 from messages")));
  check("...nor with select *", await fails(() => db.query("select * from messages")));
});
await db.query("insert into members (org_id, user_id, role, email) values ($1, $2, 'agent', 'adam@example.test')", [orgA, U.adam]);
await db.query("insert into conversation_notes (org_id, conversation_id, body) values ($1, $2, 'note')", [orgA, a.cv]);
const agentSees = () => as(U.adam, async () => ({ conversations: await count("conversations"), messages: Number((await db.query<{ n: number }>("select count(id)::int as n from messages")).rows[0].n), notes: await count("conversation_notes"), leads: await count("leads") }));
const all = (o: Record<string, number>, n: number) => Object.values(o).every((x) => x === n);
check("agent sees an unassigned conversation, its messages, notes and lead", all(await agentSees(), 1));
await db.query("update conversations set assigned_to = $1 where id = $2", [U.alice, a.cv]);
check("agent sees NOTHING of a conversation assigned to someone else", all(await agentSees(), 0), JSON.stringify(await agentSees()));
await db.query("update conversations set assigned_to = $1 where id = $2", [U.adam, a.cv]);
check("agent sees a conversation assigned to them", all(await agentSees(), 1));
await as(U.adam, async () => {
  const u = await db.query("update conversations set ai_paused = true where id = $1", [a.cv]);
  check("conversations change only through the server (audited)", (u.affectedRows ?? 0) === 0);
});

// --- Owen (signed in, no org) and anon -------------------------------------
await as(U.owen, async () => {
  let all = 0;
  for (const t of [...orgTables, "members", "audit_log"]) all += t === "messages" ? (await db.query("select id from messages")).rows.length : await count(t);
  check("a user with no org sees nothing at all", all === 0, `${all} rows`);
});
check("logged-out visitors are refused outright", await fails(() => as(null, () => count("orgs"))));

// --- Composite keys stop cross-org links even for the server ---------------
check("a conversation cannot point at another org's lead", await fails(() => db.query("insert into conversations (org_id, lead_id, campaign_id, campaign_version) values ($1, $2, $3, 1)", [orgA, b.l, a.c])));
check("a campaign version cannot belong to another org's campaign", await fails(() => db.query("insert into campaign_versions (org_id, campaign_id, version) values ($1, $2, 2)", [orgA, b.c])));

// --- Section 7 constraints --------------------------------------------------
check("suppressions are unique per org + phone", await fails(() => db.query("insert into suppressions (org_id, phone_e164, reason) values ($1, '+15125559999', 'stop')", [orgA])));
check("the same phone can be suppressed in two orgs", (await db.query("select 1 from suppressions where phone_e164 = '+15125559999'")).rows.length === 2);
check("delivery events are unique per Telnyx event id", await fails(() => db.query("insert into delivery_events (org_id, telnyx_event_id, event_type) values ($1, 'ev-A', 'message.sent')", [orgA])));
check("unknown member roles are refused", await fails(() => db.query("insert into members (org_id, user_id, role) values ($1, $2, 'admin')", [orgB, U.owen])));
check("a campaign key is unique within an org", await fails(() => db.query("insert into campaigns (org_id, key, name, brand_name) values ($1, 'knee', 'x', 'x')", [orgA])));

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
