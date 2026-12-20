/**
 * Campaigns and their scripts (FR-S1 to FR-S4, FR-U3), phone numbers, and
 * the Test conversation panel (FR-S3). Role and org checked in every function.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { logAudit } from "@/lib/audit.server";
import { requireCan } from "@/lib/authz.server";
import { computeTurn } from "@/lib/convo/engine.server";
import { REJECTION_TEXT } from "@/lib/convo/reply-contract";
import { progressOf, scriptFromVersion } from "@/lib/convo/script";
import type { ScreenerQuestion } from "@/lib/screeners/types";
import type { ScreeningAnswers } from "@/lib/screening/core";
import { finalizeSmsBody, normalizeUsPhone } from "@/lib/sms/rules";
import { editorProblems, editorQuestionSchema, fromScreenerQuestion, isTimeZone, scriptChanged, toScreenerQuestion, type EditorQuestion } from "./question-editor";

const orgId = z.string().uuid();

export type CampaignListRow = {
  id: string;
  key: string;
  name: string;
  brandName: string;
  active: boolean;
  version: number;
  questions: number;
  conversations: number;
  qualified: number;
};

export const listCampaigns = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId }))
  .handler(async ({ context, data }): Promise<CampaignListRow[]> => {
    await requireCan(context.userId, data.orgId, "viewConversations");
    const [{ data: camps }, { data: versions }] = await Promise.all([
      supabaseAdmin.from("campaigns").select("id, key, name, brand_name, active, current_version").eq("org_id", data.orgId).order("created_at"),
      supabaseAdmin.from("campaign_versions").select("campaign_id, version, questions").eq("org_id", data.orgId),
    ]);
    // Counted by the database: fetching rows to count them stops at 1,000.
    const countOf = async (campaign: string, status?: string) => {
      let q = supabaseAdmin.from("conversations").select("id", { count: "exact", head: true }).eq("campaign_id", campaign);
      if (status) q = q.eq("status", status);
      return (await q).count ?? 0;
    };
    return Promise.all((camps ?? []).map(async (c) => {
      const [conversations, qualified] = await Promise.all([countOf(c.id), countOf(c.id, "qualified")]);
      const v = (versions ?? []).find((x) => x.campaign_id === c.id && x.version === c.current_version);
      return {
        id: c.id, key: c.key, name: c.name, brandName: c.brand_name, active: c.active, version: c.current_version,
        questions: Array.isArray(v?.questions) ? v.questions.length : 0,
        conversations,
        qualified,
      };
    }));
  });

export type CampaignForm = {
  id: string | null;
  key: string;
  name: string;
  brandName: string;
  phoneNumberId: string | null;
  tone: "friendly" | "professional";
  bookingUrl: string;
  openingText: string;
  passText: string;
  failText: string;
  nudge1Text: string;
  nudge2Text: string;
  handoffAgentIds: string[];
  timezoneDefault: string;
  active: boolean;
  /** M7: a public form page at /f/<key>. */
  formEnabled: boolean;
  questions: EditorQuestion[];
  faq: Array<{ q: string; a: string }>;
};

export type CampaignEditorData = {
  campaign: CampaignForm;
  version: number;
  conversationsOnVersion: number;
  numbers: Array<{ id: string; e164: string; active: boolean }>;
  members: Array<{ userId: string; email: string; role: string }>;
  canEdit: boolean;
};

const EMPTY: CampaignForm = {
  id: null, key: "", name: "", brandName: "", phoneNumberId: null, tone: "friendly", bookingUrl: "",
  openingText: "Hi {first_name}, thanks for your interest! Can I ask you a few quick questions to see if this is a fit?",
  passText: "Great news, you may be a fit! Pick a time for a quick call here: {booking_url}",
  failText: "Thanks so much for your answers. This one isn't a fit right now, but we appreciate your time.",
  nudge1Text: "Hi {first_name}, just checking in. Do you still have a minute for a couple of quick questions?",
  nudge2Text: "Hi {first_name}, one last check-in from us. Reply any time if you'd still like to continue.",
  handoffAgentIds: [], timezoneDefault: "", active: false, formEnabled: false, questions: [], faq: [],
};

