/**
 * A pretend OpenAI-compatible AI for the browser tests, so every test controls
 * exactly what "the AI" answers, including the bad answers the app must refuse.
 *
 *   POST /v1/chat/completions   answers with the next queued reply (FIFO)
 *   POST /__queue  { replies: [string | {status, error}] }   adds replies
 *   POST /__reset               empties the queue and the call log
 *   GET  /__calls               every request received, newest last
 *
 * With nothing queued it answers with a harmless reply that records nothing.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

const PORT = Number(process.env.MOCK_AI_PORT ?? 3101);
type Queued = string | { status: number; error: string };
let queue: Queued[] = [];
let calls: unknown[] = [];

const fallback = JSON.stringify({ reply: "Thanks for that. Could you tell me a bit more?", extracted_answers: [], intent: "other", action: "none", reason: "mock default" });

async function readJson(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}
function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/__reset") {
    queue = [];
    calls = [];
    return send(res, 200, { ok: true });
  }
  if (path === "/__queue") {
    const body = (await readJson(req)) as { replies: Queued[] };
    queue.push(...body.replies);
    return send(res, 200, { ok: true, queued: queue.length });
  }
  if (path === "/__calls") return send(res, 200, calls);
  if (path === "/v1/chat/completions") {
    const body = await readJson(req);
    calls.push(body);
    const next = queue.shift() ?? fallback;
    if (typeof next !== "string") return send(res, next.status, { error: { message: next.error } });
    return send(res, 200, {
      id: `mock-${calls.length}`,
      model: body.model ?? "mock-model",
      choices: [{ index: 0, message: { role: "assistant", content: next }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    });
  }
  if (path === "/health") return send(res, 200, "ok");
  send(res, 404, { error: "not found" });
}).listen(PORT, () => console.log(`mock AI on http://localhost:${PORT}`));
