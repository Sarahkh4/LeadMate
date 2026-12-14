import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { isFailedSmsStatus, parseTelnyxReceipt } from "@/lib/sms/receipts";
import { authorizeTelnyxWebhook } from "@/lib/sms/telnyx-webhook.server";

/**
 * POST /api/public/webhooks/telnyx (FR-M5, FR-M6).
 *
 * The ORDER (from Risen's telnyx-sms.ts): authenticate → handle → ALWAYS 200
 * once authenticated, even if processing fails (logged), so Telnyx doesn't
 * retry a delivery we already have.
 *
 * M3 handles delivery receipts. Inbound texts (message.received: STOP/START/
 * HELP, then the conversation engine) arrive in M4.
 */
export const Route = createFileRoute("/api/public/webhooks/telnyx")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const raw = await request.text();
        if (!authorizeTelnyxWebhook(request, raw)) return new Response("Unauthorized", { status: 401 });
        try {
          const body = JSON.parse(raw);
          const type = body?.data?.event_type;
          if (type === "message.sent" || type === "message.finalized") await handleReceipt(body);
          else if (type === "message.received") console.info("[telnyx] inbound text received; handling arrives in M4");
        } catch (err) {
          console.error("[telnyx] webhook processing failed:", (err as Error).message);
        }
        return new Response("ok", { status: 200 });
      },
    },
  },
});

async function handleReceipt(body: unknown): Promise<void> {
  const r = parseTelnyxReceipt(body);
  if (!r) return;
  const { data: msg } = await supabaseAdmin
    .from("messages")
    .select("id, org_id, status, conversation_id")
    .eq("telnyx_message_id", r.message_id)
    .maybeSingle();
  if (!msg) {
    console.warn(`[telnyx] receipt ${r.telnyx_event_id} for an unknown message; not stored`);
    return;
  }
  // Keyed on Telnyx's event id: a repeated event is stored once (FR-M5).
  const { data: inserted } = await supabaseAdmin
    .from("delivery_events")
    .upsert(
      { org_id: msg.org_id, telnyx_event_id: r.telnyx_event_id, telnyx_message_id: r.message_id, event_type: r.event_type, payload: r.payload },
      { onConflict: "telnyx_event_id", ignoreDuplicates: true },
    )
    .select("id");
  if (!inserted?.length) return; // seen before

  if (r.event_type === "message.sent") {
    // Never step back from a final status that arrived first.
    await supabaseAdmin.from("messages").update({ status: "sent" }).eq("id", msg.id).in("status", ["sending", "queued"]);
    return;
  }
  if (isFailedSmsStatus(r.status)) {
    await supabaseAdmin.from("messages").update({ status: "failed" }).eq("id", msg.id);
    await supabaseAdmin.from("conversations").update({ status: "needs_human" }).eq("id", msg.conversation_id).eq("status", "active");
  } else if (r.status === "delivered") {
    await supabaseAdmin.from("messages").update({ status: "delivered" }).eq("id", msg.id);
  }
}
