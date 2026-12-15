/**
 * FR-A3: a monthly AI spend cap per organisation. Risen's budget.server.ts
 * idea, but this app FAILS SAFE: over the cap, or unable to tell, means no AI
 * call; the conversation goes to a person instead.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export type BudgetCheck = { allowed: true; spentCents: number; capCents: number } | { allowed: false; reason: string };

export function monthStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export async function checkAiBudget(orgId: string, now = new Date()): Promise<BudgetCheck> {
  const [{ data: org, error: orgErr }, { data: total, error: callErr }] = await Promise.all([
    supabaseAdmin.from("orgs").select("ai_monthly_cap_cents").eq("id", orgId).single(),
    supabaseAdmin.rpc("ai_spend_cents", { p_org: orgId, p_since: monthStart(now).toISOString() }),
  ]);
  const spent = Number(total ?? NaN);
  if (orgErr || callErr || !org || !Number.isFinite(spent)) return { allowed: false, reason: "AI spend could not be checked, so the AI was not used" };
  const cap = Number(org.ai_monthly_cap_cents ?? 0);
  if (spent >= cap) return { allowed: false, reason: `AI spend cap reached ($${(spent / 100).toFixed(2)} of $${(cap / 100).toFixed(2)} this month)` };
  return { allowed: true, spentCents: spent, capCents: cap };
}
