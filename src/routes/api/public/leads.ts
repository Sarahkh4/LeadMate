import { createFileRoute } from "@tanstack/react-router";
import { waitUntil } from "@vercel/functions";
import { keyFromHeaders } from "@/lib/api-keys";
import { describeIssues, leadInputSchema } from "@/lib/leads/intake";
import { intakeLead, leadGate } from "@/lib/leads/intake.server";
import { LEADS_PER_KEY_PER_MINUTE } from "@/lib/rate-limit.server";
import { runSendQueue } from "@/lib/sms/worker.server";

/**
 * POST /api/public/leads (FR-L1, FRD 9). A website or form tool sends one
 * lead, authenticated by the organisation's key in `x-api-key`.
 *
 * Answers:
 *   200 { ok: true,  status: "queued", lead_id, conversation_id, send_at }
 *   200 { ok: true,  status: "duplicate", lead_id, conversation_id }
 *   200 { ok: false, status: "refused", reason }     (logged, nothing sent)
 *   400 bad input · 401 bad key · 404 unknown campaign · 429 too many · 500 retry
 *
 * Speed (FRD 10, < 500 ms): two database round trips. lead_gate (key + rate
 * count + campaign), then intake_lead. Audit writes happen after the answer.
 */
const MAX_BODY_BYTES = 64 * 1024;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const Route = createFileRoute("/api/public/leads")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const rawKey = keyFromHeaders(request.headers);
        if (!rawKey) return json(401, { ok: false, error: "Send your API key in the x-api-key header." });

        const raw = await request.text();
        let body: unknown = null;
        let badJson = raw.length > MAX_BODY_BYTES;
        if (!badJson) {
          try {
            body = JSON.parse(raw);
          } catch {
            badJson = true;
          }
        }
        const parsed = leadInputSchema.safeParse(body);

        try {
          // Every request with a real key counts towards the limit, valid or not.
          const gate = await leadGate(rawKey, parsed.success ? parsed.data.campaign_key : null);
          if (!gate.ok) return json(401, { ok: false, error: gate.error });
          if (gate.count > LEADS_PER_KEY_PER_MINUTE) {
            return json(429, { ok: false, error: `Too many leads this minute (limit ${LEADS_PER_KEY_PER_MINUTE} per key). Try again shortly.` });
          }
          if (badJson) return json(400, { ok: false, error: raw.length > MAX_BODY_BYTES ? "Body too large." : "Body must be JSON." });
          if (!parsed.success) return json(400, { ok: false, error: "Invalid lead.", issues: describeIssues(parsed.error) });

          const r = await intakeLead(gate.orgId, parsed.data, gate.campaign);
          if (r.http !== 200) return json(r.http, { ok: false, error: r.error });
          if (r.status === "refused") return json(200, { ok: false, status: "refused", reason: r.reason, lead_id: r.leadId });
          if (r.status === "duplicate") {
            return json(200, { ok: true, status: "duplicate", lead_id: r.leadId, conversation_id: r.conversationId });
          }
          // G1: inside the window, send now rather than wait for the next
          // cron tick. Same claim as the cron, so it can never double-send.
          if (!r.heldForQuietHours) {
            waitUntil(runSendQueue({ limit: 5 }).catch((e) => console.error("[leads] immediate send failed:", e.message)));
          }
          return json(200, {
            ok: true,
            status: "queued",
            lead_id: r.leadId,
            conversation_id: r.conversationId,
            send_at: r.sendAt,
            held_for_quiet_hours: r.heldForQuietHours,
          });
        } catch (err) {
          console.error("[leads] intake failed:", (err as Error).message);
          return json(500, { ok: false, error: "Could not save the lead. Please retry." });
        }
      },
    },
  },
});
