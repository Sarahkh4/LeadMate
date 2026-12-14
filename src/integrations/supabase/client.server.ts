// Server-only Supabase client with the service-role key: bypasses RLS.
// SECURITY: import only from *.server.ts / *.functions.ts handlers, never from a component.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

function createSupabaseAdminClient() {
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    const missing = [!url && "SUPABASE_URL", !serviceKey && "SUPABASE_SERVICE_ROLE_KEY"].filter(Boolean);
    throw new Error(`Missing Supabase environment variable(s): ${missing.join(", ")}.`);
  }
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

let _admin: SupabaseClient | undefined;

export const supabaseAdmin = new Proxy({} as SupabaseClient, {
  get(_, prop, receiver) {
    if (!_admin) _admin = createSupabaseAdminClient();
    return Reflect.get(_admin, prop, receiver);
  },
});
