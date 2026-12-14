/**
 * FR-M1: the one module that sends a text. Telnyx today; another provider
 * can be added here without touching the worker.
 *
 * SMS_MODE (FRD 17): anything but exactly "live" SIMULATES. A simulated text
 * is never sent anywhere and costs nothing; the worker records it with status
 * "simulated". Only the owner turns on live mode.
 *
 * The Telnyx call and its error handling are from Risen's send.server.ts
 * (FRD 12.2); the NOC / Lime / splash parts are not copied.
 */
import { TELNYX_API } from "./telnyx-api.server";

export type SmsSendResult =
  | { ok: true; id: string; simulated: boolean }
  | { ok: false; error: string; retryable: boolean; optedOut?: boolean };

const TELNYX_SEND_TIMEOUT_MS = 15_000;

export function smsLive(): boolean {
  return process.env.SMS_MODE?.trim() === "live";
}

export async function sendSms(args: {
  to: string;
  from: string | null;
  body: string;
  messagingProfileId?: string | null;
}): Promise<SmsSendResult> {
  if (!smsLive()) return { ok: true, id: `sim_${crypto.randomUUID()}`, simulated: true };

  if (!args.from) return { ok: false, error: "campaign has no sending number", retryable: false };
  const key = process.env.TELNYX_API_KEY?.trim();
  if (!key) return { ok: false, error: "TELNYX_API_KEY is not configured", retryable: true };

  let res: Response;
  try {
    res = await fetch(`${TELNYX_API}/messages`, {
      method: "POST",
      // A hung call must not eat the worker's whole time budget.
      signal: AbortSignal.timeout(TELNYX_SEND_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: args.from,
        to: args.to,
        text: args.body,
        ...(args.messagingProfileId ? { messaging_profile_id: args.messagingProfileId } : {}),
      }),
    });
  } catch (e) {
    // A timeout means the request may have reached Telnyx and the text may
    // have gone: retrying would risk a second copy, so it is final. Any other
    // fetch failure happened before a response and is safe to retry.
    const name = (e as Error).name;
    if (name === "TimeoutError" || name === "AbortError") {
      return { ok: false, error: `Telnyx did not answer within ${TELNYX_SEND_TIMEOUT_MS / 1000}s; delivery unknown, not retried`, retryable: false };
    }
    return { ok: false, error: `Telnyx unreachable: ${(e as Error).message}`, retryable: true };
  }
  const text = await res.text();
  let json: { data?: { id?: string }; errors?: Array<{ code?: string; detail?: string; title?: string }> } = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    /* non-JSON */
  }
  if (res.ok && json.data?.id) return { ok: true, id: json.data.id, simulated: false };

  const detail = json.errors?.map((e) => e.detail || e.title).filter(Boolean).join("; ") || text || res.statusText;
  // Telnyx 40300: the recipient has opted out of this sender at the carrier.
  const optedOut = (json.errors ?? []).some((e) => e.code === "40300") || /opted? ?out/i.test(detail);
  return {
    ok: false,
    error: `Telnyx ${res.status}: ${detail}`.slice(0, 500),
    retryable: !optedOut && (res.status >= 500 || res.status === 429),
    optedOut,
  };
}
