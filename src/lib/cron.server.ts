import { timingSafeEqual } from "node:crypto";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * Cron endpoints (FRD 9) need the shared secret, as `x-cron-secret` or as
 * `Authorization: Bearer <secret>` (the form schedulers such as Vercel send).
 * No secret configured = every call refused.
 */
export function cronAuthorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const given =
    request.headers.get("x-cron-secret")?.trim() ??
    request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1] ??
    "";
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Runs a job and records it in cron_runs (job, started, finished, ok, counts),
 * so a job that silently stops running can be spotted (Risen's logCronExecution idea).
 */
export async function logCronRun<T extends Record<string, number>>(job: string, fn: () => Promise<T>): Promise<T> {
  const started = new Date().toISOString();
  const { data: row } = await supabaseAdmin.from("cron_runs").insert({ job, started_at: started }).select("id").single();
  try {
    const counts = await fn();
    if (row) await supabaseAdmin.from("cron_runs").update({ finished_at: new Date().toISOString(), ok: true, counts }).eq("id", row.id);
    return counts;
  } catch (err) {
    const message = (err as Error).message?.slice(0, 1000) ?? String(err);
    if (row) await supabaseAdmin.from("cron_runs").update({ finished_at: new Date().toISOString(), ok: false, error: message }).eq("id", row.id);
    throw err;
  }
}
