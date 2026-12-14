/**
 * M1 acceptance against the real Supabase project: "A test user signs in;
 * another org's rows are invisible." Signs in as the test users from
 * `bun run seed:test` with the PUBLIC anon key, exactly like the browser.
 * Run: bun run check:rls-live
 */
import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const url = process.env.SUPABASE_URL!;
const anonKey = process.env.SUPABASE_ANON_KEY!;
if (!url || !anonKey) {
  console.error("SUPABASE_URL and SUPABASE_ANON_KEY must be in .env.");
  process.exit(1);
}
type Seed = { orgIds: Record<string, string>; users: Record<string, { email: string; password: string }> };
let seed: Seed;
try {
  seed = JSON.parse(readFileSync(join(import.meta.dirname, "..", ".test-users.json"), "utf8"));
} catch {
  console.error("Run `bun run seed:test` first.");
  process.exit(1);
}
const orgA = seed.orgIds["Test Org A"];
const orgB = seed.orgIds["Test Org B"];

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  (${detail})` : ""}`);
};

async function signIn(key: string) {
  const c = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { email, password } = seed.users[key];
  const { data, error } = await c.auth.signInWithPassword({ email, password });
  check(`${email} signs in`, !error && !!data.session, error?.message);
  return c;
}

const a = await signIn("ownerA");
const b = await signIn("ownerB");
const v = await signIn("viewerA");

const orgsA = (await a.from("orgs").select("id")).data ?? [];
check("owner A sees exactly one org, her own", orgsA.length === 1 && orgsA[0].id === orgA, JSON.stringify(orgsA));
const campsA = (await a.from("campaigns").select("org_id")).data ?? [];
check("owner A sees only Org A's campaigns", campsA.length > 0 && campsA.every((c) => c.org_id === orgA));
check("owner A cannot read Org B by id", ((await a.from("orgs").select("id").eq("id", orgB)).data ?? []).length === 0);
check("owner A cannot read Org B's campaigns", ((await a.from("campaigns").select("id").eq("org_id", orgB)).data ?? []).length === 0);
const ins = await a.from("campaigns").insert({ org_id: orgB, key: "evil", name: "x", brand_name: "x" });
check("owner A cannot create a campaign in Org B", !!ins.error);
await a.from("orgs").update({ name: "hacked" }).eq("id", orgB);
const bName = (await b.from("orgs").select("name").eq("id", orgB).single()).data?.name;
check("Org B's name is unchanged after A tried to rename it", bName === "Test Org B", bName);
const campsB = (await b.from("campaigns").select("org_id")).data ?? [];
check("owner B sees only Org B's campaigns", campsB.length > 0 && campsB.every((c) => c.org_id === orgB));
const teamA = (await a.from("members").select("email")).data ?? [];
check("owner A's team list has no Org B people", teamA.length > 0 && teamA.every((m) => m.email !== "owner-b@example.com"));
check("viewer cannot list API keys", ((await v.from("api_keys").select("id")).data ?? []).length === 0);
check("viewer cannot read leads directly", ((await v.from("leads").select("id")).data ?? []).length === 0);
const anon = createClient(url, anonKey, { auth: { persistSession: false } });
const anonRead = await anon.from("orgs").select("id");
check("a logged-out visitor reads nothing", !!anonRead.error || (anonRead.data ?? []).length === 0);

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