export const getCampaignEditor = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, campaignId: z.string().uuid().nullable() }))
  .handler(async ({ context, data }): Promise<CampaignEditorData> => {
    const role = await requireCan(context.userId, data.orgId, "viewConversations");
    const [{ data: numbers }, { data: members }] = await Promise.all([
      supabaseAdmin.from("phone_numbers").select("id, e164, active").eq("org_id", data.orgId).order("created_at"),
      supabaseAdmin.from("members").select("user_id, email, role").eq("org_id", data.orgId).order("created_at"),
    ]);
    const common = {
      numbers: numbers ?? [],
      members: (members ?? []).filter((m) => m.role !== "viewer").map((m) => ({ userId: m.user_id, email: m.email ?? "?", role: m.role })),
      canEdit: role === "owner" || role === "manager",
    };
    if (!data.campaignId) return { campaign: EMPTY, version: 0, conversationsOnVersion: 0, ...common };

    const { data: c } = await supabaseAdmin.from("campaigns").select("*").eq("org_id", data.orgId).eq("id", data.campaignId).maybeSingle();
    if (!c) throw new Error("That campaign was not found.");
    const [{ data: v }, { count }] = await Promise.all([
      supabaseAdmin.from("campaign_versions").select("questions, faq").eq("campaign_id", c.id).eq("version", c.current_version).maybeSingle(),
      supabaseAdmin.from("conversations").select("id", { count: "exact", head: true }).eq("campaign_id", c.id).eq("campaign_version", c.current_version),
    ]);
    return {
      campaign: {
        id: c.id, key: c.key, name: c.name, brandName: c.brand_name, phoneNumberId: c.phone_number_id, tone: c.tone,
        bookingUrl: c.booking_url ?? "", openingText: c.opening_text, passText: c.pass_text, failText: c.fail_text,
        nudge1Text: c.nudge_1_text, nudge2Text: c.nudge_2_text, handoffAgentIds: c.handoff_agent_ids ?? [],
        timezoneDefault: c.timezone_default ?? "", active: c.active, formEnabled: c.form_enabled,
        questions: ((v?.questions ?? []) as ScreenerQuestion[]).map(fromScreenerQuestion),
        faq: Array.isArray(v?.faq) ? (v!.faq as Array<{ q: string; a: string }>) : [],
      },
      version: c.current_version,
      conversationsOnVersion: count ?? 0,
      ...common,
    };
  });

const formSchema = z.object({
  orgId,
  campaign: z.object({
    id: z.string().uuid().nullable(),
    key: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/, "Key: 2-63 lower-case letters, numbers, _ or -, e.g. website-enquiries."),
    name: z.string().trim().min(2, "Give the campaign a name.").max(120),
    brandName: z.string().trim().min(2, "The brand name starts every text, so it is required.").max(40, "Brand name: 40 characters at most (it starts every text)."),
    phoneNumberId: z.string().uuid().nullable(),
    tone: z.enum(["friendly", "professional"]),
    bookingUrl: z.string().trim().max(500).refine((u) => u === "" || /^https:\/\/[^\s]+$/.test(u), "Booking link must start with https://"),
    openingText: z.string().trim().max(400),
    passText: z.string().trim().max(400),
    failText: z.string().trim().max(400),
    nudge1Text: z.string().trim().max(400),
    nudge2Text: z.string().trim().max(400),
    handoffAgentIds: z.array(z.string().uuid()).max(20),
    timezoneDefault: z.string().trim().refine((t) => t === "" || isTimeZone(t), "Not a time zone (e.g. America/Chicago)."),
    active: z.boolean(),
    formEnabled: z.boolean(),
    questions: z.array(editorQuestionSchema).max(20, "20 questions at most."),
    faq: z.array(z.object({ q: z.string().trim().min(1, "An FAQ question is empty.").max(300), a: z.string().trim().min(1, "An FAQ answer is empty.").max(600) })).max(30),
  }),
});

/** Long texts are checked as they'd actually be sent (brand prefix + STOP line on the opening). */
function textProblems(c: z.infer<typeof formSchema>["campaign"]): string[] {
  const p: string[] = [];
  const sample = (t: string) => t.replace(/\{\s*first_name\s*\}/gi, "Alexandra").replace(/\{\s*brand\s*\}/gi, c.brandName).replace(/\{\s*booking_url\s*\}/gi, c.bookingUrl || "");
  const check = (label: string, t: string, stopLine: boolean) => {
    if (!t) return;
    const n = finalizeSmsBody(sample(t), c.brandName, { stopLine }).length;
    if (n > 320) p.push(`${label} would be ${n} characters once sent (320 at most).`);
  };
  check("The opening text", c.openingText, true);
  check("The qualified text", c.passText, false);
  check("The not-a-fit text", c.failText, false);
  check("The first nudge", c.nudge1Text, false);
  check("The last nudge", c.nudge2Text, false);
  if (c.passText.includes("{booking_url}") && !c.bookingUrl) p.push("The qualified text uses {booking_url}, but there is no booking link.");
  if (c.active && c.questions.length === 0) p.push("Add at least one question before turning the campaign on.");
  if (c.active && !c.openingText) p.push("Write an opening text before turning the campaign on.");
  return p;
}

