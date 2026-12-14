/**
 * Telnyx delivery receipts, read off the webhook body (telnyx-sms.ts), in the
 * shape of `sms_delivery_events` (migration sms_remarketing_schema, applied
 * 2026-10-01): one row per Telnyx event, keyed on Telnyx's own event id, kept
 * even when it arrives before the send that caused it is recorded. Applying an
 * event onto its campaign job (`applied_at`) belongs to the SMS remarketing
 * work; this only makes sure the event is kept.
 *
 * Telnyx sends `message.sent` when the carrier takes the message and
 * `message.finalized` with the final per-recipient status (delivered,
 * sending_failed, delivery_failed, delivery_unconfirmed). Only those two
 * event types are receipts; anything else returns null.
 *
 * Copied as-is from Risen (FRD 12.2). Mapped onto delivery_events by
 * webhooks/telnyx.ts. Pure: pinned by scripts/check-intake-rules.ts.
 */

export type SmsReceipt = {
  telnyx_event_id: string;
  event_type: "message.sent" | "message.finalized";
  message_id: string;
  status: string | null;
  occurred_at: string | null;
  payload: Record<string, unknown>;
};

type Body = {
  data?: {
    id?: string;
    event_type?: string;
    occurred_at?: string;
    payload?: {
      id?: string;
      to?: Array<{ phone_number?: string; status?: string }>;
      errors?: Array<{ title?: string; detail?: string; code?: string }>;
      completed_at?: string | null;
      sent_at?: string | null;
    };
  };
};

const iso = (v: string | null | undefined) =>
  v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;

export function parseTelnyxReceipt(raw: unknown): SmsReceipt | null {
  const d = (raw as Body | null)?.data;
  const type = d?.event_type;
  if (type !== "message.sent" && type !== "message.finalized") return null;
  const eventId = typeof d?.id === "string" ? d.id.trim() : "";
  const messageId = typeof d?.payload?.id === "string" ? d.payload.id.trim() : "";
  if (!eventId || !messageId) return null;
  const status = d?.payload?.to?.[0]?.status;
  return {
    telnyx_event_id: eventId,
    event_type: type,
    message_id: messageId,
    status: typeof status === "string" && status ? status : null,
    occurred_at: iso(d?.occurred_at) ?? iso(d?.payload?.completed_at) ?? iso(d?.payload?.sent_at),
    payload: (raw ?? {}) as Record<string, unknown>,
  };
}

/** The carrier's reason a text failed, from a stored event's payload. */
export function receiptError(payload: unknown): string | null {
  const err = (payload as Body | null)?.data?.payload?.errors?.[0];
  if (!err) return null;
  return [err.code, err.title ?? err.detail].filter(Boolean).join(" ").slice(0, 300) || null;
}

/** A finalized status that means the text did not arrive. */
export function isFailedSmsStatus(status: string | null | undefined): boolean {
  return !!status && /fail|undeliver|rejected|expired/i.test(status);
}
