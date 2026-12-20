/**
 * M7: the public lead form. Its consent words, how a visitor's IP is read,
 * the rate window, the friendly field messages, and the database side (the
 * form switch, unique form keys, the IP counter) in an in-memory Postgres.
 * Run: bun run check:form-rules
 */
import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clientIp, formConsentText, formFieldErrors, formRateWindow, FORM_SUBMISSIONS_PER_IP, ZIP_RE } from "../src/lib/leads/form";
import { decideIntake, leadInputSchema } from "../src/lib/leads/intake";
import { consentCoversSms } from "../src/lib/sms/rules";

let failures = 0;
const check = (label: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail !== "" ? "  " + JSON.stringify(detail) : ""}`);
};

console.log("=== Consent words ===");
const consent = formConsentText("Bright Smile Dental");
check("names the business", consent.includes("Bright Smile Dental may send me text messages"));
check("counts as SMS consent (else every form lead would be refused)", consentCoversSms(consent));
check("says how to stop", /Reply STOP/.test(consent));

console.log("\n=== The form's lead goes through the webhook's own checks ===");
const lead = { campaign_key: "x", first_name: "Ana", phone: "(214) 555-0123", consent_text: consent, consent_at: new Date().toISOString(), zip: "75201" };
const parsed = leadInputSchema.safeParse(lead);
check("a good form lead passes leadInputSchema", parsed.success);
const d = parsed.success ? decideIntake(parsed.data, { brandName: "Bright Smile Dental", openingText: null, zone: "America/Chicago" }, new Date()) : null;
check("…and decideIntake accepts it, with the ZIP's state", !!d?.ok && d.ok && d.state === "TX", d);
const bad = decideIntake({ ...lead, phone: "12345" } as never, { brandName: "B", openingText: null, zone: "America/Chicago" }, new Date());
check("a bad phone is decideIntake's invalid_phone", !bad.ok && bad.reason === "invalid_phone");

console.log("\n=== Friendly field messages ===");
const errs = leadInputSchema.safeParse({ ...lead, first_name: "  ", email: "not-an-email" });
const f = errs.success ? {} : formFieldErrors(errs.error);
check("empty first name → firstName", f.firstName === "Please enter your first name.", f);
check("bad email → email", !!f.email?.startsWith("Please enter a valid email"), f);
check("ZIP: 5 digits or ZIP+4 only", ZIP_RE.test("75201") && ZIP_RE.test("75201-1234") && !ZIP_RE.test("7520") && !ZIP_RE.test("abcde"));

console.log("\n=== Visitor IP and rate window ===");
const h = (o: Record<string, string>) => new Headers(o);
check("the host's own header wins over a faked one", clientIp(h({ "x-vercel-forwarded-for": "1.1.1.1", "x-forwarded-for": "9.9.9.9" })) === "1.1.1.1");
check("first address of a forwarded list", clientIp(h({ "x-forwarded-for": "2.2.2.2, 10.0.0.1" })) === "2.2.2.2");
check("no header → one shared 'unknown' bucket", clientIp(h({})) === "unknown");
check("10-minute windows", formRateWindow(new Date("2026-01-01T10:19:59Z")).toISOString() === "2026-01-01T10:10:00.000Z");

console.log("\n=== Database ===");
const db = new PGlite();
await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth; create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;`);
const dir = join(import.meta.dirname, "..", "supabase", "migrations");
for (const file of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await db.exec(readFileSync(join(dir, file), "utf8"));
const one = async <T,>(sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows[0];
const fails = async (sql: string, p: unknown[] = []) => db.query(sql, p).then(() => false, () => true);

const orgA = (await one<{ id: string }>("insert into orgs (name) values ('Org A') returning id")).id;
const orgB = (await one<{ id: string }>("insert into orgs (name) values ('Org B') returning id")).id;
const camp = (org: string, key: string, form: boolean) => db.query("insert into campaigns (org_id, key, name, brand_name, form_enabled) values ($1, $2, $2, 'X', $3)", [org, key, form]);
await camp(orgA, "sample", false);
check("the form is off by default", (await one<{ form_enabled: boolean }>("select form_enabled from campaigns where org_id = $1", [orgA])).form_enabled === false);
check("two orgs may share a key while their forms are off", !(await fails("insert into campaigns (org_id, key, name, brand_name) values ($1, 'sample', 's', 'X')", [orgB])));
await camp(orgA, "smile", true);
check("…but not two public forms with the same key", await fails("insert into campaigns (org_id, key, name, brand_name, form_enabled) values ($1, 'smile', 's', 'X', true)", [orgB]));
await db.query("update campaigns set form_enabled = true where org_id = $1 and key = 'sample'", [orgB]);
const clash = await db.query("update campaigns set form_enabled = true where org_id = $1 and key = 'sample'", [orgA]).then(() => "", (e: Error) => e.message);
check("turning a form on with a taken key fails, naming the form index (for the editor's message)", clash.includes("campaigns_form_key"), clash);

const win = "2026-01-01T10:10:00Z";
let n = 0;
for (let i = 0; i < FORM_SUBMISSIONS_PER_IP + 1; i++) n = (await one<{ c: number }>("select bump_form_rate('ip1', $1) as c", [win])).c;
check(`the counter counts per visitor per window (${FORM_SUBMISSIONS_PER_IP + 1} → over the limit)`, n === FORM_SUBMISSIONS_PER_IP + 1, n);
check("another visitor starts at 1", (await one<{ c: number }>("select bump_form_rate('ip2', $1) as c", [win])).c === 1);
await one("select bump_form_rate('ip3', $1)", ["2026-01-03T10:10:00Z"]);
check("rows older than a day are cleared as it goes", (await one<{ c: number }>("select count(*)::int as c from form_rate_counters where window_start < '2026-01-02'")).c === 0);
for (const role of ["anon", "authenticated"]) {
  await db.exec(`set role ${role}`);
  check(`${role} can't call the counter`, await fails("select bump_form_rate('x', now())"));
  check(`${role} can't read the counter`, await fails("select * from form_rate_counters"));
  await db.exec("reset role");
}

console.log(failures ? `\n${failures} FAILED` : "\nAll form checks passed.");
process.exit(failures ? 1 : 0);
