/**
 * One conversation turn, after a lead's reply (FRD 5.2, 5.3):
 *
 *   load the conversation, script and thread → checks (take-over, status,
 *   AI configured, spend cap: FAIL SAFE to a person) → AI (structured JSON)
 *   → validate (reply-contract.ts: drop, don't repair) → planTurn (code
 *   decides qualification) → save + queue texts → hand-off summary + notify.
 *
 * Texts are only queued here; the worker sends them and re-checks every rule
 * (quiet hours, opt-out, take-over) at send time.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { aiConfigured, callAi } from "@/lib/ai/ai.server";
import { checkAiBudget } from "@/lib/ai/budget.server";
import { logAudit } from "@/lib/audit.server";
import type { ScreeningAnswers } from "@/lib/screening/core";
import { finalizeSmsBody } from "@/lib/sms/rules";
import { queueText } from "@/lib/sms/queue-text.server";
import { buildSummaryPrompt, buildTurnPrompt, fallbackSummary, type HistoryItem } from "./prompt";
import { REJECTION_TEXT, REPLY_JSON_SCHEMA, validateAiReply, type Validated } from "./reply-contract";
import { planTurn, progressOf, scriptFromVersion, type Plan, type Script } from "./script";

export type TurnResult =
  | { done: "skipped"; why: string }
  | { done: "needs_human"; why: string }
  | { done: "planned"; plan: Plan };

type Loaded = {
  conv: { id: string; org_id: string; status: string; ai_paused: boolean; answers: ScreeningAnswers; turn_version: number; assigned_to: string | null; lead_id: string; campaign_id: string; campaign_version: number };
  lead: { first_name: string; last_name: string | null; phone_e164: string; tz: string | null };
  campaign: { brand_name: string; tone: "friendly" | "professional"; booking_url: string | null; pass_text: string; fail_text: string; handoff_agent_ids: string[] };
  org: { ai_model: string | null; ai_fallback_model: string | null };
  script: Script;
  history: HistoryItem[];
};

async function load(conversationId: string): Promise<Loaded | null> {
  const { data: conv } = await supabaseAdmin
    .from("conversations")
    .select("id, org_id, status, ai_paused, answers, turn_version, assigned_to, lead_id, campaign_id, campaign_version")
    .eq("id", conversationId)
    .maybeSingle();
  if (!conv) return null;
  const [{ data: lead }, { data: campaign }, { data: version }, { data: org }, { data: msgs }] = await Promise.all([
    supabaseAdmin.from("leads").select("first_name, last_name, phone_e164, tz").eq("id", conv.lead_id).single(),
    supabaseAdmin.from("campaigns").select("brand_name, tone, booking_url, pass_text, fail_text, handoff_agent_ids").eq("id", conv.campaign_id).single(),
    supabaseAdmin.from("campaign_versions").select("questions, faq, rules").eq("campaign_id", conv.campaign_id).eq("version", conv.campaign_version).maybeSingle(),
    supabaseAdmin.from("orgs").select("ai_model, ai_fallback_model").eq("id", conv.org_id).single(),
    supabaseAdmin
      .from("messages")
      .select("direction, body, status")
      .eq("conversation_id", conversationId)
      .not("status", "in", "(cancelled,refused,failed)")
      .order("created_at", { ascending: true }),
  ]);
  if (!lead || !campaign || !org) return null;
  return {
    conv: { ...conv, answers: (conv.answers ?? {}) as ScreeningAnswers },
    lead,
    campaign,
    org,
    script: scriptFromVersion(version ?? { questions: [], faq: [], rules: {} }),
    history: (msgs ?? []).map((m) => ({ direction: m.direction as "in" | "out", body: m.body })),
  };
}

async function toHuman(l: Loaded, why: string, kind: "needs_human" | "escalated" = "needs_human"): Promise<TurnResult> {
  await supabaseAdmin
    .from("conversations")
    .update({ status: "needs_human", needs_human_reason: why, turn_version: l.conv.turn_version + 1 })
    .eq("id", l.conv.id)
    .in("status", ["active", "no_response"]);
  await notify(l, kind, `${l.lead.first_name} needs a person: ${why}`);
  await logAudit({ orgId: l.conv.org_id, actorId: null, action: "convo.needs_human", entity: "conversations", entityId: l.conv.id, after: { reason: why } });
  return { done: "needs_human", why };
}

async function notify(l: Loaded, kind: "qualified" | "review" | "needs_human" | "escalated", body: string) {
  const agents = l.conv.assigned_to ? [l.conv.assigned_to] : l.campaign.handoff_agent_ids?.length ? l.campaign.handoff_agent_ids : [null];
  await supabaseAdmin
    .from("notifications")
    .insert(agents.map((user_id) => ({ org_id: l.conv.org_id, user_id, conversation_id: l.conv.id, kind, body: body.slice(0, 2000) })));
}

export type TurnInput = {
  orgId: string;
  conversationId: string | null;
  script: Script;
  campaign: { brandName: string; tone: "friendly" | "professional"; bookingUrl: string | null; passText: string; failText: string };
  ai: { model: string | null; fallback: string | null };
  answers: ScreeningAnswers;
  history: HistoryItem[];
  now: Date;
};
export type TurnOutput =
  | { kind: "needs_human"; why: string }
  | { kind: "planned"; plan: Plan; validated: Validated; rawReply: string };

/**
 * The thinking half of a turn, with no database writes and nothing sent:
 * AI set up? spend cap (FAIL SAFE)? → AI → validate → plan. Real
 * conversations (runTurn) and the Test conversation panel (FR-S3) both use it,
 * so the panel shows exactly what a lead would get.
 */
