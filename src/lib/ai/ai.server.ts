/**
 * Every AI call goes through here (FR-A1). Adapted from Risen's
 * callOpenRouter (src/lib/ai/openrouter.server.ts, FRD 12.4):
 *   - any OpenAI-compatible chat API: AI_BASE_URL + AI_API_KEY (FR-A2);
 *   - models from the org's override, else AI_MODEL / AI_FALLBACK_MODEL;
 *   - structured JSON output with a schema, stepping down to plain JSON mode
 *     and then to "JSON asked for in the prompt" when a model can't do it
 *     (the reply is validated with zod either way, reply-contract.ts);
 *   - primary model, then one fallback; a timeout per attempt;
 *   - every attempt logged to ai_calls with tokens and cost.
 * Risen's image functions, model tables and OpenRouter-only headers are not copied.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { ChatMessage } from "@/lib/convo/prompt";
import { estimateCostUsd, type ModelPrice } from "./pricing";

/**
 * Prices (USD per 1M tokens) for the models this app is set up with. Risen's
 * pricing.ts is copied as-is, so these live here. Groq's published rates for
 * the gpt-oss models; a free tier costs nothing, but the spend cap (FR-A3)
 * still counts what the calls WOULD cost, so the cap works the same on a paid plan.
 * An unknown model is costed at pricing.ts's deliberately high FALLBACK_PRICE.
 */
const EXTRA_PRICES: Record<string, ModelPrice> = {
  "openai/gpt-oss-120b": { input: 0.15, output: 0.6 },
  "openai/gpt-oss-20b": { input: 0.075, output: 0.3 },
  "qwen/qwen3.8-27b": { input: 0.29, output: 0.59 },
};

type Usage = { prompt_tokens: number; completion_tokens: number };
type Mode = "json_schema" | "json_object" | "prompt";

export type AiOk = { ok: true; content: string; model: string; usage: Usage };
export type AiFail = { ok: false; error: string };

export class AiConfigError extends Error {}

function config() {
  const baseUrl = process.env.AI_BASE_URL?.trim().replace(/\/+$/, "");
  const apiKey = process.env.AI_API_KEY?.trim();
  const model = process.env.AI_MODEL?.trim();
  if (!baseUrl || !apiKey || !model) throw new AiConfigError("AI_BASE_URL, AI_API_KEY and AI_MODEL must be set in .env");
  return { baseUrl, apiKey, model, fallback: process.env.AI_FALLBACK_MODEL?.trim() || null };
}

