/**
 * A campaign's script (FRD 4: questions, FAQ, tone, hand-off) and the pure
 * decision of what happens after each lead reply (FRD 5.2, 5.3).
 *
 * Code decides qualification, not the AI: answers go through Risen's
 * evaluator (screeners/evaluator.ts, copied unchanged), and the AI's `action`
 * is only a suggestion. Pure: pinned by scripts/check-convo-rules.ts.
 */
import { z } from "zod";
import type { ScreeningAnswer, ScreeningAnswers } from "@/lib/screening/core";
import { evaluateScreener, traverse } from "@/lib/screeners/evaluator";
import type { PublishedVersion, ScoringConfig, ScreenerQuestion, ScreenerVerdict } from "@/lib/screeners/types";
import type { Validated } from "./reply-contract";

export type FaqEntry = { q: string; a: string };
export const faqSchema = z.array(z.object({ q: z.string().trim().min(1), a: z.string().trim().min(1) }));

/** Default scoring: a fatal question fails at once; 25 points of majors fails; 5 of minors asks for review. */
export const DEFAULT_SCORING: ScoringConfig = { reviewAt: 5, failAt: 25 };

export type Script = {
  questions: ScreenerQuestion[];
  faq: FaqEntry[];
  scoring: ScoringConfig;
};

/** campaign_versions row → Script (bad JSON becomes an empty, safe script). */
export function scriptFromVersion(row: { questions: unknown; faq: unknown; rules: unknown }): Script {
  const questions = Array.isArray(row.questions) ? (row.questions as ScreenerQuestion[]) : [];
  const faq = faqSchema.safeParse(row.faq);
  const rules = (row.rules ?? {}) as Partial<ScoringConfig>;
  return {
    questions,
    faq: faq.success ? faq.data : [],
    scoring: {
      ...DEFAULT_SCORING,
      ...(typeof rules.reviewAt === "number" ? { reviewAt: rules.reviewAt } : {}),
      ...(typeof rules.failAt === "number" ? { failAt: rules.failAt } : {}),
    },
  };
}

/**
 * Answer names Risen's engine computes itself (screeners/derive.ts): an answer
 * stored under one of these is REPLACED by the computed value, so a question
 * with this id could never be answered. Ask "age_years", not "age".
 */
export const RESERVED_QUESTION_IDS = ["age", "bmi", "state"] as const;

/** Problems that make a script unsafe to run; the campaign editor refuses to save them. */
export function scriptProblems(script: Script): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const q of script.questions) {
    if ((RESERVED_QUESTION_IDS as readonly string[]).includes(q.id)) {
      problems.push(`Question id "${q.id}" is reserved (it is calculated automatically). Use another id, e.g. "${q.id}_answer".`);
    }
    if (seen.has(q.id)) problems.push(`Question id "${q.id}" is used twice.`);
    seen.add(q.id);
  }
  return problems;
}

export function versionOf(script: Script): PublishedVersion {
  return { questions: script.questions, demographics: [], scoring: script.scoring };
}

export type Progress =
  | { state: "collecting"; nextQuestion: ScreenerQuestion; remaining: number; verdict: ScreenerVerdict }
  | { state: "done"; outcome: "pass" | "fail" | "review"; verdict: ScreenerVerdict };

/**
 * Where the answers stand. A disqualifying answer ends it at once (FRD 14
 * test 8: "with no further texts"); otherwise the next question the branch
 * walk reaches that has no answer yet; otherwise the evaluator's verdict.
 */
export function progressOf(script: Script, answers: ScreeningAnswers, asOf = new Date()): Progress {
  const verdict = evaluateScreener(versionOf(script), answers, { asOf });
  if (verdict.outcome === "fail" && (verdict.fatalQuestionIds.length > 0 || verdict.terminal === "TY-DQ")) {
    return { state: "done", outcome: "fail", verdict };
  }
  const { visited } = traverse(script.questions, answers);
  // Open = no answer yet, OR the evaluator itself counts it unanswered (an
  // answer it discarded must never let a lead pass).
  const evaluatorOpen = new Set(verdict.unansweredQuestionIds);
  const open = visited.filter((id) => {
    const a = answers[id];
    const q = script.questions.find((x) => x.id === id);
    if (!q || q.type === "derived") return false;
    return evaluatorOpen.has(id) || a === undefined || a === null || a === "" || (Array.isArray(a) && a.length === 0);
  });
  if (open.length > 0) {
    const nextQuestion = script.questions.find((q) => q.id === open[0])!;
    return { state: "collecting", nextQuestion, remaining: open.length, verdict };
  }
  return { state: "done", outcome: verdict.outcome, verdict };
}

