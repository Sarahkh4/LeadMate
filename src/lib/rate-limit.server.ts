import { supabaseAdmin } from "@/integrations/supabase/client.server";

/** FR-L3: lead webhook requests per API key per minute. */
export const LEADS_PER_KEY_PER_MINUTE = 120;

/**
 * Counts this request against its key's current minute. Returns true when the
 * request is over the limit.
 *
 * Fails OPEN (Risen's rate-limit.server.ts approach): if the counter can't be
 * read, the request proceeds. A lost lead costs more than a missed throttle.
 */
export async function overLeadRateLimit(orgId: string, keyId: string, now = new Date()): Promise<boolean> {
  const window = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
  const { data, error } = await supabaseAdmin.rpc("bump_api_rate", { p_org: orgId, p_key: keyId, p_window: window });
  if (error) {
    console.error("[rate-limit] counter unavailable, failing open:", error.message);
    return false;
  }
  return typeof data === "number" && data > LEADS_PER_KEY_PER_MINUTE;
}