export function aiConfigured(): boolean {
  try {
    config();
    return true;
  } catch {
    return false;
  }
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function callOnce(args: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  schema?: Record<string, unknown>;
  schemaName: string;
  mode: Mode;
  maxTokens: number;
  timeoutMs: number;
  reasoningLow: boolean;
}): Promise<{ content: string; model: string; usage: Usage }> {
  const body: Record<string, unknown> = {
    model: args.model,
    messages: args.messages,
    temperature: 0.2,
    max_tokens: args.maxTokens,
  };
  if (args.reasoningLow) body.reasoning_effort = "low";
  if (args.schema && args.mode === "json_schema") {
    body.response_format = { type: "json_schema", json_schema: { name: args.schemaName, strict: true, schema: args.schema } };
  } else if (args.schema && args.mode === "json_object") {
    body.response_format = { type: "json_object" };
  }
  let res: Response;
  let raw: string;
  try {
    res = await fetch(`${args.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${args.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(args.timeoutMs),
    });
    raw = await res.text();
  } catch (e) {
    const name = (e as Error).name;
    throw new Error(name === "TimeoutError" || name === "AbortError" ? `timed out after ${args.timeoutMs} ms` : `unreachable: ${(e as Error).message}`);
  }
  let json: {
    model?: string;
    choices?: Array<{ message?: { content?: string | null } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    error?: { message?: string };
  } = {};
  try {
    json = JSON.parse(raw);
  } catch {
    /* not JSON */
  }
  if (!res.ok) throw new HttpError(res.status, `${res.status}: ${json.error?.message ?? raw.slice(0, 300)}`);
  const content = json.choices?.[0]?.message?.content ?? "";
  if (!content.trim()) throw new Error("empty response");
  return {
    content,
    model: json.model || args.model,
    usage: { prompt_tokens: json.usage?.prompt_tokens ?? 0, completion_tokens: json.usage?.completion_tokens ?? 0 },
  };
}

/** USD → cents, for ai_calls.cost_cents. */
export function costCents(model: string, usage: Usage): number {
  const price = EXTRA_PRICES[model] ?? EXTRA_PRICES[model.split(":")[0]] ?? null;
  return Math.round(estimateCostUsd(model, usage, price) * 100 * 10_000) / 10_000;
}

async function logCall(row: {
  orgId: string;
  conversationId: string | null;
  task: string;
  model: string;
  usage: Usage;
  latencyMs: number;
  ok: boolean;
  error?: string;
}) {
  const { error } = await supabaseAdmin.from("ai_calls").insert({
    org_id: row.orgId,
    conversation_id: row.conversationId,
    task: row.task,
    model: row.model,
    prompt_tokens: row.usage.prompt_tokens,
    completion_tokens: row.usage.completion_tokens,
    cost_cents: row.ok ? costCents(row.model, row.usage) : 0,
    latency_ms: row.latencyMs,
    ok: row.ok,
    error: row.error?.slice(0, 1000) ?? null,
  });
  if (error) console.error("[ai] could not log the call:", error.message);
}

/** A 400 that means "this model doesn't take that option": step down instead of failing over. */
function unsupportedOption(e: unknown): "response_format" | "reasoning" | null {
  if (!(e instanceof HttpError) || e.status !== 400) return null;
  if (/reasoning/i.test(e.message)) return "reasoning";
  if (/response_format|json_schema|json_object|structured|schema/i.test(e.message)) return "response_format";
  return null;
}

export async function callAi(args: {
  orgId: string;
  conversationId?: string | null;
  task: string;
  messages: ChatMessage[];
  schema?: Record<string, unknown>;
  schemaName?: string;
  /** The org's own model choice (orgs.ai_model / ai_fallback_model), FR-A2. */
  modelOverride?: string | null;
  fallbackOverride?: string | null;
  maxTokens?: number;
  /** Per attempt. */
  timeoutMs?: number;
}): Promise<AiOk | AiFail> {
  const cfg = config();
  const primary = args.modelOverride?.trim() || cfg.model;
  const fallback = args.fallbackOverride?.trim() || cfg.fallback;
  const models = [primary, ...(fallback && fallback !== primary ? [fallback] : [])];
  const errors: string[] = [];

  for (const model of models) {
    let mode: Mode = args.schema ? "json_schema" : "prompt";
    let reasoningLow = /gpt-oss/i.test(model);
    for (let step = 0; step < 4; step++) {
      const t0 = Date.now();
      try {
        const r = await callOnce({
          baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model, messages: args.messages, schema: args.schema,
          schemaName: args.schemaName ?? "result", mode, maxTokens: args.maxTokens ?? 1500,
          timeoutMs: args.timeoutMs ?? 20_000, reasoningLow,
        });
        await logCall({ orgId: args.orgId, conversationId: args.conversationId ?? null, task: args.task, model: r.model, usage: r.usage, latencyMs: Date.now() - t0, ok: true });
        return { ok: true, content: r.content, model: r.model, usage: r.usage };
      } catch (e) {
        const message = (e as Error).message;
        await logCall({ orgId: args.orgId, conversationId: args.conversationId ?? null, task: args.task, model, usage: { prompt_tokens: 0, completion_tokens: 0 }, latencyMs: Date.now() - t0, ok: false, error: `${mode}: ${message}` });
        const unsupported = unsupportedOption(e);
        if (unsupported === "reasoning" && reasoningLow) {
          reasoningLow = false;
          continue;
        }
        if (unsupported === "response_format" && mode !== "prompt") {
          mode = mode === "json_schema" ? "json_object" : "prompt";
          continue;
        }
        errors.push(`${model}: ${message}`);
        break; // next model
      }
    }
  }
  return { ok: false, error: errors.join(" | ").slice(0, 1000) };
}