// ── What to do after one lead reply ─────────────────────────────────────────

export type Plan = {
  /** Texts to queue, in order. */
  send: Array<{ body: string; kind: "reply" | "result"; author: "ai" | "system" }>;
  status: "active" | "needs_human" | "qualified" | "disqualified";
  verdict: "pass" | "fail" | "review" | null;
  answers: ScreeningAnswers;
  /** Why a person is needed, for the inbox. */
  needsHumanReason: string | null;
  /** Hand-off: write the AI summary and notify staff. */
  handoff: "qualified" | "review" | "escalated" | null;
};

export type CampaignTexts = { passText: string; failText: string; bookingUrl: string | null };

const DEFAULT_PASS_BOOKING = "Great news, it looks like you may be a fit. Pick a time that suits you here: {booking_url}";
const DEFAULT_PASS_CALL = "Great news, it looks like you may be a fit. A member of our team will call you soon.";
const DEFAULT_FAIL = "Thank you for your answers. This one isn't a fit right now, but we appreciate your time.";

export function passMessage(t: CampaignTexts): string {
  const template = t.passText.trim() || (t.bookingUrl ? DEFAULT_PASS_BOOKING : DEFAULT_PASS_CALL);
  if (t.bookingUrl) {
    return template.includes("{booking_url}") ? template.replaceAll("{booking_url}", t.bookingUrl) : `${template} ${t.bookingUrl}`;
  }
  return template.replaceAll("{booking_url}", "").replace(/\s+/g, " ").trim();
}
export function failMessage(t: CampaignTexts): string {
  return t.failText.trim() || DEFAULT_FAIL;
}

/**
 * The decision after one lead reply, given the AI's validated output (or its
 * rejection) and the answers so far. The AI's `action` is a suggestion only.
 */
export function planTurn(args: {
  script: Script;
  answersSoFar: ScreeningAnswers;
  validated: Validated;
  texts: CampaignTexts;
  asOf?: Date;
}): Plan {
  const { script, texts } = args;
  const base: Omit<Plan, "status" | "send"> = {
    verdict: null,
    answers: { ...args.answersSoFar },
    needsHumanReason: null,
    handoff: null,
  };

  // FR-A4: an output we don't trust is not sent; a person takes over.
  if (!args.validated.ok) {
    return { ...base, status: "needs_human", send: [], needsHumanReason: `AI reply not sent: ${args.validated.why}${args.validated.detail ? ` (${args.validated.detail})` : ""}` };
  }
  const v = args.validated;
  const answers: ScreeningAnswers = { ...args.answersSoFar };
  for (const [id, value] of Object.entries(v.answers)) answers[id] = value as ScreeningAnswer;
  const progress = progressOf(script, answers, args.asOf);

  if (progress.state === "done" && progress.outcome === "fail") {
    return { ...base, answers, verdict: "fail", status: "disqualified", send: [{ body: failMessage(texts), kind: "result", author: "system" }] };
  }
  if (progress.state === "done" && progress.outcome === "pass") {
    return {
      ...base, answers, verdict: "pass", status: "qualified", handoff: "qualified",
      send: [{ body: passMessage(texts), kind: "result", author: "system" }],
    };
  }
  if (progress.state === "done" && progress.outcome === "review") {
    return {
      ...base, answers, verdict: "review", status: "needs_human", handoff: "review",
      needsHumanReason: "Answers need a person to review",
      send: [{ body: "Thank you. A member of our team will look at your answers and get back to you.", kind: "result", author: "system" }],
    };
  }

  // Still collecting. The AI's own words go out unless it flagged a person.
  const reply = { body: v.reply.reply, kind: "reply" as const, author: "ai" as const };
  if (v.reply.action === "escalate" || v.reply.intent === "angry" || v.reply.intent === "wrong_number") {
    return {
      ...base, answers, status: "needs_human", handoff: "escalated",
      needsHumanReason: v.reply.intent === "wrong_number" ? "Says wrong number" : v.reply.intent === "angry" ? "Lead seems upset" : `Asked something outside the FAQ${v.reply.reason ? `: ${v.reply.reason}` : ""}`,
      send: [reply],
    };
  }
  // The AI's "disqualify" is ignored: only the evaluator above can fail a lead.
  if (v.reply.intent === "not_interested") {
    // The lead declined. Close politely; a person can reopen it.
    return { ...base, answers, status: "disqualified", send: [reply] };
  }
  return { ...base, answers, status: "active", send: [reply] };
}
