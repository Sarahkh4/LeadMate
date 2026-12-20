import { waitUntil } from "@vercel/functions";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { hashApiKey } from "@/lib/api-keys";
import { logAuditLater } from "@/lib/audit.server";
import { phoneForLog } from "@/lib/mask";
import { normalizeUsPhone } from "@/lib/sms/rules";
import { runSendQueue } from "@/lib/sms/worker.server";
import { decideIntake, type LeadInput } from "./intake";

export type IntakeCampaign = { id: string; brand_name: string; opening_text: string | null; active: boolean; zone: string };

export type IntakeResult =
  | { http: 404; error: string }
  | { http: 400; error: string }
  | { http: 200; status: "refused"; reason: string; leadId?: string }
  | { http: 200; status: "duplicate"; leadId: string; conversationId: string }
  | { http: 200; status: "queued"; leadId: string; conversationId: string; messageId: string; sendAt: string; heldForQuietHours: boolean };

/**
 * The campaign and its org's default zone in ONE round trip (the lead webhook
 * must answer in under 500 ms, FRD 10). Null when the key is unknown.
 */
export async function loadIntakeCampaign(orgId: string, key: string): Promise<IntakeCampaign | null> {
  const { data, error } = await supabaseAdmin
    .from("campaigns")
    .select("id, brand_name, opening_text, timezone_default, active, orgs(timezone_default)")
    .eq("org_id", orgId)
    .eq("key", key)
    .maybeSingle();
  if (error) throw new Error(`campaign lookup failed: ${error.message}`);
  if (!data) return null;
  const org = data.orgs as unknown as { timezone_default: string | null } | null;
  return {
    id: data.id,
    brand_name: data.brand_name,
    opening_text: data.opening_text,
    active: data.active,
    zone: data.timezone_default || org?.timezone_default || "America/New_York",
  };
}

/**
 * FRD 5.1: one lead in. Validation is done (zod); this checks the phone and
 * consent, works out the zone, then hands the rest to intake_lead (SQL), which
 * logs the lead and either refuses it (suppressed / duplicate) or creates the
 * conversation and queues the opening text, atomically.
 */
export async function intakeLead(
  orgId: string,
  input: LeadInput,
  campaign: IntakeCampaign | null,
  now = new Date(),
): Promise<IntakeResult> {
  if (!campaign) return { http: 404, error: `Unknown campaign_key "${input.campaign_key}".` };

  const decision = decideIntake(input, { brandName: campaign.brand_name, openingText: campaign.opening_text, zone: campaign.zone }, now);
  if (!decision.ok && decision.reason === "invalid_phone") return { http: 400, error: decision.message };

  const leadRow = {
    first_name: input.first_name,
    last_name: input.last_name ?? null,
    email: input.email ?? null,
    zip: input.zip ?? null,
    state: decision.ok ? decision.state : (input.state?.toUpperCase() ?? null),
    tz: decision.ok ? decision.zone : campaign.zone,
    consent_text: input.consent_text,
    consent_at: new Date(input.consent_at).toISOString(),
    consent_url: input.consent_url ?? null,
    source: input.source ?? null,
    custom: input.custom ?? {},
  };

  const refuse = async (reason: string, phone: string) => {
    const { data: lead } = await supabaseAdmin
      .from("leads")
      .insert({ org_id: orgId, campaign_id: campaign.id, phone_e164: phone, refused_reason: reason, ...leadRow })
      .select("id")
      .single();
    logAuditLater({ orgId, actorId: null, action: "lead.refuse", entity: "leads", entityId: lead?.id, after: { reason, phone: phoneForLog(phone) } });
    console.info(`[intake] refused ${phoneForLog(phone)}: ${reason}`);
    return { http: 200 as const, status: "refused" as const, reason, leadId: lead?.id };
  };

  if (!campaign.active) return refuse("campaign inactive", normalizeUsPhone(input.phone)!);
  if (!decision.ok) return refuse(decision.message, normalizeUsPhone(input.phone)!);

  const { data, error: rpcError } = await supabaseAdmin.rpc("intake_lead", {
    p_org: orgId,
    p_campaign: campaign.id,
    p_lead: { ...leadRow, phone_e164: decision.phoneE164 },
    p_opening: decision.opening,
    p_due_at: decision.dueAt.toISOString(),
  });
  if (rpcError) throw new Error(`intake_lead failed: ${rpcError.message}`);
  const r = data as { status: string; lead_id: string; conversation_id?: string; message_id?: string };

  if (r.status === "suppressed") {
    logAuditLater({ orgId, actorId: null, action: "lead.refuse", entity: "leads", entityId: r.lead_id, after: { reason: "suppressed", phone: phoneForLog(decision.phoneE164) } });
    return { http: 200, status: "refused", reason: "number is opted out", leadId: r.lead_id };
  }
  if (r.status === "duplicate") {
    logAuditLater({ orgId, actorId: null, action: "lead.duplicate", entity: "leads", entityId: r.lead_id, after: { linked_conversation_id: r.conversation_id } });
    return { http: 200, status: "duplicate", leadId: r.lead_id, conversationId: r.conversation_id! };
  }
  logAuditLater({
    orgId, actorId: null, action: "lead.accept", entity: "leads", entityId: r.lead_id,
    after: { conversation_id: r.conversation_id, zone: decision.zone, zone_source: decision.zoneSource, send_at: decision.dueAt.toISOString() },
  });
  return {
    http: 200,
    status: "queued",
    leadId: r.lead_id,
    conversationId: r.conversation_id!,
    messageId: r.message_id!,
    sendAt: decision.dueAt.toISOString(),
    heldForQuietHours: decision.dueAt.getTime() > now.getTime(),
  };
}

export type GateResult =
  | { ok: false; http: 401; error: string }
  | { ok: true; keyId: string; orgId: string; count: number; campaign: IntakeCampaign | null };

/**
 * The webhook's first round trip (lead_gate SQL): key check, rate count
 * (FR-L3) and campaign lookup together. A network failure here throws: the
 * caller answers 500 so the sender retries; it is never treated as "allowed".
 */
export async function leadGate(rawKey: string, campaignKey: string | null, now = new Date()): Promise<GateResult> {
  const window = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
  const { data, error } = await supabaseAdmin.rpc("lead_gate", {
    p_key_hash: await hashApiKey(rawKey),
    p_campaign_key: campaignKey,
    p_window: window,
  });
  if (error) throw new Error(`lead_gate failed: ${error.message}`);
  const g = data as {
    key: { id: string; org_id: string; revoked: boolean } | null;
    count?: number;
    campaign?: IntakeCampaign | null;
  };
  if (!g.key) return { ok: false, http: 401, error: "Unknown key." };
  if (g.key.revoked) return { ok: false, http: 401, error: "This key was revoked." };
  const keyId = g.key.id;
  // Best effort, after the answer.
  waitUntil(Promise.resolve(supabaseAdmin.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", keyId)).then(() => undefined));
  return { ok: true, keyId, orgId: g.key.org_id, count: g.count ?? 0, campaign: g.campaign ?? null };
}

/**
 * G1: a lead accepted inside the texting window gets its opening text now,
 * rather than at the next cron tick. Same claim as the cron, so it can never
 * double-send. Runs after the answer has gone back.
 */
export function sendOpeningSoon(r: IntakeResult, from: string): void {
  if (r.http !== 200 || r.status !== "queued" || r.heldForQuietHours) return;
  waitUntil(runSendQueue({ limit: 5 }).then(() => undefined, (e: Error) => console.error(`[${from}] immediate send failed:`, e.message)));
}
