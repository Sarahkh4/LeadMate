// Server side of auth for server functions (adapted from Risen's auth-middleware.ts):
// checks the bearer token and hands the handler a Supabase client that acts AS
// that user, so row-level security applies to everything it reads.
import { createMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { createClient } from "@supabase/supabase-js";

export const requireSupabaseAuth = createMiddleware({ type: "function" }).server(async ({ next }) => {
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) throw new Error("Missing SUPABASE_URL / SUPABASE_ANON_KEY.");

  const authHeader = getRequest()?.headers.get("authorization") ?? "";
  const token = authHeader.match(/^Bearer\s+(\S+)$/)?.[1];
  if (!token) throw new Error("Unauthorized: please sign in.");

  const supabase = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await supabase.auth.getClaims(token);
  const userId = data?.claims?.sub;
  if (error || !userId) throw new Error("Unauthorized: your session has expired. Please sign in again.");

  return next({
    context: { supabase, userId, email: (data.claims.email as string | undefined) ?? null },
  });
});
