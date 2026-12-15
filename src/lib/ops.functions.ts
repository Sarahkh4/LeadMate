/**
 * M6 screens: dashboard (FR-U4), CSV upload (FR-L4) and export, audit log
 * (FR-C5), opt-outs, alerts (FRD 5.3) and settings (FR-U5). Role and org are
 * checked in every function; every change is audited.
 */
import { createServerFn } from "@tanstack/react-start";
import { waitUntil } from "@vercel/functions";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { monthStart } from "./ai/budget.server";
import { logAudit } from "./audit.server";
import { requireCan } from "./authz.server";
import { isTimeZone } from "./campaigns/question-editor";
import { toCsv, toLeadInput } from "./leads/csv";
import { intakeLead, loadIntakeCampaign } from "./leads/intake.server";
import { phoneForLog } from "./mask";
import { ROLES, type Role } from "./roles";
import { normalizeUsPhone } from "./sms/rules";
import { runSendQueue } from "./sms/worker.server";

const orgId = z.string().uuid();
const id = z.string().uuid();
const instant = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "Not a date.");

async function emailsOf(org: string): Promise<Map<string, string>> {
  const { data } = await supabaseAdmin.from("members").select("user_id, email").eq("org_id", org);
  return new Map((data ?? []).map((m) => [m.user_id as string, (m.email as string) ?? "?"]));
}

// ── Dashboard ───────────────────────────────────────────────────────────────

export type StatsRow = {
  campaignId: string | null; name: string; leadsIn: number; refused: number; texted: number; medianS: number | null; p90S: number | null;
  replied: number; qualified: number; handedOff: number; optedOut: number; aiCostCents: number;
};

export const getDashboard = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, from: instant, to: instant }))
  .handler(async ({ context, data }): Promise<{ total: StatsRow; campaigns: StatsRow[] }> => {
    await requireCan(context.userId, data.orgId, "viewDashboard");
    const [{ data: rows, error }, { data: camps }] = await Promise.all([
      supabaseAdmin.rpc("dashboard_stats", { p_org: data.orgId, p_from: data.from, p_to: data.to }),
      supabaseAdmin.from("campaigns").select("id, name").eq("org_id", data.orgId),
    ]);
    if (error) throw new Error("Could not load the dashboard.");
    const names = new Map((camps ?? []).map((c) => [c.id as string, c.name as string]));
    const num = (v: unknown) => (v == null ? null : Number(v));
    const all: StatsRow[] = ((rows ?? []) as Record<string, unknown>[]).map((r) => ({
      campaignId: r.campaign_id as string | null, name: r.campaign_id ? (names.get(r.campaign_id as string) ?? "?") : "All campaigns",
      leadsIn: Number(r.leads_in), refused: Number(r.refused), texted: Number(r.texted), medianS: num(r.first_text_median_s), p90S: num(r.first_text_p90_s),
      replied: Number(r.replied), qualified: Number(r.qualified), handedOff: Number(r.handed_off), optedOut: Number(r.opted_out), aiCostCents: Number(r.ai_cost_cents),
    }));
    return { total: all.find((r) => r.campaignId === null)!, campaigns: all.filter((r) => r.campaignId).sort((a, b) => b.leadsIn - a.leadsIn || a.name.localeCompare(b.name)) };
  });

// ── CSV upload and export ───────────────────────────────────────────────────

async function campaignFor(org: string, campaignId: string) {
  const { data } = await supabaseAdmin.from("campaigns").select("key").eq("org_id", org).eq("id", campaignId).maybeSingle();
  const campaign = data && (await loadIntakeCampaign(org, data.key));
  if (!data || !campaign) throw new Error("That campaign was not found.");
  return { key: data.key as string, campaign };
}

/** What the preview needs to know: the campaign's rules, and which of these numbers are opted out or already in a conversation. */
export const checkImport = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, campaignId: id, phones: z.array(z.string().regex(/^\+1\d{10}$/)).max(200) }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "importExport");
    const { key, campaign } = await campaignFor(data.orgId, data.campaignId);
    const [s, e] = data.phones.length
      ? await Promise.all([
          supabaseAdmin.from("suppressions").select("phone_e164").eq("org_id", data.orgId).in("phone_e164", data.phones),
          supabaseAdmin
            .from("conversations")
            .select("id, leads!conversations_lead_id_org_id_fkey!inner(phone_e164)")
            .eq("org_id", data.orgId).eq("campaign_id", data.campaignId)
            .gt("created_at", new Date(Date.now() - 30 * 86_400_000).toISOString())
            .in("leads.phone_e164", data.phones),
        ])
      : [{ data: [], error: null }, { data: [], error: null }];
    if (s.error || e.error) throw new Error("Could not check the numbers. Please try again.");
    return {
      campaign: { key, brandName: campaign.brand_name, openingText: campaign.opening_text, zone: campaign.zone, active: campaign.active },
      suppressed: (s.data ?? []).map((r) => r.phone_e164 as string),
      existing: ((e.data ?? []) as unknown as Array<{ leads: { phone_e164: string } }>).map((r) => r.leads.phone_e164),
    };
  });

