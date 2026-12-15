/**
 * The staff inbox and conversation page (FR-U1, FR-U2, FRD 5.5).
 * Every function checks the caller's role and org (FRD 10). Viewers get
 * masked phone numbers (FR-C6); agents see only conversations assigned to
 * them or to nobody (FRD 3).
 */
import { createServerFn } from "@tanstack/react-start";
import { waitUntil } from "@vercel/functions";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { logAudit } from "./audit.server";
import { requireCan, requireMember } from "./authz.server";
import { inWindowForZone } from "./leads/intake";
import { maskPhone } from "./mask";
import { can, type Role } from "./roles";
import type { ScreenerQuestion } from "./screeners/types";
import type { ScreeningAnswers } from "./screening/core";
import { finalizeSmsBody } from "./sms/rules";
import { queueText } from "./sms/queue-text.server";
import { MAX_SMS_CHARS } from "./convo/reply-contract";
import { runSendQueue } from "./sms/worker.server";

export const CONVERSATION_STATUSES = ["active", "needs_human", "qualified", "disqualified", "no_response", "opted_out"] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

const orgId = z.string().uuid();

async function memberEmails(org: string): Promise<Map<string, string>> {
  const { data } = await supabaseAdmin.from("members").select("user_id, email").eq("org_id", org);
  return new Map((data ?? []).map((m) => [m.user_id as string, (m.email as string) ?? "?"]));
}

// ── Inbox ───────────────────────────────────────────────────────────────────

export type InboxRow = {
  id: string;
  status: ConversationStatus;
  verdict: string | null;
  createdAt: string;
  lastActivityAt: string;
  aiPaused: boolean;
  needsHumanReason: string | null;
  assignedTo: string | null;
  assignedEmail: string | null;
  campaignId: string;
  campaignName: string;
  leadName: string;
  phone: string;
  lastMessage: string | null;
  lastDirection: "in" | "out" | null;
};

export const listConversations = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(
    z.object({
      orgId,
      campaignId: z.string().uuid().optional(),
      status: z.enum(CONVERSATION_STATUSES).optional(),
      agent: z.union([z.literal("me"), z.literal("unassigned"), z.string().uuid()]).optional(),
      from: z.string().optional(),
      to: z.string().optional(),
    }),
  )
  .handler(async ({ context, data }): Promise<{ rows: InboxRow[]; role: Role }> => {
    const role = await requireCan(context.userId, data.orgId, "viewConversations");
    let q = supabaseAdmin
      .from("conversations")
      .select("id, status, verdict, created_at, last_inbound_at, last_outbound_at, ai_paused, needs_human_reason, assigned_to, campaign_id, lead_id")
      .eq("org_id", data.orgId)
      .order("created_at", { ascending: false })
      .limit(200);
    if (data.campaignId) q = q.eq("campaign_id", data.campaignId);
    if (data.status) q = q.eq("status", data.status);
    if (data.agent === "me") q = q.eq("assigned_to", context.userId);
    else if (data.agent === "unassigned") q = q.is("assigned_to", null);
    else if (data.agent) q = q.eq("assigned_to", data.agent);
    if (data.from && !Number.isNaN(Date.parse(data.from))) q = q.gte("created_at", new Date(data.from).toISOString());
    if (data.to && !Number.isNaN(Date.parse(data.to))) q = q.lt("created_at", new Date(Date.parse(data.to) + 86_400_000).toISOString());
    // FRD 3: an agent sees what is assigned to them, or to nobody.
    if (!can(role, "seeAllConversations")) q = q.or(`assigned_to.is.null,assigned_to.eq.${context.userId}`);
    const { data: convs, error } = await q;
    if (error) throw new Error("Could not load the inbox.");
    const list = convs ?? [];
    if (!list.length) return { rows: [], role };

    const ids = list.map((c) => c.id);
    const [{ data: leads }, { data: camps }, { data: msgs }, emails] = await Promise.all([
      supabaseAdmin.from("leads").select("id, first_name, last_name, phone_e164").in("id", [...new Set(list.map((c) => c.lead_id))]),
      supabaseAdmin.from("campaigns").select("id, name").eq("org_id", data.orgId),
      supabaseAdmin.from("messages").select("conversation_id, body, direction, created_at").in("conversation_id", ids).order("created_at", { ascending: false }).limit(1000),
      memberEmails(data.orgId),
    ]);
    const leadById = new Map((leads ?? []).map((l) => [l.id, l]));
    const campById = new Map((camps ?? []).map((c) => [c.id, c.name as string]));
    const lastMsg = new Map<string, { body: string; direction: "in" | "out" }>();
    for (const m of msgs ?? []) if (!lastMsg.has(m.conversation_id)) lastMsg.set(m.conversation_id, { body: m.body, direction: m.direction });
    const showPhone = can(role, "seeFullPhone");

    const rows: InboxRow[] = list.map((c) => {
      const l = leadById.get(c.lead_id);
      const last = lastMsg.get(c.id);
      const activity = [c.last_inbound_at, c.last_outbound_at, c.created_at].filter(Boolean).sort().at(-1)!;
      return {
        id: c.id,
        status: c.status,
        verdict: c.verdict,
        createdAt: c.created_at,
        lastActivityAt: activity,
        aiPaused: c.ai_paused,
        needsHumanReason: c.needs_human_reason,
        assignedTo: c.assigned_to,
        assignedEmail: c.assigned_to ? (emails.get(c.assigned_to) ?? null) : null,
        campaignId: c.campaign_id,
        campaignName: campById.get(c.campaign_id) ?? "?",
        leadName: l ? [l.first_name, l.last_name].filter(Boolean).join(" ") : "?",
        phone: l ? (showPhone ? l.phone_e164 : maskPhone(l.phone_e164)) : "",
        lastMessage: last?.body ?? null,
        lastDirection: last?.direction ?? null,
      };
    });
    rows.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    return { rows, role };
  });