/** A key clash: within this organisation, or (form on) with another organisation's public form. */
function keyTakenMessage(error: { code?: string; message?: string }, key: string): string {
  if (error.code !== "23505") return "Could not save the campaign.";
  return error.message?.includes("campaigns_form_key")
    ? `Another business already has a public form with the key "${key}". Choose a different key to turn the form on.`
    : `The key "${key}" is already used by another campaign.`;
}

export const saveCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(formSchema)
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageCampaigns");
    const c = data.campaign;
    const problems = [...editorProblems(c.questions), ...textProblems(c)];
    if (problems.length) return { ok: false as const, problems };
    if (c.phoneNumberId) {
      const { data: pn } = await supabaseAdmin.from("phone_numbers").select("id").eq("org_id", data.orgId).eq("id", c.phoneNumberId).maybeSingle();
      if (!pn) return { ok: false as const, problems: ["That sending number isn't one of this organisation's."] };
    }
    if (c.handoffAgentIds.length) {
      const { data: m } = await supabaseAdmin.from("members").select("user_id").eq("org_id", data.orgId).in("user_id", c.handoffAgentIds);
      if ((m ?? []).length !== new Set(c.handoffAgentIds).size) return { ok: false as const, problems: ["A hand-off person isn't in this organisation."] };
    }

    const row = {
      key: c.key, name: c.name, brand_name: c.brandName, phone_number_id: c.phoneNumberId, tone: c.tone,
      booking_url: c.bookingUrl || null, opening_text: c.openingText, pass_text: c.passText, fail_text: c.failText,
      nudge_1_text: c.nudge1Text, nudge_2_text: c.nudge2Text, handoff_agent_ids: c.handoffAgentIds,
      timezone_default: c.timezoneDefault || null, active: c.active, form_enabled: c.formEnabled,
    };
    const script = { questions: c.questions.map(toScreenerQuestion), faq: c.faq, rules: { reviewAt: 5, failAt: 25 } };

    if (!c.id) {
      const { data: made, error } = await supabaseAdmin.from("campaigns").insert({ org_id: data.orgId, ...row, current_version: 1 }).select("id").single();
      if (error) return { ok: false as const, problems: [keyTakenMessage(error, c.key)] };
      await supabaseAdmin.from("campaign_versions").insert({ org_id: data.orgId, campaign_id: made.id, version: 1, ...script });
      await logAudit({ orgId: data.orgId, actorId: context.userId, action: "campaign.create", entity: "campaigns", entityId: made.id, after: { ...row, questions: c.questions.length, faq: c.faq.length } });
      return { ok: true as const, id: made.id as string, version: 1, newVersion: false };
    }

    const { data: before } = await supabaseAdmin.from("campaigns").select("*").eq("org_id", data.orgId).eq("id", c.id).maybeSingle();
    if (!before) return { ok: false as const, problems: ["That campaign was not found."] };
    const { data: current } = await supabaseAdmin.from("campaign_versions").select("questions, faq, rules").eq("campaign_id", c.id).eq("version", before.current_version).maybeSingle();

    // FR-S4: a script change on a campaign already in use becomes a new version;
    // conversations keep the version they started with.
    let version = before.current_version as number;
    let newVersion = false;
    if (!current || scriptChanged(current, script)) {
      const { count } = await supabaseAdmin.from("conversations").select("id", { count: "exact", head: true }).eq("campaign_id", c.id).eq("campaign_version", version);
      if (current && (count ?? 0) > 0) {
        version += 1;
        newVersion = true;
        const { error } = await supabaseAdmin.from("campaign_versions").insert({ org_id: data.orgId, campaign_id: c.id, version, ...script });
        if (error) return { ok: false as const, problems: ["Could not save the new version."] };
      } else {
        await supabaseAdmin.from("campaign_versions").upsert({ org_id: data.orgId, campaign_id: c.id, version, ...script }, { onConflict: "campaign_id,version" });
      }
    }
    const { error } = await supabaseAdmin.from("campaigns").update({ ...row, current_version: version }).eq("id", c.id).eq("org_id", data.orgId);
    if (error) return { ok: false as const, problems: [keyTakenMessage(error, c.key)] };
    const changed = Object.fromEntries(Object.entries(row).filter(([k, v]) => JSON.stringify(before[k]) !== JSON.stringify(v)));
    await logAudit({
      orgId: data.orgId, actorId: context.userId, action: "campaign.update", entity: "campaigns", entityId: c.id,
      before: Object.fromEntries(Object.keys(changed).map((k) => [k, before[k]])),
      after: { ...changed, ...(newVersion ? { version } : {}) },
    });
    return { ok: true as const, id: c.id, version, newVersion };
  });

