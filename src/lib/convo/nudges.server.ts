/**
 * The nudges job (FRD 5.4, 9): every 10 minutes, queue due nudges and close
 * conversations that stayed silent. What is due is decided in SQL (nudges_due);
 * queue_nudge counts and queues together, so two runs cannot double up. The
 * worker re-checks every rule again when the text is sent.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { logAudit } from "@/lib/audit.server";
import { inWindowForZone } from "@/lib/leads/intake";
import { renderNudge } from "./nudge-text";

type Due = {
  conversation_id: string; org_id: string; step: "nudge_1" | "nudge_2" | "close"; nudges_sent: number; first_name: string; tz: string;
  brand_name: string; nudge_1_text: string; nudge_2_text: string; booking_url: string | null;
};
export type NudgeCounts = { due: number; nudged: number; closed: number; waiting: number; errors: number };

export async function runNudges(now = new Date()): Promise<NudgeCounts> {
  const { data, error } = await supabaseAdmin.rpc("nudges_due", { p_now: now.toISOString() });
  if (error) throw new Error(`nudges_due: ${error.message}`);
  const rows = (data ?? []) as Due[];
  const counts: NudgeCounts = { due: rows.length, nudged: 0, closed: 0, waiting: 0, errors: 0 };
  for (const r of rows) {
    if (r.step === "close") {
      const { data: closed } = await supabaseAdmin
        .from("conversations")
        .update({ status: "no_response" })
        .eq("id", r.conversation_id).eq("status", "active").eq("ai_paused", false).eq("nudges_sent", r.nudges_sent)
        .select("id");
      if (!closed?.length) continue;
      counts.closed++;
      await logAudit({ orgId: r.org_id, actorId: null, action: "convo.no_response", entity: "conversations", entityId: r.conversation_id, before: { status: "active" }, after: { status: "no_response" } });
      continue;
    }
    // Outside 9am-8pm for the lead: leave it for the first run inside the window.
    if (!inWindowForZone(now, r.tz)) {
      counts.waiting++;
      continue;
    }
    const body = renderNudge(r.step, r.step === "nudge_1" ? r.nudge_1_text : r.nudge_2_text, { firstName: r.first_name, brandName: r.brand_name, bookingUrl: r.booking_url });
    const { data: id, error: qErr } = await supabaseAdmin.rpc("queue_nudge", { p_conversation: r.conversation_id, p_expected: r.nudges_sent, p_body: body, p_due_at: now.toISOString() });
    if (qErr) {
      counts.errors++;
      console.error("[nudges] could not queue:", qErr.message);
    } else if (id) {
      counts.nudged++;
      await logAudit({ orgId: r.org_id, actorId: null, action: "sms.nudge", entity: "messages", entityId: id as string, after: { step: r.step } });
    }
  }
  return counts;
}
