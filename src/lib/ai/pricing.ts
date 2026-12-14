/**
 * Per-million-token pricing for the models we route through OpenRouter.
 * (Copied from Risen; trimmed to the OpenAI and Google entries.)
 *
 * THE LOOKUP USED TO WALK PREFIXES, AND THAT IS A MONEY BUG.
 *
 * A model missing from the table fell through to "pick the first key this id
 * starts with". So `google/gemini-2.5-flash-image` was priced as
 * `google/gemini-2.5-flash` -- a different model, in a different modality,
 * selected because its name happens to be a prefix.
 *
 * Measured against OpenRouter on 2026-12-06, that particular substitution is
 * currently HARMLESS: both are $0.30 in / $2.50 out per 1M. (The plan recorded
 * it as an undercount; it is not. It is right by coincidence, which is worse
 * than being wrong in a legible way, because nothing signals when the
 * coincidence ends.)
 *
 * The next image model shows what the mechanism actually costs.
 * `google/gemini-3.1-flash-image-preview` is a prefix of nothing in this
 * table, so it falls to the "mid-tier sonnet" default of $3 / $15 against a
 * real $0.50 / $3.00 -- six times over on input, five on output.
 *
 * So: exact match, then the same id without a `:free` / `:beta` variant tag,
 * then nothing. A price is never inherited from a model whose name merely
 * starts the same way. Where the id is genuinely unknown the caller gets null
 * from `priceFor` and decides -- a log line may fall back, a spend cap must
 * refuse.
 *
 * This static table is now the FALLBACK, not the source. Live prices come from
 * the synced `ai_models` table (337 models) via `model-prices.server.ts`; these
 * 11 are a December 2024 snapshot kept only for callers with no database
 * handle and for when the sync is unreachable.
 */
export type ModelPrice = { input: number; output: number };

const PRICING: Record<string, ModelPrice> = {
  "openai/gpt-4o": { input: 2.5, output: 10.0 },
  "openai/gpt-4o-mini": { input: 0.15, output: 0.6 },
  "openai/gpt-5": { input: 5.0, output: 15.0 },
  "google/gemini-2.0-flash": { input: 0.1, output: 0.4 },
  "google/gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "google/gemini-2.5-pro": { input: 1.25, output: 10.0 },
};

/**
 * What an unpriced model is billed at when a cost MUST be a number.
 *
 * Named rather than inlined so it is greppable: every figure derived from it
 * is a guess, and anything that enforces a budget should be asking `priceFor`
 * and refusing instead.
 */
export const FALLBACK_PRICE: ModelPrice = { input: 3.0, output: 15.0 };

/** Model ids seen with no known price, so each is warned about once. */
const warned = new Set<string>();

/**
 * The known price for a model, or null.
 *
 * Exact id first; then the id with its variant tag removed, because
 * `openai/gpt-4o:beta` is the same model at the same price as
 * `openai/gpt-4o`. Nothing else. In particular a longer id is
 * never served by a shorter key it happens to start with.
 */
export function priceFor(model: string): ModelPrice | null {
  if (PRICING[model]) return PRICING[model];
  const base = model.split(":")[0];
  return PRICING[base] ?? null;
}

/**
 * Cost in USD for a call.
 *
 * `price` is the resolved live price where the caller has one (see
 * `model-prices.server.ts`). Without it this falls back to the static table
 * and then to FALLBACK_PRICE, warning once per unknown model so an unpriced
 * model becomes visible instead of silently costed as a Sonnet.
 */
export function estimateCostUsd(
  model: string,
  usage: { prompt_tokens: number; completion_tokens: number },
  price?: ModelPrice | null,
): number {
  let p = price ?? priceFor(model);
  if (!p) {
    if (!warned.has(model)) {
      warned.add(model);
      console.warn(
        `[ai] no price for "${model}" — costing it at the fallback rate. ` +
          `Add it to ai/pricing.ts, or run the AI matrix sync so ai_models carries it.`,
      );
    }
    p = FALLBACK_PRICE;
  }
  const cost = (usage.prompt_tokens * p.input + usage.completion_tokens * p.output) / 1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export function formatUsd(usd: number): string {
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}