// ── Phone numbers (owner) ───────────────────────────────────────────────────

export const listNumbers = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "viewConversations");
    const { data: rows } = await supabaseAdmin.from("phone_numbers").select("id, e164, telnyx_messaging_profile_id, active, created_at").eq("org_id", data.orgId).order("created_at");
    return rows ?? [];
  });

export const addNumber = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, phone: z.string().trim().min(10), messagingProfileId: z.string().trim().max(100).optional() }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageNumbers");
    const e164 = normalizeUsPhone(data.phone);
    if (!e164) throw new Error("Enter a valid US phone number.");
    const { data: row, error } = await supabaseAdmin
      .from("phone_numbers")
      .insert({ org_id: data.orgId, e164, telnyx_messaging_profile_id: data.messagingProfileId || null })
      .select("id")
      .single();
    if (error) throw new Error(error.code === "23505" ? "That number is already added." : "Could not add the number.");
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "number.add", entity: "phone_numbers", entityId: row.id, after: { e164 } });
    return { ok: true };
  });

export const setNumberActive = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, numberId: z.string().uuid(), active: z.boolean() }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageNumbers");
    await supabaseAdmin.from("phone_numbers").update({ active: data.active }).eq("org_id", data.orgId).eq("id", data.numberId);
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "number.active", entity: "phone_numbers", entityId: data.numberId, after: { active: data.active } });
    return { ok: true };
  });

// ── Test conversation (FR-S3) ───────────────────────────────────────────────

export type TestTurnResult =
  | { kind: "needs_human"; why: string }
  | {
      kind: "planned";
      texts: string[];
      answers: ScreeningAnswers;
      status: string;
      verdict: string | null;
      rejected: string | null;
      dropped: string[];
      nextQuestion: string | null;
      reason: string;
    };

/**
 * A manager types as the lead and sees what the AI would answer, with the
 * DRAFT script on screen (saved or not). The same turn logic real leads get
 * (computeTurn), but nothing is stored, queued or sent. The AI call itself is
 * real, so it is logged and counts towards the AI spend cap.
 */
export const testTurn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    z.object({
      orgId,
      campaign: formSchema.shape.campaign,
      answers: z.record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()])),
      history: z.array(z.object({ direction: z.enum(["in", "out"]), body: z.string().max(2000) })).max(40),
    }),
  )
  .handler(async ({ context, data }): Promise<TestTurnResult> => {
    await requireCan(context.userId, data.orgId, "manageCampaigns");
    const problems = editorProblems(data.campaign.questions);
    if (problems.length) return { kind: "needs_human", why: `Fix the questions first: ${problems[0]}` };
    const { data: org } = await supabaseAdmin.from("orgs").select("ai_model, ai_fallback_model").eq("id", data.orgId).single();
    const script = scriptFromVersion({ questions: data.campaign.questions.map(toScreenerQuestion), faq: data.campaign.faq, rules: {} });
    const answers: ScreeningAnswers = data.answers;
    const turn = await computeTurn({
      orgId: data.orgId,
      conversationId: null,
      script,
      campaign: {
        brandName: data.campaign.brandName || "Your brand", tone: data.campaign.tone, bookingUrl: data.campaign.bookingUrl || null,
        passText: data.campaign.passText, failText: data.campaign.failText,
      },
      ai: { model: org?.ai_model ?? null, fallback: org?.ai_fallback_model ?? null },
      answers,
      history: data.history,
      now: new Date(),
    });
    if (turn.kind === "needs_human") return turn;
    const after = progressOf(script, turn.plan.answers);
    return {
      kind: "planned",
      texts: turn.plan.send.map((t) => finalizeSmsBody(t.body, data.campaign.brandName || "Your brand", { stopLine: false })),
      answers: turn.plan.answers,
      status: turn.plan.status,
      verdict: turn.plan.verdict,
      rejected: turn.validated.ok ? null : REJECTION_TEXT[turn.validated.why] + (turn.validated.detail ? ` (${turn.validated.detail})` : ""),
      dropped: turn.validated.ok ? turn.validated.dropped : [],
      nextQuestion: after.state === "collecting" ? after.nextQuestion.prompt : null,
      reason: turn.validated.ok ? turn.validated.reply.reason : "",
    };
  });
