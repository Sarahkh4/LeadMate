// Browser Supabase client (adapted from Risen's integrations/supabase/client.ts).
// Uses the public anon key only; row-level security limits what it can read.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

function createSupabaseClient() {
  const url = import.meta.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error("Missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY in .env (see .env.example).");
  }
  return createClient(url, anonKey, {
    auth: { persistSession: true, autoRefreshToken: true },
  });
}

let _supabase: SupabaseClient | undefined;

/** Created on first use, so a page that never touches auth never needs the env. */
export const supabase = new Proxy({} as SupabaseClient, {
  get(_, prop, receiver) {
    if (!_supabase) _supabase = createSupabaseClient();
    return Reflect.get(_supabase, prop, receiver);
  },
});
