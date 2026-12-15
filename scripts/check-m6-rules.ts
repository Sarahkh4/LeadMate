/**
 * M6: nudges and closing (FRD 5.4), dashboard figures (FR-U4), AI spend,
 * retention (FR-C6) and CSV (FR-L4). The SQL runs in an in-memory Postgres
 * with a chosen "now". Run: bun run check:m6-rules
 */
import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderNudge } from "../src/lib/convo/nudge-text";
import { parseCsv, previewLeads, readLeads, toCsv, toLeadInput } from "../src/lib/leads/csv";

let failures = 0;
const check = (label: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail !== "" ? "  " + JSON.stringify(detail) : ""}`);
};

const db = new PGlite();
await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth; create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;`);
const dir = join(import.meta.dirname, "..", "supabase", "migrations");
for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await db.exec(readFileSync(join(dir, f), "utf8"));
const one = async <T,>(sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows[0];

const T0 = new Date("2026-06-10T15:00:00Z");
const at = (h: number) => new Date(T0.getTime() + h * 3_600_000).toISOString();
const org = (await one<{ id: string }>("insert into orgs (name, retention_days) values ('Org', 30) returning id")).id;
const camp = async (key: string, active = true) => (await one<{ id: string }>("insert into campaigns (org_id, key, name, brand_name, active) values ($1, $2, $2, 'Acme', $3) returning id", [org, key, active])).id;
const on = await camp("on-air");
const off = await camp("switched-off", false);
let n = 0;
async function convo(o: { campaign?: string; leadAt?: string; status?: string; paused?: boolean } = {}) {
  const lead = (await one<{ id: string }>("insert into leads (org_id, campaign_id, first_name, phone_e164, consent_text, consent_at, created_at) values ($1, $2, 'Pat', $3, 'texts', now(), $4) returning id", [org, o.campaign ?? on, `+1512555${String(1000 + n++)}`, o.leadAt ?? at(0)])).id;
  return (await one<{ id: string }>("insert into conversations (org_id, lead_id, campaign_id, campaign_version, status, ai_paused, created_at) values ($1, $2, $3, 1, $4, $5, $6) returning id", [org, lead, o.campaign ?? on, o.status ?? "active", o.paused ?? false, o.leadAt ?? at(0)])).id;
}
const msg = (c: string, dirn: "in" | "out", when: string, kind: string | null = null, status = dirn === "in" ? "received" : "simulated") =>
  db.query("insert into messages (org_id, conversation_id, direction, body, author, status, kind, sent_at, created_at) values ($1, $2, $3, 'x', $4, $5, $6, $7, $7)", [org, c, dirn, dirn === "in" ? "lead" : "system", status, kind, when]);
const step = async (c: string, h: number) => (await one<{ step: string }>("select step from nudges_due($1) where conversation_id = $2", [at(h), c]))?.step ?? null;
const queueNudge = (c: string, expected: number) => one<{ id: string | null }>("select queue_nudge($1, $2, 'nudge', $3) as id", [c, expected, at(2)]).then((r) => r.id);

console.log("=== Nudges: 2 hours, 24 hours, then closed (FRD 5.4) ===");
const a = await convo();
await msg(a, "out", at(0), "opening");
check("nothing before 2 hours", (await step(a, 1.9)) === null);
check("nudge 1 after 2 hours", (await step(a, 2)) === "nudge_1");
check("queueing it counts it", !!(await queueNudge(a, 0)));
check("a second run at the same moment cannot queue it again", (await queueNudge(a, 0)) === null);
check("nothing is due while a text is waiting to go", (await step(a, 30)) === null);
await db.query("update messages set status = 'simulated', sent_at = $2 where conversation_id = $1 and kind = 'nudge'", [a, at(2)]);
check("nothing more before 24 hours", (await step(a, 23.9)) === null);
check("nudge 2 after 24 hours", (await step(a, 24)) === "nudge_2");
await queueNudge(a, 1);
await db.query("update messages set status = 'simulated', sent_at = $2 where conversation_id = $1 and kind = 'nudge' and status = 'queued'", [a, at(24)]);
check("never a third nudge", (await queueNudge(a, 2)) === null && (await step(a, 47.9)) === null);
check("closed 24 hours after the last nudge", (await step(a, 48)) === "close");

const held = await convo();
await msg(held, "out", at(0), "opening");
await db.query("update conversations set nudges_sent = 1 where id = $1", [held]);
await msg(held, "out", at(22), "nudge");
check("a late nudge 1 pushes nudge 2 back (no two in a row)", (await step(held, 24)) === null && (await step(held, 26)) === "nudge_2");

const replied = await convo();
await msg(replied, "out", at(0), "opening");
await msg(replied, "in", at(1));
check("no nudge when it's our turn to answer", (await step(replied, 30)) === null);
await msg(replied, "out", at(1.1), "reply");
check("the clock restarts from our latest text", (await step(replied, 3)) === null && (await step(replied, 3.2)) === "nudge_1");
for (const [label, o] of [["a person has taken over", { paused: true }], ["it needs a person", { status: "needs_human" }], ["the lead opted out", { status: "opted_out" }], ["the lead qualified", { status: "qualified" }]] as const) {
  const c = await convo(o);
  await msg(c, "out", at(0), "opening");
  check(`no nudge once ${label}`, (await step(c, 30)) === null && (await queueNudge(c, 0)) === null);
}
const failed = await convo();
await msg(failed, "out", at(0), "opening", "failed");
check("no nudge when the opening text never went out", (await step(failed, 30)) === null);
const dead = await convo({ campaign: off });
await msg(dead, "out", at(0), "opening");
check("a switched-off campaign sends no nudges, only closes", (await step(dead, 3)) === null && (await step(dead, 24)) === "close");

const nudge = renderNudge("nudge_1", "Hi {first_name}, still there?", { firstName: "$& Pat", brandName: "Acme", bookingUrl: null });
check("a nudge starts with the brand and uses the name literally", nudge === "Acme: Hi $& Pat, still there?", nudge);
check("an empty nudge falls back to a default", renderNudge("nudge_2", " ", { firstName: "Pat", brandName: "Acme", bookingUrl: null }).startsWith("Acme: Hi Pat, one last"));

console.log("\n=== Dashboard (FR-U4) ===");
const day = (h: number) => new Date(Date.parse("2026-07-01T00:00:00Z") + h * 3_600_000).toISOString();
const withQueue = async (c: string, lead: string, due: string, sent: string) => {
  const m = (await one<{ id: string }>("insert into messages (org_id, conversation_id, direction, body, author, status, kind, sent_at) values ($1, $2, 'out', 'x', 'system', 'simulated', 'opening', $3) returning id", [org, c, sent])).id;
  await db.query("insert into send_queue (org_id, message_id, due_at) values ($1, $2, $3)", [org, m, due]);
  await db.query("update send_queue set due_at = $2 where message_id = $1", [m, sent]); // a retry moved it
};
const d = await camp("dash");
const s = (h: number, sec: number) => new Date(Date.parse(day(h)) + sec * 1000).toISOString();
const d1 = await convo({ campaign: d, leadAt: day(1), status: "qualified" });
await withQueue(d1, "", day(1), s(1, 10));
await msg(d1, "in", day(2));
await db.query("update conversations set verdict = 'pass', handed_off_at = now() where id = $1", [d1]);
const d2 = await convo({ campaign: d, leadAt: day(2), status: "opted_out" });
await withQueue(d2, "", day(2), s(2, 30));
await msg(d2, "in", day(3));
const d3 = await convo({ campaign: d, leadAt: day(3) }); // arrived at night: allowed 10 hours later
await withQueue(d3, "", day(13), s(13, 20));
await db.query("insert into leads (org_id, campaign_id, first_name, phone_e164, consent_text, consent_at, refused_reason, created_at) values ($1, $2, 'No', '+15125559999', 'email', now(), 'no SMS consent', $3)", [org, d, day(4)]);
await db.query("insert into ai_calls (org_id, conversation_id, task, ok, cost_cents, created_at) values ($1, $2, 'reply', true, 1.5, $3), ($1, null, 'test_panel', true, 0.5, $3)", [org, d1, day(2)]);
type Row = Record<string, string | number | null>;
const stats = (await db.query<Row>("select * from dashboard_stats($1, $2, $3)", [org, day(0), day(24)])).rows;
const mine = stats.find((r) => r.campaign_id === d)!;
const total = stats.find((r) => r.campaign_id === null)!;
check("leads in, refused, texted", Number(mine.leads_in) === 4 && Number(mine.refused) === 1 && Number(mine.texted) === 3, mine);
check("first-text median and 90th percentile, night hours not counted, retries counted", mine.first_text_median_s === 20 && Math.round(Number(mine.first_text_p90_s)) === 28, mine);
check("replied, qualified, handed off, opted out", [mine.replied, mine.qualified, mine.handed_off, mine.opted_out].map(Number).join() === "2,1,1,1", mine);
check("AI cost per campaign; the total adds the test panel", Number(mine.ai_cost_cents) === 1.5 && Number(total.ai_cost_cents) === 2, [mine, total]);
check("the total row covers every campaign in the range only", Number(total.leads_in) === 4, total);
check("a campaign with no leads still shows, with zeros", Number(stats.find((r) => r.campaign_id === off)?.leads_in) === 0);

console.log("\n=== AI spend cap: every call counts ===");
await db.query("insert into ai_calls (org_id, task, ok, cost_cents, created_at) select $1, 'reply', true, 0.1, $2 from generate_series(1, 2500)", [org, day(48)]);
check("2,500 calls add up in full (no 1,000-row limit)", Number((await one<{ c: string }>("select ai_spend_cents($1, $2) as c", [org, day(40)])).c) === 250);

console.log("\n=== Retention (FR-C6) ===");
await db.query("insert into suppressions (org_id, phone_e164, reason, created_at) values ($1, '+15125550001', 'stop', '2020-01-01')", [org]);
const old = await convo({ leadAt: "2026-01-01T00:00:00Z" });
const recent = await convo({ leadAt: "2026-01-01T00:00:00Z" });
await db.query("update conversations set last_inbound_at = '2026-07-20' where id = $1", [recent]);
await db.query("insert into leads (org_id, campaign_id, first_name, phone_e164, consent_text, consent_at, refused_reason, linked_conversation_id, created_at) values ($1, $2, 'Dup', '+15125558888', 'texts', now(), 'duplicate', $3, '2026-07-20')", [org, on, old]);
await db.query("select purge_expired('2026-07-25')");
const left = async (c: string) => (await db.query("select 1 from conversations where id = $1", [c])).rows.length === 1;
check("data past the retention period is deleted", !(await left(old)) && !(await left(a)));
check("…but not when the lead was active recently", await left(recent));
check("…and opt-outs are kept for ever", (await db.query("select 1 from suppressions where org_id = $1", [org])).rows.length === 1);

console.log("\n=== CSV upload (FR-L4) ===");
const noon = new Date("2026-06-10T17:00:00Z");
const file = '\uFEFFFirst Name,Phone Number,Consent,Consent Date,State,Pet\r\n"Lee, Pat",(512) 555-0101,I agree to text messages,2026-06-01T10:00:00Z,TX,"a ""good"" dog"\r\nSam,512-555-0102,email only,2026-06-01,TX,\r\nKim,(512) 555-0101,texts ok,2026-06-01,TX,\r\nAda,12345,texts ok,2026-06-01,TX,\r\nBo,512-555-0103,texts ok,2026-06-01,TX,\r\nCy,512-555-0104,texts ok,2026-06-01,TX,\r\nDi,808-555-0105,texts ok,2026-06-01,HI,\r\nEd,512-555-0106,texts ok,someday,TX,\r\n\r\n';
const rows = parseCsv(file);
const { leads, problems } = readLeads(rows);
check("quotes, commas, a byte-order mark and blank lines are read", rows.length === 9 && rows[1][0] === "Lee, Pat" && rows[1][5] === 'a "good" dog' && problems.length === 0, rows[1]);
const c0 = { key: "k", brandName: "Acme", openingText: null, zone: "America/Chicago", active: true };
const pv = previewLeads(leads, c0, { suppressed: new Set(["+15125550103"]), existing: new Set(["+15125550104"]) }, noon);
check("each row says what will happen", pv.map((p) => p.result).join() === "send,refused,refused,invalid,refused,refused,hold,invalid", pv);
check("…and why", /no SMS consent/.test(pv[1].reason) && /earlier in this file/.test(pv[2].reason) && /US/.test(pv[3].reason) && /opted out/.test(pv[4].reason) && /last 30 days/.test(pv[5].reason) && /consent_at/.test(pv[7].reason), pv);
check("a switched-off campaign refuses every row", previewLeads(leads.slice(0, 1), { ...c0, active: false }, { suppressed: new Set(), existing: new Set() }, noon)[0].result === "refused");
const li = toLeadInput(leads[0], "k");
check("extra columns are kept with the lead", li.ok && li.input.custom?.Pet === 'a "good" dog');
check("missing columns are named", readLeads([["Name", "Phone"], ["a", "b"]]).problems.join().includes("first_name"));
check("semicolon files (Excel in some countries) work", parseCsv("first;phone\na;b")[1][1] === "b");
let threw = false;
try { parseCsv('a,b\n"oops,1'); } catch { threw = true; }
check("a broken file is refused, not half-read", threw);
check("export: a lead's text can't run as a spreadsheet formula", toCsv([["=HYPERLINK(1)", "+15125550101", 'say "hi"', "-1+2"]]) === `'=HYPERLINK(1),+15125550101,"say ""hi""",'-1+2\r\n`);

console.log(failures ? `\n${failures} failure(s).` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
