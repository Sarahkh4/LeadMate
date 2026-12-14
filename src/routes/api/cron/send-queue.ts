import { createFileRoute } from "@tanstack/react-router";
import { cronAuthorized, logCronRun } from "@/lib/cron.server";
import { runSendQueue } from "@/lib/sms/worker.server";

/** POST /api/cron/send-queue (FRD 9): claim and send due texts. Every minute. */
async function handle(request: Request): Promise<Response> {
  if (!cronAuthorized(request)) return new Response("Unauthorized", { status: 401 });
  try {
    const counts = await logCronRun("send-queue", () => runSendQueue({ limit: 50 }));
    return Response.json({ ok: true, ...counts });
  } catch (err) {
    console.error("[cron send-queue]", (err as Error).message);
    return Response.json({ ok: false, error: (err as Error).message }, { status: 500 });
  }
}

export const Route = createFileRoute("/api/cron/send-queue")({
  server: { handlers: { POST: ({ request }) => handle(request), GET: ({ request }) => handle(request) } },
});
