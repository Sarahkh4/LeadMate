import { createFileRoute } from "@tanstack/react-router";
import { runNudges } from "@/lib/convo/nudges.server";
import { cronAuthorized, logCronRun } from "@/lib/cron.server";
import { runSendQueue } from "@/lib/sms/worker.server";

/** POST /api/cron/nudges (FRD 9): queue due nudges, close silent conversations. Every 10 minutes. */
async function handle(request: Request): Promise<Response> {
  if (!cronAuthorized(request)) return new Response("Unauthorized", { status: 401 });
  try {
    const counts = await logCronRun("nudges", () => runNudges());
    if (counts.nudged) await runSendQueue({ limit: 50 });
    return Response.json({ ok: true, ...counts });
  } catch (err) {
    console.error("[cron nudges]", (err as Error).message);
    return Response.json({ ok: false, error: (err as Error).message }, { status: 500 });
  }
}

export const Route = createFileRoute("/api/cron/nudges")({
  server: { handlers: { POST: ({ request }) => handle(request), GET: ({ request }) => handle(request) } },
});