export async function computeTurn(t: TurnInput): Promise<TurnOutput> {
  if (!aiConfigured()) return { kind: "needs_human", why: "AI is not set up (AI_BASE_URL / AI_API_KEY / AI_MODEL)" };
  // FR-A3: over the cap, or unable to check → a person, and no AI call.
  const budget = await checkAiBudget(t.orgId, t.now);
  if (!budget.allowed) return { kind: "needs_human", why: budget.reason };

  const before = progressOf(t.script, t.answers, t.now);
  const ai = await callAi({
    orgId: t.orgId,
    conversationId: t.conversationId,
    task: t.conversationId ? "reply" : "test_panel",
    schema: REPLY_JSON_SCHEMA as unknown as Record<string, unknown>,
    schemaName: "sms_reply",
    modelOverride: t.ai.model,
    fallbackOverride: t.ai.fallback,
    messages: buildTurnPrompt({
      script: t.script,
      brandName: t.campaign.brandName,
      tone: t.campaign.tone,
      answers: t.answers,
      nextQuestion: before.state === "collecting" ? before.nextQuestion : null,
      history: t.history,
    }),
  });
  if (!ai.ok) return { kind: "needs_human", why: `AI unavailable: ${ai.error.slice(0, 200)}` };

  const validated = validateAiReply(ai.content, {
    questions: t.script.questions,
    faq: t.script.faq,
    bookingUrl: t.campaign.bookingUrl,
    brandName: t.campaign.brandName,
    firstText: false,
  });
  const plan = planTurn({
    script: t.script,
    answersSoFar: t.answers,
    validated,
    texts: { passText: t.campaign.passText, failText: t.campaign.failText, bookingUrl: t.campaign.bookingUrl },
    asOf: t.now,
  });
  return { kind: "planned", plan, validated, rawReply: ai.content };
}

