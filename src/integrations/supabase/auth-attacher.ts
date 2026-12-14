// Sends the signed-in user's token with every server-function call.
// Registered globally in src/start.ts. Never throws: a browser with storage
// blocked simply calls without a token (lesson from Risen's auth-attacher-safe.ts).
import { createMiddleware } from "@tanstack/react-start";
import { supabase } from "./client";

export const attachSupabaseAuth = createMiddleware({ type: "function" }).client(async ({ next }) => {
  let token: string | undefined;
  try {
    const { data } = await supabase.auth.getSession();
    token = data.session?.access_token;
  } catch {
    token = undefined;
  }
  return next({ headers: token ? { Authorization: `Bearer ${token}` } : {} });
});
