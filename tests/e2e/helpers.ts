import { expect, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";

/** Test logins + Org A's API key, written by `bun run seed:test`. */
export type Seed = {
  orgIds: Record<string, string>;
  users: Record<"ownerA" | "viewerA" | "managerA" | "agentA" | "ownerB", { email: string; password: string }>;
  apiKeyOrgA: string;
};
export const seed: Seed = JSON.parse(readFileSync(".test-users.json", "utf8"));
export const ORG_A = seed.orgIds["Test Org A"];
export const ORG_B = seed.orgIds["Test Org B"];

/** Server-side database access for setting up and checking (never used by the browser). */
export const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

export async function signIn(page: Page, who: { email: string; password: string }) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/app/);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
}

/** Fictional numbers: Austin area code, 555-01xx (reserved for fiction). */
export const testPhone = (n: number) => `+1512555${String(100 + n).padStart(4, "0")}`;

/** Remove every lead, conversation, message and suppression for these phones in Org A. */
export async function cleanupPhones(phones: string[]) {
  for (const p of phones) {
    const { data: leads } = await admin.from("leads").select("id").eq("org_id", ORG_A).eq("phone_e164", p);
    const ids = (leads ?? []).map((l) => l.id);
    if (ids.length) {
      await admin.from("leads").update({ linked_conversation_id: null }).in("id", ids);
      await admin.from("conversations").delete().in("lead_id", ids);
      await admin.from("leads").delete().in("id", ids);
    }
    await admin.from("suppressions").delete().eq("org_id", ORG_A).eq("phone_e164", p);
  }
}