/** Run one turn. `attempt` guards the optimistic-lock retry. */
export async function runTurn(conversationId: string, opts: { now?: Date; attempt?: number } = {}): Promise<TurnResult> {
  const now = opts.now ?? new Date();
  const l = await load(conversationId);
  if (!l) return { done: "skipped", why: "conversation not found" };
  if (l.conv.ai_paused) return { done: "skipped", why: "a person has taken over" };
  if (l.conv.status !== "active" && l.conv.status !== "no_response") return { done: "skipped", why: `conversation is ${l.conv.status}` };
  if (l.history.at(-1)?.direction !== "in") return { done: "skipped", why: "no new reply to answer" };

  const turn = await computeTurn({
    orgId: l.conv.org_id,
    conversationId: l.conv.id,
    script: l.script,
    campaign: {
      brandName: l.campaign.brand_name, tone: l.campaign.tone, bookingUrl: l.campaign.booking_url,
      passText: l.campaign.pass_text, failText: l.campaign.fail_text,
    },
    ai: { model: l.org.ai_model, fallback: l.org.ai_fallback_model },
    answers: l.conv.answers,
    history: l.history,
    now,
  });
  if (turn.kind === "needs_human") return toHuman(l, turn.why);
  const { plan, validated } = turn;
  if (!validated.ok) {
    await logAudit({ orgId: l.conv.org_id, actorId: null, action: "ai.reject", entity: "conversations", entityId: l.conv.id, after: { why: validated.why, detail: validated.detail ?? null } });
  }

  // Save, only if nobody else changed the conversation meanwhile.
  const { data: saved } = await supabaseAdmin
    .from("conversations")
    .update({
      status: plan.status,
      answers: plan.answers,
      verdict: plan.verdict,
      needs_human_reason: plan.needsHumanReason,
      ...(plan.handoff ? { handed_off_at: now.toISOString() } : {}),
      turn_version: l.conv.turn_version + 1,
    })
    .eq("id", l.conv.id)
    .eq("turn_version", l.conv.turn_version)
    .eq("ai_paused", false)
    .select("id");
  if (!saved?.length) {
    if ((opts.attempt ?? 0) < 2) return runTurn(conversationId, { ...opts, attempt: (opts.attempt ?? 0) + 1 });
    return { done: "skipped", why: "conversation kept changing; left for the next reply" };
  }

  for (const t of plan.send) {
    await queueText({
      orgId: l.conv.org_id,
      conversationId: l.conv.id,
      to: l.lead.phone_e164,
      body: finalizeSmsBody(t.body, l.campaign.brand_name, { stopLine: false }),
      kind: t.kind,
      author: t.author,
    });
  }
  await logAudit({
    orgId: l.conv.org_id, actorId: null, action: validated.ok ? "ai.reply" : "ai.reply_dropped", entity: "conversations", entityId: l.conv.id,
    after: { status: plan.status, verdict: plan.verdict, answers: Object.keys(plan.answers), dropped: validated.ok ? validated.dropped : [], why: validated.ok ? null : REJECTION_TEXT[validated.why] },
  });

  if (plan.status === "needs_human" && !plan.handoff) {
    await notify(l, "needs_human", `${l.lead.first_name} needs a person: ${plan.needsHumanReason}`);
  }
  if (plan.handoff) await handOff(l, plan, now);
  return { done: "planned", plan };
}

/** FR-A7 + FRD 5.3: the AI summary for staff, then notify. A failed summary never blocks the hand-off. */
async function handOff(l: Loaded, plan: Plan, now: Date) {
  const name = [l.lead.first_name, l.lead.last_name].filter(Boolean).join(" ");
  const verdict = plan.handoff === "qualified" ? "qualified" : plan.handoff === "review" ? "needs review" : "escalated";
  let summary = fallbackSummary({ script: l.script, leadName: name, answers: plan.answers, verdict });
  const budget = await checkAiBudget(l.conv.org_id, now);
  if (budget.allowed) {
    const ai = await callAi({
      orgId: l.conv.org_id,
      conversationId: l.conv.id,
      task: "summary",
      schema: { type: "object", additionalProperties: false, required: ["summary"], properties: { summary: { type: "string" } } },
      schemaName: "handoff_summary",
      modelOverride: l.org.ai_model,
      fallbackOverride: l.org.ai_fallback_model,
      messages: buildSummaryPrompt({ script: l.script, leadName: name, answers: plan.answers, verdict, history: l.history, timeZone: l.lead.tz ?? "unknown" }),
    });
    if (ai.ok) {
      try {
        const s = String((JSON.parse(ai.content.replace(/^```(?:json)?|```$/g, "").trim()) as { summary?: unknown }).summary ?? "").trim();
        if (s) summary = s.slice(0, 1500);
      } catch {
        /* keep the fallback */
      }
    }
  }
  await supabaseAdmin.from("conversations").update({ summary }).eq("id", l.conv.id);
  const kind = plan.handoff === "qualified" ? "qualified" : plan.handoff === "review" ? "review" : "escalated";
  await notify(l, kind, summary);
  await logAudit({ orgId: l.conv.org_id, actorId: null, action: "convo.handoff", entity: "conversations", entityId: l.conv.id, after: { kind, verdict: plan.verdict } });
}
