import { createPublicKey, verify } from "node:crypto";

/**
 * Authenticating Telnyx's webhook (FR-M6). Adapted from Risen's
 * src/lib/sms/telnyx-webhook.server.ts (FRD 12.2): the public key comes from
 * process.env.TELNYX_PUBLIC_KEY, and Risen's weaker `?key=` fallback mode is
 * dropped, so without the key every delivery is refused.
 *
 * Every delivery must carry a valid `telnyx-signature-ed25519` over
 * `${telnyx-timestamp}|${body}`, no older than five minutes.
 */

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MAX_SKEW_S = 300;

export function verifyTelnyxSignature(
  rawBody: string,
  signatureB64: string,
  timestamp: string,
  publicKeyB64: string,
  nowS = Math.floor(Date.now() / 1000),
): boolean {
  try {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(nowS - ts) > MAX_SKEW_S) return false;
    const raw = Buffer.from(publicKeyB64, "base64");
    const der = raw.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, raw]) : raw;
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    return verify(null, Buffer.from(`${timestamp}|${rawBody}`), key, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

export function authorizeTelnyxWebhook(request: Request, rawBody: string): boolean {
  const pub = process.env.TELNYX_PUBLIC_KEY?.trim();
  if (!pub) return false;
  const sig = request.headers.get("telnyx-signature-ed25519") ?? "";
  const ts = request.headers.get("telnyx-timestamp") ?? "";
  return !!sig && !!ts && verifyTelnyxSignature(rawBody, sig, ts, pub);
}

export const TELNYX_WEBHOOK_PATH = "/api/public/webhooks/telnyx";