// ── One conversation ────────────────────────────────────────────────────────

export type ConversationView = {
  id: string;
  status: ConversationStatus;
  verdict: string | null;
  aiPaused: boolean;
  assignedTo: string | null;
  assignedEmail: string | null;
  needsHumanReason: string | null;
  summary: string | null;
  answers: ScreeningAnswers;
  campaignVersion: number;
  createdAt: string;
  campaign: { id: string; name: string; brandName: string };
  questions: Array<{ id: string; prompt: string }>;
  lead: {
    name: string;
    phone: string;
    email: string | null;
    zip: string | null;
    state: string | null;
    tz: string | null;
    consentText: string;
    consentAt: string;
    consentUrl: string | null;
    source: string | null;
  };
  messages: Array<{ id: string; direction: "in" | "out"; body: string; author: string; authorEmail: string | null; status: string; kind: string | null; createdAt: string; sentAt: string | null }>;
  notes: Array<{ id: string; body: string; authorEmail: string | null; createdAt: string }>;
  members: Array<{ userId: string; email: string }>;
  me: { userId: string; role: Role };
  canAct: boolean;
  canOverrideQuietHours: boolean;
  leadInWindowNow: boolean;
  agentHasTexted: boolean;
};

async function loadAllowed(userId: string, org: string, conversationId: string) {
  const role = await requireCan(userId, org, "viewConversations");
  const { data: conv } = await supabaseAdmin
    .from("conversations")
    .select("id, org_id, status, verdict, ai_paused, assigned_to, needs_human_reason, summary, answers, campaign_id, campaign_version, lead_id, created_at")
    .eq("org_id", org)
    .eq("id", conversationId)
    .maybeSingle();
  if (!conv) throw new Error("That conversation was not found.");
  if (!can(role, "seeAllConversations") && conv.assigned_to && conv.assigned_to !== userId) {
    throw new Error("This conversation is assigned to someone else.");
  }
  return { role, conv };
}

