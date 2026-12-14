import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { MessageKind } from "./send-rules";

/**
 * Put one outgoing text in the queue (FR-M4: every text leaves through the
 * queue and its worker, which re-checks every rule at send time). The body
 * must already be finished (brand prefix, STOP line when due).
 */
export async function queueText(args: {
  orgId: string;
  conversationId: string;
  to: string;
  body: string;
  kind: MessageKind;
  author: "ai" | "agent" | "system";
  authorUserId?: string | null;
  quietOverride?: boolean;
  dueAt?: Date;
}): Promise<string> {
  const { data: msg, error } = await supabaseAdmin
    .from("messages")
    .insert({
      org_id: args.orgId,
      conversation_id: args.conversationId,
      direction: "out",
      body: args.body,
      author: args.author,
      author_user_id: args.authorUserId ?? null,
      status: "queued",
      to_e164: args.to,
      kind: args.kind,
      quiet_override: args.quietOverride ?? false,
    })
    .select("id")
    .single();
  if (error || !msg) throw new Error(`could not queue a text: ${error?.message}`);
  const { error: qErr } = await supabaseAdmin
    .from("send_queue")
    .insert({ org_id: args.orgId, message_id: msg.id, due_at: (args.dueAt ?? new Date()).toISOString() });
  if (qErr) throw new Error(`could not queue a text: ${qErr.message}`);
  return msg.id;
}