export type ImportResult = { line: number; status: "queued" | "refused" | "duplicate" | "invalid" | "error"; reason: string };

/** Import a batch. Every rule is applied again here, by the same code as the webhook: the preview is only a preview. */
export const importLeads = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, campaignId: id, leads: z.array(z.object({ line: z.number().int(), values: z.record(z.string().max(5000)) })).min(1).max(50) }))
  .handler(async ({ context, data }): Promise<ImportResult[]> => {
    await requireCan(context.userId, data.orgId, "importExport");
    const { key, campaign } = await campaignFor(data.orgId, data.campaignId);
    const one = async (lead: (typeof data.leads)[number]): Promise<ImportResult> => {
      const p = toLeadInput(lead, key);
      if (!p.ok) return { line: lead.line, status: "invalid", reason: p.reason };
      try {
        const r = await intakeLead(data.orgId, p.input, campaign);
        if (r.http !== 200) return { line: lead.line, status: "invalid", reason: r.error };
        return { line: lead.line, status: r.status, reason: r.status === "refused" ? r.reason : "" };
      } catch (err) {
        console.error("[import] row failed:", (err as Error).message);
        return { line: lead.line, status: "error", reason: "Not saved. Upload the file again: rows already in are skipped." };
      }
    };
    // Ten at a time, but a phone that repeats in the file waits its turn: the
    // FIRST row is the one that counts, as the preview said.
    const seen = new Set<string>();
    const repeats: typeof data.leads = [];
    const firsts = data.leads.filter((l) => {
      const phone = normalizeUsPhone(l.values.phone);
      if (!phone || !seen.has(phone)) return phone ? !!seen.add(phone) : true;
      repeats.push(l);
      return false;
    });
    const results: ImportResult[] = [];
    for (let i = 0; i < firsts.length; i += 10) results.push(...(await Promise.all(firsts.slice(i, i + 10).map(one))));
    for (const l of repeats) results.push(await one(l));
    const queued = results.filter((r) => r.status === "queued").length;
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "leads.import", entity: "campaigns", entityId: data.campaignId, after: { rows: results.length, queued } });
    if (queued) waitUntil(runSendQueue({ limit: 50 }).catch((e) => console.error("[import] send failed:", (e as Error).message)));
    return results;
  });

