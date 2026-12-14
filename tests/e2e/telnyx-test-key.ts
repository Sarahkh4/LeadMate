import { createPrivateKey, createPublicKey, sign } from "node:crypto";

/**
 * A fixed, TEST-ONLY Ed25519 key pair, so the tests can sign fake Telnyx
 * webhooks for the copy of the app Playwright starts. It is not a Telnyx key
 * and opens nothing anywhere else. Used only when .env has no TELNYX_PUBLIC_KEY.
 */
const SEED = Buffer.alloc(32, 7);
const privateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), SEED]),
  format: "der",
  type: "pkcs8",
});
export const TEST_TELNYX_PUBLIC_KEY = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

export function signTelnyx(body: string, timestamp = String(Math.floor(Date.now() / 1000))) {
  return {
    "telnyx-timestamp": timestamp,
    "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${body}`), privateKey).toString("base64"),
    "content-type": "application/json",
  };
}
