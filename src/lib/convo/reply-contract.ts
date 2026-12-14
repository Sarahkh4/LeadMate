/**
 * The AI reply contract (FRD section 8) and the code that refuses to trust it
 * (FR-A4, FR-A5, FR-A6). Pure: pinned by scripts/check-convo-rules.ts.
 *
 * "Drop, don't repair" (Risen's normaliseDraftedQuestions approach): a reply
 * that breaks a rule is NOT edited into shape and sent. It is dropped, and the
 * conversation goes to a person. Only harmless typography is tidied (curly
 * quotes, dashes, emoji), because each of those flips a text to 70-character
 * segments without changing a word.
 */
import { z } from "zod";
import { judgeBoolean, judgeChoice, judgeNumber, judgeZip, type ScreeningAnswer } from "@/lib/screening/core";
import type { ScreenerQuestion } from "@/lib/screeners/types";
import { finalizeSmsBody, tidySmsText } from "@/lib/sms/rules";

export const INTENTS = ["answering", "question", "not_interested", "wrong_number", "angry", "other"] as const;
export const ACTIONS = ["none", "handoff", "book", "disqualify", "escalate"] as const;
export type Intent = (typeof INTENTS)[number];
export type Action = (typeof ACTIONS)[number];

/** FR-M3: the most a finished text (prefix + reply + any STOP line) may be. */
export const MAX_SMS_CHARS = 320;
/** What the AI is asked to aim for, so a finished text fits in 2 segments (306 GSM-7 chars). */
export const TARGET_SMS_CHARS = 306;

/** JSON Schema sent with the request (structured output). Mirrors section 8. */
export const REPLY_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reply", "extracted_answers", "intent", "action", "reason"],
  properties: {
    reply: { type: "string", description: "The text to send the lead. No brand name prefix, no opt-out line." },
    extracted_answers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question_id", "value"],
        properties: {
          question_id: { type: "string" },
          value: {
            anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: { type: "string" } }],
          },
        },
      },
    },
    intent: { type: "string", enum: [...INTENTS] },
    action: { type: "string", enum: [...ACTIONS] },
    reason: { type: "string", description: "Short, for staff only." },
  },
} as const;

const replySchema = z.object({
  reply: z.string(),
  extracted_answers: z
    .array(z.object({ question_id: z.string(), value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]) }))
    .default([]),
  intent: z.enum(INTENTS),
  action: z.enum(ACTIONS),
  reason: z.string().default(""),
});
export type AiReply = z.infer<typeof replySchema>;