export const exportConversations = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, campaignId: id.optional(), status: z.string().max(20).optional(), from: instant.optional(), to: instant.optional() }))
  .handler(async ({ context, data }): Promise<{ csv: string; rows: number }> => {
    await requireCan(context.userId, data.orgId, "importExport");
    type Row = {
      created_at: string; status: string; verdict: string | null; answers: Record<string, unknown> | null; summary: string | null;
      leads: { first_name: string; last_name: string | null; phone_e164: string; email: string | null; zip: string | null; state: string | null; source: string | null; consent_text: string; consent_at: string };
      campaigns: { name: string };
    };
    const rows: Row[] = [];
    for (let at = 0; ; at += 1000) {
      let q = supabaseAdmin
        .from("conversations")
        .select("id, created_at, status, verdict, answers, summary, leads!conversations_lead_id_org_id_fkey!inner(first_name, last_name, phone_e164, email, zip, state, source, consent_text, consent_at), campaigns!conversations_campaign_id_org_id_fkey!inner(name)")
        .eq("org_id", data.orgId).order("created_at").order("id").range(at, at + 999);
      if (data.campaignId) q = q.eq("campaign_id", data.campaignId);
      if (data.status) q = q.eq("status", data.status);
      if (data.from) q = q.gte("created_at", data.from);
      if (data.to) q = q.lt("created_at", data.to);
      const { data: page, error } = await q;
      if (error) throw new Error("Could not export. Please try again.");
      rows.push(...((page ?? []) as unknown as Row[]));
      if ((page ?? []).length < 1000) break;
    }
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "leads.export", entity: "conversations", after: { rows: rows.length } });
    const csv = toCsv([
      ["Started", "Campaign", "First name", "Last name", "Phone", "Email", "ZIP", "State", "Source", "Status", "Result", "Answers", "Summary", "Consent text", "Consent at"],
      ...rows.map((r) => [
        r.created_at, r.campaigns.name, r.leads.first_name, r.leads.last_name, r.leads.phone_e164, r.leads.email, r.leads.zip, r.leads.state, r.leads.source, r.status, r.verdict,
        Object.entries(r.answers ?? {}).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`).join("; "), r.summary, r.leads.consent_text, r.leads.consent_at,
      ]),
    ]);
    return { csv, rows: rows.length };
  });

// ── Audit log ───────────────────────────────────────────────────────────────

export type AuditRow = { id: string; at: string; who: string; action: string; entity: string; entityId: string | null; before: string | null; after: string | null };

export const listAudit = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, group: z.string().regex(/^[a-z_]+$/).optional(), peopleOnly: z.boolean().default(false), before: instant.optional() }))
  .handler(async ({ context, data }): Promise<AuditRow[]> => {
    await requireCan(context.userId, data.orgId, "viewAudit");
    let q = supabaseAdmin.from("audit_log").select("id, created_at, actor_id, action, entity, entity_id, before, after").eq("org_id", data.orgId).order("created_at", { ascending: false }).limit(100);
    if (data.group) q = q.like("action", `${data.group.replace(/_/g, "\\_")}.%`);
    if (data.peopleOnly) q = q.not("actor_id", "is", null);
    if (data.before) q = q.lt("created_at", data.before);
    const [{ data: rows, error }, emails] = await Promise.all([q, emailsOf(data.orgId)]);
    if (error) throw new Error("Could not load the audit log.");
    const text = (v: unknown) => (v == null ? null : JSON.stringify(v));
    return (rows ?? []).map((r) => ({
      id: r.id, at: r.created_at, who: r.actor_id ? (emails.get(r.actor_id) ?? "Former team member") : "Automatic",
      action: r.action, entity: r.entity, entityId: r.entity_id, before: text(r.before), after: text(r.after),
    }));
  });

// ── Opt-outs (suppressions) ─────────────────────────────────────────────────

export const listOptOuts = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageOptOuts");
    const { data: rows, count, error } = await supabaseAdmin
      .from("suppressions").select("id, phone_e164, reason, created_at", { count: "exact" })
      .eq("org_id", data.orgId).order("created_at", { ascending: false }).limit(200);
    if (error) throw new Error("Could not load the opt-outs.");
    return { total: count ?? 0, rows: (rows ?? []).map((r) => ({ id: r.id as string, phone: r.phone_e164 as string, reason: r.reason as "stop" | "manual" | "compliance", at: r.created_at as string })) };
  });

export const addOptOut = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, phone: z.string().trim().max(40) }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageOptOuts");
    const phone = normalizeUsPhone(data.phone);
    if (!phone) throw new Error("Enter a valid US phone number.");
    const { data: row, error } = await supabaseAdmin
      .from("suppressions").insert({ org_id: data.orgId, phone_e164: phone, reason: "manual", created_by: context.userId }).select("id").single();
    if (error) throw new Error(error.code === "23505" ? "That number is already opted out." : "Could not add the number.");
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "optout.add", entity: "suppressions", entityId: row.id, after: { phone: phoneForLog(phone), reason: "manual" } });
    return { ok: true };
  });

/** Only numbers staff added can be taken off. A STOP is lifted only by the lead texting START (FR-C2). */
export const removeOptOut = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, id }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageOptOuts");
    const { data: gone, error } = await supabaseAdmin.from("suppressions").delete().eq("org_id", data.orgId).eq("id", data.id).eq("reason", "manual").select("id, phone_e164");
    if (error) throw new Error("Could not remove the number.");
    if (!gone?.length) throw new Error("Only numbers added by staff can be removed. A lead who texted STOP must text START.");
    await logAudit({ orgId: data.orgId, actorId: context.userId, action: "optout.remove", entity: "suppressions", entityId: data.id, before: { phone: phoneForLog(gone[0].phone_e164), reason: "manual" } });
    return { ok: true };
  });

// ── Alerts (notifications) ──────────────────────────────────────────────────

export type AlertRow = { id: string; at: string; kind: string; body: string; conversationId: string | null; read: boolean };

export const listAlerts = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId }))
  .handler(async ({ context, data }): Promise<{ unread: number; rows: AlertRow[] }> => {
    await requireCan(context.userId, data.orgId, "takeOver");
    // Read AS the user: RLS shows their own alerts and the ones for everybody.
    const [{ data: rows, error }, { count }] = await Promise.all([
      context.supabase.from("notifications").select("id, created_at, kind, body, conversation_id, read_at").eq("org_id", data.orgId).order("created_at", { ascending: false }).limit(50),
      context.supabase.from("notifications").select("id", { count: "exact", head: true }).eq("org_id", data.orgId).is("read_at", null),
    ]);
    if (error) throw new Error("Could not load your alerts.");
    return { unread: count ?? 0, rows: (rows ?? []).map((r) => ({ id: r.id, at: r.created_at, kind: r.kind, body: r.body, conversationId: r.conversation_id, read: !!r.read_at })) };
  });

export const markAlertsRead = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId, id: id.optional() }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "takeOver");
    let q = context.supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("org_id", data.orgId).is("read_at", null);
    if (data.id) q = q.eq("id", data.id);
    const { error } = await q;
    if (error) throw new Error("Could not update your alerts.");
    return { ok: true };
  });

// ── Settings (owner) ────────────────────────────────────────────────────────

export type Settings = {
  name: string; helpMessage: string; timezoneDefault: string; retentionDays: number; aiModel: string; aiFallbackModel: string;
  aiMonthlyCapDollars: number; quietOverrideRoles: Role[];
};
const JOBS = ["send-queue", "nudges", "retention"] as const;

export const getSettings = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({ orgId }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageSettings");
    const [{ data: o }, { data: spent }, jobs] = await Promise.all([
      supabaseAdmin.from("orgs").select("*").eq("id", data.orgId).single(),
      supabaseAdmin.rpc("ai_spend_cents", { p_org: data.orgId, p_since: monthStart().toISOString() }),
      Promise.all(JOBS.map(async (job) => {
        const { data: run } = await supabaseAdmin.from("cron_runs").select("started_at, ok").eq("job", job).order("started_at", { ascending: false }).limit(1).maybeSingle();
        return { job: job as string, at: (run?.started_at as string) ?? null, ok: (run?.ok as boolean | null) ?? null };
      })),
    ]);
    if (!o) throw new Error("Could not load the settings.");
    const settings: Settings = {
      name: o.name, helpMessage: o.help_message, timezoneDefault: o.timezone_default, retentionDays: o.retention_days, aiModel: o.ai_model ?? "", aiFallbackModel: o.ai_fallback_model ?? "",
      aiMonthlyCapDollars: o.ai_monthly_cap_cents / 100, quietOverrideRoles: o.quiet_override_roles,
    };
    return { settings, spentCents: spent == null ? null : Number(spent), jobs, defaultModel: process.env.AI_MODEL ?? "", live: process.env.SMS_MODE?.trim() === "live" };
  });

export const saveSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(z.object({
    orgId,
    settings: z.object({
      name: z.string().trim().min(2, "Organisation name: at least 2 characters.").max(120),
      helpMessage: z.string().trim().min(5, "Write a help message: leads who text HELP get it.").max(250, "Help message: 250 characters at most."),
      timezoneDefault: z.string().trim().refine(isTimeZone, "Not a time zone (e.g. America/New_York)."),
      retentionDays: z.number().int().min(30, "Keep data for at least 30 days.").max(3650, "Keep data for at most 3650 days (10 years)."),
      aiModel: z.string().trim().max(100),
      aiFallbackModel: z.string().trim().max(100),
      aiMonthlyCapDollars: z.number().min(0, "The spend cap can't be negative.").max(1000, "The spend cap can be $1,000 at most."),
      quietOverrideRoles: z.array(z.enum(ROLES)).max(4),
    }),
  }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageSettings");
    const s = data.settings;
    const after: Record<string, unknown> = {
      name: s.name, help_message: s.helpMessage, timezone_default: s.timezoneDefault, retention_days: s.retentionDays, ai_model: s.aiModel || null, ai_fallback_model: s.aiFallbackModel || null,
      ai_monthly_cap_cents: Math.round(s.aiMonthlyCapDollars * 100), quiet_override_roles: s.quietOverrideRoles.filter((r) => r !== "viewer"),
    };
    const { data: before } = await supabaseAdmin.from("orgs").select("*").eq("id", data.orgId).single();
    const { error } = await supabaseAdmin.from("orgs").update(after).eq("id", data.orgId);
    if (error || !before) throw new Error("Could not save the settings.");
    const changed = Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    if (changed.length) {
      const pick = (o: Record<string, unknown>) => Object.fromEntries(changed.map((k) => [k, o[k]]));
      await logAudit({ orgId: data.orgId, actorId: context.userId, action: "settings.update", entity: "orgs", entityId: data.orgId, before: pick(before), after: pick(after) });
    }
    return { ok: true };
  });
