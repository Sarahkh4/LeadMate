/**
 * The send-queue worker (FR-M4). Every outgoing text leaves through here:
 *
 *   claim (claim_send_queue SQL: FOR UPDATE SKIP LOCKED, token + lease)
 *     → load the message's world → judgeSend (every rule, re-checked now)
 *     → send / hold / cancel → finish the row WITH the claim token.
 *
 * Never send without a claim; never finish a row whose token we don't hold.
 * Pattern from Risen's sms/queue.server.ts (claim + finish with token).
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { logAudit } from "@/lib/audit.server";
import { persist } from "@/lib/db-retry.server";
import { startOfLocalDay } from "@/lib/leads/intake";
import { phoneForLog } from "@/lib/mask";
import { smsSegments } from "./rules";
import { judgeSend, retryPlan, type MessageKind } from "./send-rules";
import { sendSms, smsLive } from "./sms-provider.server";

type Claimed = { queue_id: string; message_id: string; claim_token: string; attempts: number };

export type QueueCounts = { claimed: number; sent: number; simulated: number; held: number; cancelled: number; retried: number; failed: number; lost: number };

const LEASE_SECONDS = 120;

export async function runSendQueue(opts: { limit?: number; now?: Date } = {}): Promise<QueueCounts> {
  const now = opts.now ?? new Date();
  const counts: QueueCounts = { claimed: 0, sent: 0, simulated: 0, held: 0, cancelled: 0, retried: 0, failed: 0, lost: 0 };
  const { data, error } = await supabaseAdmin.rpc("claim_send_queue", {
    p_limit: opts.limit ?? 25,
    p_lease_seconds: LEASE_SECONDS,
    p_now: now.toISOString(),
  });
  if (error) throw new Error(`claim_send_queue: ${error.message}`);
  const rows = (data ?? []) as Claimed[];
  counts.claimed = rows.length;
  for (const row of rows) {
    try {
      const outcome = await processOne(row, now);
      counts[outcome]++;
    } catch (err) {
      // Left claimed: the lease runs out and the next claim closes it as
      // 'expired' (never resent). Loud here so it is seen.
      console.error(`[send-queue] ${row.queue_id} crashed:`, (err as Error).message);
      counts.lost++;
    }
  }
  return counts;
}

type Outcome = "sent" | "simulated" | "held" | "cancelled" | "retried" | "failed";

async function processOne(row: Claimed, now: Date): Promise<Outcome> {
  const { data: msg, error } = await supabaseAdmin
    .from("messages")
    .select("id, org_id, conversation_id, body, author, kind, status, to_e164, quiet_override, created_at")
    .eq("id", row.message_id)
    .single();
  if (error || !msg) throw new Error(`message ${row.message_id} not found`);

  const { data: conv } = await supabaseAdmin
    .from("conversations")
    .select("id, status, ai_paused, lead_id, campaign_id")
    .eq("id", msg.conversation_id)
    .single();
  if (!conv) throw new Error(`conversation ${msg.conversation_id} not found`);

  const [{ data: lead }, { data: campaign }, { data: org }, { count: suppressedCount }] = await Promise.all([
    supabaseAdmin.from("leads").select("tz").eq("id", conv.lead_id).single(),
    supabaseAdmin.from("campaigns").select("phone_number_id, timezone_default").eq("id", conv.campaign_id).single(),
    supabaseAdmin.from("orgs").select("timezone_default").eq("id", msg.org_id).single(),
    supabaseAdmin
      .from("suppressions")
      .select("id", { count: "exact", head: true })
      .eq("org_id", msg.org_id)
      .eq("phone_e164", msg.to_e164),
  ]);
  const zone = lead?.tz || campaign?.timezone_default || org?.timezone_default || "America/New_York";

  let from: { e164: string; profile: string | null } | null = null;
  if (campaign?.phone_number_id) {
    const { data: pn } = await supabaseAdmin
      .from("phone_numbers")
      .select("e164, telnyx_messaging_profile_id, active")
      .eq("id", campaign.phone_number_id)
      .single();
    if (pn?.active) from = { e164: pn.e164, profile: pn.telnyx_messaging_profile_id };
  }

  const { count: startedToday } = await supabaseAdmin
    .from("messages")
    .select("id", { count: "exact", head: true })
    .eq("org_id", msg.org_id)
    .eq("to_e164", msg.to_e164)
    .eq("direction", "out")
    .in("kind", ["opening", "nudge"])
    .in("status", ["sending", "sent", "delivered", "simulated"])
    .gte("sent_at", startOfLocalDay(now, zone).toISOString());

  let leadReplied = false;
  if (msg.kind === "nudge") {
    const { count } = await supabaseAdmin
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", conv.id)
      .eq("direction", "in")
      .gt("created_at", msg.created_at);
    leadReplied = (count ?? 0) > 0;
  }

  const decision = judgeSend(
    {
      message: { status: msg.status, author: msg.author, kind: msg.kind as MessageKind | null, quietOverride: msg.quiet_override },
      conversation: { status: conv.status, aiPaused: conv.ai_paused },
      suppressed: (suppressedCount ?? 0) > 0,
      zone,
      startedToday: startedToday ?? 0,
      leadReplied,
      live: smsLive(),
      hasFromNumber: !!from,
    },
    now,
  );

  if (decision.action === "hold") {
    await release(row, { due_at: decision.until.toISOString() });
    return "held";
  }
  if (decision.action === "cancel") {
    if (!(await finish(row, "cancelled", decision.reason))) return "cancelled";
    await supabaseAdmin.from("messages").update({ status: "cancelled" }).eq("id", msg.id).eq("status", "queued");
    if (decision.needsHuman) await needsHuman(conv.id);
    await logAudit({ orgId: msg.org_id, actorId: null, action: "sms.cancel", entity: "messages", entityId: msg.id, after: { reason: decision.reason } });
    return "cancelled";
  }

  // Send. Marked 'sending' first: if we die mid-send, the lease reaper marks
  // it failed and never resends (the text may have gone).
  const { data: marked } = await persist("mark sending", () =>
    supabaseAdmin.from("messages").update({ status: "sending" }).eq("id", msg.id).eq("status", "queued").select("id"),
  );
  if (!marked?.length) {
    await finish(row, "cancelled", "message changed while claimed");
    return "cancelled";
  }

  const attempts = row.attempts + 1;
  const result = await sendSms({ to: msg.to_e164, from: from?.e164 ?? null, body: msg.body, messagingProfileId: from?.profile });

  if (result.ok) {
    const sentAt = new Date().toISOString();
    const status = result.simulated ? "simulated" : "sent";
    // The one outcome that must never be lost: retried through dropped connections.
    await persist("record sent message", () =>
      supabaseAdmin
        .from("messages")
        .update({ status, telnyx_message_id: result.id, sent_at: sentAt, segments: smsSegments(msg.body).segments })
        .eq("id", msg.id),
    );
    await persist("stamp last_outbound_at", () =>
      supabaseAdmin.from("conversations").update({ last_outbound_at: sentAt }).eq("id", conv.id),
    );
    await finish(row, status, null, attempts);
    await logAudit({
      orgId: msg.org_id, actorId: null, action: result.simulated ? "sms.simulate" : "sms.send", entity: "messages", entityId: msg.id,
      after: { to: phoneForLog(msg.to_e164), kind: msg.kind, segments: smsSegments(msg.body).segments },
    });
    return result.simulated ? "simulated" : "sent";
  }

  if (result.optedOut) {
    await supabaseAdmin
      .from("suppressions")
      .upsert({ org_id: msg.org_id, phone_e164: msg.to_e164, reason: "compliance", source_message_id: msg.id }, { onConflict: "org_id,phone_e164", ignoreDuplicates: true });
  }
  const plan = retryPlan(attempts, result.retryable, now);
  if ("retryAt" in plan) {
    await supabaseAdmin.from("messages").update({ status: "queued" }).eq("id", msg.id);
    await release(row, { due_at: plan.retryAt.toISOString(), attempts, last_error: result.error });
    return "retried";
  }
  await supabaseAdmin.from("messages").update({ status: "failed" }).eq("id", msg.id);
  await finish(row, "failed", result.error, attempts);
  await needsHuman(conv.id);
  await logAudit({ orgId: msg.org_id, actorId: null, action: "sms.fail", entity: "messages", entityId: msg.id, after: { error: result.error, attempts } });
  console.error(`[send-queue] gave up on ${phoneForLog(msg.to_e164)} after ${attempts} attempt(s): ${result.error}`);
  return "failed";
}

/** Close a claimed row. False when our token no longer holds it. */
async function finish(row: Claimed, outcome: string, error: string | null, attempts?: number): Promise<boolean> {
  const { data } = await persist("finish queue row", () =>
    supabaseAdmin
      .from("send_queue")
      .update({ outcome, last_error: error, finished_at: new Date().toISOString(), ...(attempts !== undefined ? { attempts } : {}) })
      .eq("id", row.queue_id)
      .eq("claim_token", row.claim_token)
      .is("outcome", null)
      .select("id"),
  );
  if (!data?.length) console.error(`[send-queue] ${row.queue_id}: claim no longer held (${outcome})`);
  return !!data?.length;
}

/** Give a claimed row back to the queue for later (quiet hours, cap, retry). */
async function release(row: Claimed, patch: Record<string, unknown>): Promise<void> {
  await persist("release queue row", () =>
    supabaseAdmin
      .from("send_queue")
      .update({ ...patch, claimed_at: null, claim_expires_at: null, claim_token: null })
      .eq("id", row.queue_id)
      .eq("claim_token", row.claim_token)
      .is("outcome", null),
  );
}

async function needsHuman(conversationId: string): Promise<void> {
  await supabaseAdmin.from("conversations").update({ status: "needs_human" }).eq("id", conversationId).eq("status", "active");
}