export const getConversation = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, conversationId: z.string().uuid() }))
  .handler(async ({ context, data }): Promise<ConversationView> => {
    const { role, conv } = await loadAllowed(context.userId, data.orgId, data.conversationId);
    const [{ data: lead }, { data: camp }, { data: version }, { data: msgs }, { data: notes }, emails, { data: org }] = await Promise.all([
      supabaseAdmin.from("leads").select("*").eq("id", conv.lead_id).single(),
      supabaseAdmin.from("campaigns").select("id, name, brand_name").eq("id", conv.campaign_id).single(),
      supabaseAdmin.from("campaign_versions").select("questions").eq("campaign_id", conv.campaign_id).eq("version", conv.campaign_version).maybeSingle(),
      supabaseAdmin.from("messages").select("id, direction, body, author, author_user_id, status, kind, created_at, sent_at").eq("conversation_id", conv.id).order("created_at"),
      supabaseAdmin.from("conversation_notes").select("id, body, author_id, created_at").eq("conversation_id", conv.id).order("created_at"),
      memberEmails(data.orgId),
      supabaseAdmin.from("orgs").select("quiet_override_roles, timezone_default").eq("id", data.orgId).single(),
    ]);
    if (!lead || !camp) throw new Error("This conversation's lead or campaign is missing.");
    const showPhone = can(role, "seeFullPhone");
    const messages = (msgs ?? []).map((m) => ({
      id: m.id, direction: m.direction, body: m.body, author: m.author,
      authorEmail: m.author_user_id ? (emails.get(m.author_user_id) ?? null) : null,
      status: m.status, kind: m.kind, createdAt: m.created_at, sentAt: m.sent_at,
    }));
    return {
      id: conv.id,
      status: conv.status,
      verdict: conv.verdict,
      aiPaused: conv.ai_paused,
      assignedTo: conv.assigned_to,
      assignedEmail: conv.assigned_to ? (emails.get(conv.assigned_to) ?? null) : null,
      needsHumanReason: conv.needs_human_reason,
      summary: conv.summary,
      answers: (conv.answers ?? {}) as ScreeningAnswers,
      campaignVersion: conv.campaign_version,
      createdAt: conv.created_at,
      campaign: { id: camp.id, name: camp.name, brandName: camp.brand_name },
      questions: ((version?.questions ?? []) as ScreenerQuestion[]).map((q) => ({ id: q.id, prompt: q.prompt })),
      lead: {
        name: [lead.first_name, lead.last_name].filter(Boolean).join(" "),
        phone: showPhone ? lead.phone_e164 : maskPhone(lead.phone_e164),
        email: showPhone ? lead.email : null,
        zip: lead.zip,
        state: lead.state,
        tz: lead.tz,
        consentText: lead.consent_text,
        consentAt: lead.consent_at,
        consentUrl: lead.consent_url,
        source: lead.source,
      },
      messages,
      notes: (notes ?? []).map((n) => ({ id: n.id, body: n.body, authorEmail: n.author_id ? (emails.get(n.author_id) ?? null) : null, createdAt: n.created_at })),
      members: [...emails.entries()].map(([userId, email]) => ({ userId, email })),
      me: { userId: context.userId, role },
      canAct: can(role, "takeOver"),
      canOverrideQuietHours: ((org?.quiet_override_roles ?? []) as string[]).includes(role),
      leadInWindowNow: inWindowForZone(new Date(), lead.tz || org?.timezone_default || "America/New_York"),
      agentHasTexted: messages.some((m) => m.direction === "out" && m.author === "agent"),
    };
  });

// ── Actions (FR-U2, FRD 5.5) ────────────────────────────────────────────────

const convInput = z.object({ orgId, conversationId: z.string().uuid() });

async function act(userId: string, org: string, conversationId: string) {
  const { role, conv } = await loadAllowed(userId, org, conversationId);
  if (!can(role, "takeOver")) throw new Error("Your role can only read conversations.");
  return { role, conv };
}

export const takeOver = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(convInput)
  .handler(async ({ context, data }) => {
    const { conv } = await act(context.userId, data.orgId, data.conversationId);
    const after = { ai_paused: true, assigned_to: conv.assigned_to ?? context.userId };
    await supabaseAdmin.from("conversations").update(after).eq("id", conv.id);
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "convo.take_over", entity: "conversations", entityId: conv.id, before: { ai_paused: conv.ai_paused, assigned_to: conv.assigned_to }, after });
    return { ok: true };
  });

export const handBack = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(convInput)
  .handler(async ({ context, data }) => {
    const { conv } = await act(context.userId, data.orgId, data.conversationId);
    // Back to the AI. A conversation waiting for a person becomes active again.
    const after = { ai_paused: false, ...(conv.status === "needs_human" ? { status: "active", needs_human_reason: null } : {}) };
    await supabaseAdmin.from("conversations").update(after).eq("id", conv.id);
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "convo.hand_back", entity: "conversations", entityId: conv.id, before: { ai_paused: conv.ai_paused, status: conv.status }, after });
    return { ok: true };
  });

