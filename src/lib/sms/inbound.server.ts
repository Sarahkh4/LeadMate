/**
 * An inbound text (Telnyx message.received), in the ORDER Risen's
 * telnyx-sms.ts webhook keeps: log it → keywords (STOP / START / HELP, FR-C2)
 * handled by code → everything else to the conversation engine.
 *
 *  - STOP-type: the number is suppressed for the whole org, every text still
 *    queued to it cancelled, its conversations closed as opted out, and ONE
 *    confirmation sent (handle_stop SQL, atomic).
 *  - START-type: lifts only a suppression a STOP created. A manual or
 *    compliance suppression is not undone by a text.
 *  - HELP-type: the org's help message. The AI is not called.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { logAudit } from "@/lib/audit.server";
import { phoneForLog } from "@/lib/mask";
import { classifyInboundSms, finalizeSmsBody, normalizeUsPhone, smsBrandName } from "./rules";
import { queueText } from "./queue-text.server";

export type InboundPayload = {
  id?: string;
  text?: string;
  from?: { phone_number?: string };
  to?: Array<{ phone_number?: string }> | { phone_number?: string };
};

export type InboundOutcome =
  | { handled: "ignored"; why: string }
  | { handled: "duplicate" }
  | { handled: "keyword"; keyword: "stop" | "start" | "help"; conversationId: string | null }
  | { handled: "reply"; conversationId: string };

export const stopConfirmation = (brand: string) =>
  `${smsBrandName(brand)}: You're unsubscribed and will receive no further messages. Reply START to resubscribe.`;
export const startConfirmation = (brand: string) =>
  `${smsBrandName(brand)}: You're resubscribed and may receive messages again. Reply STOP to opt out.`;
export const helpReply = (brand: string, help: string) => finalizeSmsBody(help, brand);

export async function handleInboundSms(p: InboundPayload): Promise<InboundOutcome> {
  const from = normalizeUsPhone(p.from?.phone_number);
  const toRaw = Array.isArray(p.to) ? p.to[0]?.phone_number : p.to?.phone_number;
  const to = normalizeUsPhone(toRaw);
  const text = String(p.text ?? "");
  if (!from || !to) return { handled: "ignored", why: "not a US number pair" };

  // Which org: the one that owns the number the lead texted.
  const { data: number } = await supabaseAdmin.from("phone_numbers").select("id, org_id").eq("e164", to).eq("active", true).limit(1).maybeSingle();
  if (!number) return { handled: "ignored", why: `no org owns ${phoneForLog(to)}` };
  const orgId = number.org_id as string;

  // Which conversation: the newest with this phone, preferring a campaign on this number.
  const { data: convs } = await supabaseAdmin
    .from("conversations")
    .select("id, status, campaign_id, created_at, leads!conversations_lead_id_org_id_fkey!inner(phone_e164), campaigns!conversations_campaign_id_org_id_fkey!inner(phone_number_id, brand_name)")
    .eq("org_id", orgId)
    .eq("leads.phone_e164", from)
    .order("created_at", { ascending: false })
    .limit(10);
  type Row = { id: string; status: string; campaigns: { phone_number_id: string | null; brand_name: string } };
  const rows = (convs ?? []) as unknown as Row[];
  const conv = rows.find((c) => c.campaigns.phone_number_id === number.id) ?? rows[0] ?? null;
  const { data: org } = await supabaseAdmin.from("orgs").select("name, help_message").eq("id", orgId).single();
  const brand = conv?.campaigns.brand_name ?? org?.name ?? "";

  // Log it (once: Telnyx may deliver the same message twice).
  let inboundId: string | null = null;
  if (conv) {
    const { data: stored, error } = await supabaseAdmin
      .from("messages")
      .insert({
        org_id: orgId, conversation_id: conv.id, direction: "in", body: text.slice(0, 2000), author: "lead",
        status: "received", telnyx_message_id: p.id ?? null, to_e164: to, sent_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    if (error?.code === "23505") return { handled: "duplicate" };
    if (error) throw new Error(`could not store the inbound text: ${error.message}`);
    inboundId = stored.id;
    await supabaseAdmin.from("conversations").update({ last_inbound_at: new Date().toISOString() }).eq("id", conv.id);
  }

  const keyword = classifyInboundSms(text);
  if (keyword === "stop") {
    const { data: isNew, error } = await supabaseAdmin.rpc("handle_stop", { p_org: orgId, p_phone: from, p_source_message: inboundId });
    if (error) throw new Error(`handle_stop failed: ${error.message}`);
    if (isNew && conv) {
      await queueText({ orgId, conversationId: conv.id, to: from, body: stopConfirmation(brand), kind: "keyword", author: "system" });
    }
    await logAudit({ orgId, actorId: null, action: "sms.stop", entity: "suppressions", entityId: null, after: { phone: phoneForLog(from), new: !!isNew } });
    return { handled: "keyword", keyword, conversationId: conv?.id ?? null };
  }
  if (keyword === "start") {
    const { data: lifted } = await supabaseAdmin
      .from("suppressions")
      .delete()
      .eq("org_id", orgId)
      .eq("phone_e164", from)
      .eq("reason", "stop")
      .select("id");
    if (lifted?.length && conv) {
      await queueText({ orgId, conversationId: conv.id, to: from, body: startConfirmation(brand), kind: "keyword", author: "system" });
    }
    await logAudit({ orgId, actorId: null, action: "sms.start", entity: "suppressions", entityId: null, after: { phone: phoneForLog(from), lifted: !!lifted?.length } });
    return { handled: "keyword", keyword, conversationId: conv?.id ?? null };
  }
  if (keyword === "help") {
    if (conv) {
      await queueText({ orgId, conversationId: conv.id, to: from, body: helpReply(brand, org?.help_message ?? ""), kind: "keyword", author: "system" });
    }
    await logAudit({ orgId, actorId: null, action: "sms.help", entity: "conversations", entityId: conv?.id ?? null, after: { phone: phoneForLog(from) } });
    return { handled: "keyword", keyword, conversationId: conv?.id ?? null };
  }

  if (!conv) {
    await logAudit({ orgId, actorId: null, action: "sms.inbound_unknown", entity: "messages", entityId: null, after: { phone: phoneForLog(from) } });
    return { handled: "ignored", why: "no conversation with this number" };
  }
  return { handled: "reply", conversationId: conv.id };
}