// ── Typography: tidied, not judged ──────────────────────────────────────────
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]|\u{FE0F}|\u{200D}/gu;
export function tidyTypography(s: string): string {
  return s
    .replace(EMOJI_RE, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...");
}

// ── FR-A4 content checks ────────────────────────────────────────────────────
const URL_RE = /\bhttps?:\/\/[^\s<>"']+|\bwww\.[^\s<>"']+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|co|us|info|biz|ly|me|app|health|link|site|online|xyz)\b(?:\/[^\s<>"']*)?/gi;
const PRICE_RE = /\$\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:dollars|usd|bucks)\b|\b(?:paid|pays|payment of|compensat\w*|stipend)\b[^.?!]*\d/gi;
const DIAGNOSIS_RE = /\b(?:diagnos\w*|you (?:have|might have|probably have|likely have|may have) (?:a |an )?[a-z]+(?:itis|osis|disease|syndrome|disorder|tear|cancer)|cure[sd]?|treatment will)\b/gi;
const GUARANTEE_RE = /\b(?:guarantee\w*|promise[sd]?|100\s?%|definitely (?:qualify|eligible|accepted)|you(?:'re| are) (?:accepted|approved|eligible))\b/gi;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const urlKey = (u: string) => norm(u).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/.,;:!?)]+$/, "");

export type ReplyContext = {
  /** All the questions of the campaign version, for answer ids and types. */
  questions: readonly ScreenerQuestion[];
  /** Approved FAQ answers: the only facts the AI may state (FR-A5). */
  faq: readonly { q: string; a: string }[];
  bookingUrl: string | null;
  brandName: string;
  /** Will this text be the conversation's first outgoing one? Then the STOP line is added. */
  firstText: boolean;
};

export type Rejection =
  | "unparseable"
  | "bad_shape"
  | "empty_reply"
  | "too_long"
  | "foreign_url"
  | "price_not_in_faq"
  | "diagnosis_not_in_faq"
  | "guarantee_not_in_faq"
  | "other_number";

export const REJECTION_TEXT: Record<Rejection, string> = {
  unparseable: "the AI's answer was not valid JSON",
  bad_shape: "the AI's answer did not match the reply contract",
  empty_reply: "the AI wrote an empty reply",
  too_long: "the AI's reply was too long for a text",
  foreign_url: "the AI's reply contained a link other than the booking link",
  price_not_in_faq: "the AI's reply mentioned money that isn't in the FAQ",
  diagnosis_not_in_faq: "the AI's reply sounded like medical advice",
  guarantee_not_in_faq: "the AI's reply made a promise or guarantee",
  other_number: "the AI's reply contained a phone number",
};

export type Validated =
  | { ok: true; reply: AiReply; body: string; answers: Record<string, ScreeningAnswer>; dropped: string[] }
  | { ok: false; why: Rejection; detail?: string };

/** Parse the model's raw text (or structured object) into the contract. */
export function parseAiReply(raw: unknown): { ok: true; value: AiReply } | { ok: false; why: "unparseable" | "bad_shape"; detail?: string } {
  let obj = raw;
  if (typeof raw === "string") {
    let s = raw.trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) s = fence[1].trim();
    try {
      obj = JSON.parse(s);
    } catch {
      return { ok: false, why: "unparseable" };
    }
  }
  const r = replySchema.safeParse(obj);
  if (!r.success) return { ok: false, why: "bad_shape", detail: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  return { ok: true, value: r.data };
}

/**
 * An extracted value, checked against the question's type (FRD 8: "checks
 * each value against the question type"). Returns the value to store, or
 * undefined when it doesn't fit (the answer is dropped, never guessed).
 */
export function coerceAnswer(q: ScreenerQuestion, value: unknown): ScreeningAnswer | undefined {
  switch (q.type) {
    case "boolean": {
      const v = typeof value === "string" ? value.trim().toLowerCase() : value;
      const b = v === true || v === "yes" || v === "true" || v === "y" ? true : v === false || v === "no" || v === "false" || v === "n" ? false : undefined;
      if (b === undefined) return undefined;
      return judgeBoolean(b, null) === "pass" ? b : undefined;
    }
    case "single":
    case "multi": {
      const raw = Array.isArray(value) ? value : [value];
      const picked: string[] = [];
      for (const r of raw) {
        // true/false for a Yes/No choice question is the same answer, not a guess
        // (real models do this, 2026-12-15). Anything vaguer is still dropped.
        const s = typeof r === "boolean" ? (r ? "yes" : "no") : String(r ?? "").trim().toLowerCase();
        const opt = q.options.find((o) => o.value.toLowerCase() === s) ?? q.options.find((o) => o.label.trim().toLowerCase() === s);
        if (!opt) return undefined;
        picked.push(opt.value);
      }
      if (picked.length === 0) return undefined;
      if (q.type === "single" && picked.length !== 1) return undefined;
      const out = q.type === "single" ? picked[0] : picked;
      return judgeChoice(out, q.options) === "unanswered" ? undefined : out;
    }
    case "number": {
      const n = typeof value === "number" ? value : Number.parseFloat(String(value ?? "").replace(/,/g, ""));
      if (!Number.isFinite(n)) return undefined;
      return judgeNumber(n, {}) === "pass" ? n : undefined;
    }
    case "zip": {
      const z5 = String(value ?? "").trim().slice(0, 5);
      return judgeZip(z5) === "unanswered" ? undefined : z5;
    }
    case "text":
    case "email":
    case "tel":
    case "date": {
      const s = String(value ?? "").trim();
      return s ? s.slice(0, "maxLength" in q && q.maxLength ? q.maxLength : 500) : undefined;
    }
    default:
      return undefined; // derived and consent questions are never answered by the AI
  }
}

/** The text that would actually go out (prefix + reply + STOP line on a first text). */
export function finishedBody(reply: string, ctx: Pick<ReplyContext, "brandName" | "firstText">): string {
  return finalizeSmsBody(reply, ctx.brandName, { stopLine: ctx.firstText });
}

export function validateAiReply(raw: unknown, ctx: ReplyContext): Validated {
  const parsed = parseAiReply(raw);
  if (!parsed.ok) return parsed;
  const reply = { ...parsed.value, reply: tidySmsText(tidyTypography(parsed.value.reply)) };

  if (!reply.reply) return { ok: false, why: "empty_reply" };
  const body = finishedBody(reply.reply, ctx);
  if (body.length > MAX_SMS_CHARS) return { ok: false, why: "too_long", detail: `${body.length} characters` };

  const faqText = norm(ctx.faq.map((f) => `${f.q} ${f.a}`).join(" "));
  const allowedUrl = ctx.bookingUrl ? urlKey(ctx.bookingUrl) : null;
  for (const m of reply.reply.match(URL_RE) ?? []) {
    if (!allowedUrl || urlKey(m) !== allowedUrl) return { ok: false, why: "foreign_url", detail: m };
  }
  // FR-A6: never text another number. No phone numbers in replies at all.
  if (/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/.test(reply.reply)) return { ok: false, why: "other_number" };
  const notInFaq = (re: RegExp) => (reply.reply.match(re) ?? []).find((m) => !faqText.includes(norm(m)));
  // Money is judged by its AMOUNTS: "It pays $50" is fine when the FAQ says "$50 per visit".
  const faqAmounts = new Set((faqText.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, "")));
  const price = (reply.reply.match(PRICE_RE) ?? []).find((m) => {
    const amounts = (m.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, ""));
    return amounts.length === 0 || amounts.some((n) => !faqAmounts.has(n));
  });
  if (price) return { ok: false, why: "price_not_in_faq", detail: price };
  const diag = notInFaq(DIAGNOSIS_RE);
  if (diag) return { ok: false, why: "diagnosis_not_in_faq", detail: diag };
  const promise = notInFaq(GUARANTEE_RE);
  if (promise) return { ok: false, why: "guarantee_not_in_faq", detail: promise };

  // Answers: only real question ids, only values that fit the question type.
  const byId = new Map(ctx.questions.map((q) => [q.id, q]));
  const answers: Record<string, ScreeningAnswer> = {};
  const dropped: string[] = [];
  for (const a of reply.extracted_answers) {
    const q = byId.get(a.question_id);
    const v = q ? coerceAnswer(q, a.value) : undefined;
    if (v === undefined) dropped.push(a.question_id);
    else answers[a.question_id] = v;
  }
  return { ok: true, reply, body, answers, dropped };
}