export const assignConversation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(convInput.extend({ assignTo: z.string().uuid().nullable() }))
  .handler(async ({ context, data }) => {
    const { role, conv } = await act(context.userId, data.orgId, data.conversationId);
    if (data.assignTo && data.assignTo !== context.userId && !can(role, "seeAllConversations")) {
      throw new Error("Agents can only assign conversations to themselves.");
    }
    if (data.assignTo) await requireMember(data.assignTo, data.orgId);
    await supabaseAdmin.from("conversations").update({ assigned_to: data.assignTo }).eq("id", conv.id);
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "convo.assign", entity: "conversations", entityId: conv.id, before: { assigned_to: conv.assigned_to }, after: { assigned_to: data.assignTo } });
    return { ok: true };
  });

export const OUTCOMES = ["qualified", "disqualified", "no_response", "needs_human", "active"] as const;

export const markOutcome = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(convInput.extend({ outcome: z.enum(OUTCOMES) }))
  .handler(async ({ context, data }) => {
    const { conv } = await act(context.userId, data.orgId, data.conversationId);
    if (conv.status === "opted_out") throw new Error("This lead opted out. Their conversation stays closed.");
    const after = { status: data.outcome, ...(data.outcome !== "needs_human" ? { needs_human_reason: null } : {}) };
    await supabaseAdmin.from("conversations").update(after).eq("id", conv.id);
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "convo.outcome", entity: "conversations", entityId: conv.id, before: { status: conv.status }, after });
    return { ok: true };
  });

export const addNote = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(convInput.extend({ body: z.string().trim().min(1, "Write something first.").max(4000) }))
  .handler(async ({ context, data }) => {
    const { conv } = await act(context.userId, data.orgId, data.conversationId);
    const { error } = await supabaseAdmin.from("conversation_notes").insert({ org_id: data.orgId, conversation_id: conv.id, author_id: context.userId, body: data.body });
    if (error) throw new Error("Could not save the note.");
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "convo.note", entity: "conversations", entityId: conv.id });
    return { ok: true };
  });

/**
 * FRD 5.5: an agent's own text. Only after Take over (so the AI and a person
 * never answer at once). Brand prefix always; the STOP line on the agent's
 * first text. Quiet hours apply unless the agent's role may override them
 * (FR-C3) and they chose to, with a warning in the page.
 */
export const sendAgentText = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(convInput.extend({ body: z.string().trim().min(1, "Write a message first.").max(MAX_SMS_CHARS), quietOverride: z.boolean().default(false) }))
  .handler(async ({ context, data }) => {
    const { role, conv } = await act(context.userId, data.orgId, data.conversationId);
    if (!conv.ai_paused) throw new Error("Take over the conversation first, so the AI doesn't answer at the same time.");
    if (conv.status === "opted_out") throw new Error("This lead opted out. No more texts can be sent.");
    const [{ data: lead }, { data: camp }, { data: org }, { count: agentTexts }] = await Promise.all([
      supabaseAdmin.from("leads").select("phone_e164").eq("id", conv.lead_id).single(),
      supabaseAdmin.from("campaigns").select("brand_name").eq("id", conv.campaign_id).single(),
      supabaseAdmin.from("orgs").select("quiet_override_roles").eq("id", data.orgId).single(),
      supabaseAdmin.from("messages").select("id", { count: "exact", head: true }).eq("conversation_id", conv.id).eq("direction", "out").eq("author", "agent"),
    ]);
    if (!lead || !camp) throw new Error("This conversation's lead or campaign is missing.");
    if (data.quietOverride && !((org?.quiet_override_roles ?? []) as string[]).includes(role)) {
      throw new Error("Your role may not send outside the 9am-8pm texting hours.");
    }
    const body = finalizeSmsBody(data.body, camp.brand_name, { stopLine: (agentTexts ?? 0) === 0 });
    if (body.length > MAX_SMS_CHARS) throw new Error(`Too long: ${body.length} of ${MAX_SMS_CHARS} characters with the brand name${(agentTexts ?? 0) === 0 ? " and STOP line" : ""}.`);
    const id = await queueText({
      orgId: data.orgId, conversationId: conv.id, to: lead.phone_e164, body, kind: "agent", author: "agent",
      authorUserId: context.userId, quietOverride: data.quietOverride,
    });
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "sms.agent", entity: "messages", entityId: id, after: { quiet_override: data.quietOverride } });
    waitUntil(runSendQueue({ limit: 5 }).catch((e) => console.error("[agent text] send failed:", (e as Error).message)));
    return { ok: true, body };
  });
