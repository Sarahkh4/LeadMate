import { waitUntil } from "@vercel/functions";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { hashApiKey, keyFromHeaders, keyRefusal, type ApiKeyRow } from "./api-keys";

/**
 * Authenticate a public API request by its x-api-key (FR-L1). The lookup is by
 * exact sha256, so there is no stored secret to compare; an unknown key just
 * finds no row. Used by POST /api/public/leads (M3).
 */
export async function authenticateApiKey(
  request: Request,
): Promise<{ ok: true; key: ApiKeyRow } | { ok: false; status: 401; error: string }> {
  const raw = keyFromHeaders(request.headers);
  if (!raw) return { ok: false, status: 401, error: "Send your API key in the x-api-key header." };
  const { data, error } = await supabaseAdmin
    .from("api_keys")
    .select("id, org_id, revoked_at")
    .eq("key_hash", await hashApiKey(raw))
    .maybeSingle();
  if (error) return { ok: false, status: 401, error: "Key lookup failed." };
  const row = (data as ApiKeyRow | null) ?? null;
  const refused = keyRefusal(row);
  if (refused) return { ok: false, status: 401, error: refused === "revoked" ? "This key was revoked." : "Unknown key." };
  // Best effort, after the answer: a failed stamp must not fail or slow the request.
  waitUntil(
    Promise.resolve(supabaseAdmin.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", row!.id)).then(() => undefined),
  );
  return { ok: true, key: row! };
}
