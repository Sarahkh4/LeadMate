/**
 * Organisation API keys for the lead webhook (FR-L1, FR-U5).
 * Pattern from Risen's lib/api/integration-key.ts: a prefixed random key, of
 * which only a sha256 is stored; the key itself is shown once.
 *
 * Pure (no database): pinned by scripts/check-api-keys.ts.
 */

/** `lck_` + 32 random bytes, base64url. The prefix makes a leaked key easy to search for. */
export const KEY_PREFIX = "lck_";
const RAW_LENGTH = KEY_PREFIX.length + 43;

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateApiKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return KEY_PREFIX + base64url(bytes);
}

/** What staff see in the list, e.g. "lck_Ab3x…". */
export function displayPrefix(raw: string): string {
  return raw.slice(0, KEY_PREFIX.length + 4);
}

export async function hashApiKey(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The key from `x-api-key` (FR-L1) or `Authorization: Bearer`, or null when it isn't one of ours. */
export function keyFromHeaders(headers: { get(name: string): string | null }): string | null {
  const bearer = headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const raw = (headers.get("x-api-key") ?? bearer ?? "").trim();
  return raw.startsWith(KEY_PREFIX) && raw.length === RAW_LENGTH && /^[A-Za-z0-9_-]+$/.test(raw.slice(4)) ? raw : null;
}

export type ApiKeyRow = { id: string; org_id: string; revoked_at: string | null };

/** Why a looked-up key may not be used, or null when it may. */
export function keyRefusal(row: ApiKeyRow | null): "unknown" | "revoked" | null {
  if (!row) return "unknown";
  if (row.revoked_at) return "revoked";
  return null;
}
