import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { cronAuthorized, logCronRun } from "@/lib/cron.server";

/** POST /api/cron/retention (FR-C6): delete leads older than each org's retention period. Once a day. */
async function handle(request: Request): Promise<Response> {
  if (!cronAuthorized(request)) return new Response("Unauthorized", { status: 401 });
  try {
    const counts = await logCronRun("retention", async () => {
      const { data, error } = await supabaseAdmin.rpc("purge_expired");
      if (error) throw new Error(`purge_expired: ${error.message}`);
      return { deleted: Number(data ?? 0) };
    });
    return Response.json({ ok: true, ...counts });
  } catch (err) {
    console.error("[cron retention]", (err as Error).message);
    return Response.json({ ok: false, error: (err as Error).message }, { status: 500 });
  }
}

export const Route = createFileRoute("/api/cron/retention")({
  server: { handlers: { POST: ({ request }) => handle(request), GET: ({ request }) => handle(request) } },
});
