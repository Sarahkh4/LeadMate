/**
 * MoFu pre-screener question model and pass/fail evaluation — FRS-PROD-013 §3.
 *
 * The interstitial pre-screener is a light-touch micro-quiz (2–4 questions)
 * whose only job is to filter OBVIOUS fails before handing the visitor to the
 * sponsor's full protocol screener. It is deliberately not a protocol screener
 * itself: every question here is one an untrained visitor can answer in a
 * second, and a `pass` means "worth the sponsor's screener", never "eligible".
 *
 * Evaluation is a pure function in a client-safe module so the quiz can branch
 * instantly in the browser AND the server can re-decide authoritatively on
 * submit. Both must agree, and the only way to guarantee that is one
 * implementation. The server's verdict is the one that picks the destination —
 * a client that lies about its answers gets the fail path, not a free handoff.
 *
 * The per-question rules now live in `@/lib/screening/core`, shared with the
 * clinical-trial screener. What stays here is this quiz's own TRAVERSAL — flat,
 * every question judged, any failure or blank fatal — which is deliberately
 * different from the screener's and must remain so.
 */
import {
  NONE_VALUE as SHARED_NONE_VALUE,
  ZIP_RE,
  judgeBoolean,
  judgeChoice,
  judgeNumber,
  judgeZip,
} from "@/lib/screening/core";

/* ---------------------------------------------------------------- questions */

/** Lower and upper bound on the question count, per the FRS. */
export const MIN_QUESTIONS = 2;
export const MAX_QUESTIONS = 4;

/**
 * The option value a multi-select uses for "none of these".
 *
 * An untouched multi-select and a deliberate "none" are indistinguishable from
 * an empty answer, and "none" is frequently the qualifying answer on an
 * exclusion question, so it has to be a real selectable value rather than an
 * inference.
 *
 * The evaluator needs no special case for it. Left unauthored it is an unknown
 * option value, which already resolves to `unanswered` -> fail; authored as a
 * disqualifying option it fails through the normal path and is recorded in
 * `failedQuestionIds`, which is the more useful signal of the two. The UI
 * synthesises the choice only when the author has not written one, so a
 * question never shows two of them.
 *
 * Re-exported from the shared core rather than declared here, so the two
 * evaluators cannot drift on what "none" means.
 */
export const NONE_VALUE = SHARED_NONE_VALUE;

export type PrescreenerOption = {
  /** Stable value stored in the answer. Never renamed once published. */
  value: string;
  label: string;
  /**
   * Selecting this option disqualifies the visitor. On a `multi` question any
   * one disqualifying selection fails — a pre-screener exists to catch the
   * obvious exclusion, and "I also selected something harmless" does not
   * un-exclude it.
   */
  disqualifies?: boolean;
};

export type PrescreenerQuestion =
  | {
      id: string;
      type: "boolean";
      prompt: string;
      help?: string | null;
      /** Which answer disqualifies. Most screening questions fail on "no". */
      disqualifyOn: "yes" | "no";
    }
  | {
      id: string;
      type: "single" | "multi";
      prompt: string;
      help?: string | null;
      options: PrescreenerOption[];
    }
  | {
      id: string;
      type: "number";
      prompt: string;
      help?: string | null;
      /** Inclusive qualifying range. Outside it (either side) disqualifies. */
      min?: number | null;
      max?: number | null;
      unit?: string | null;
    }
  | {
      id: string;
      type: "zip";
      prompt: string;
      help?: string | null;
      /**
       * Qualifying 5-digit ZIPs. Empty means the question is informational and
       * cannot fail — geography is then enforced by the sponsor's screener,
       * which is the honest default when we have no ZIP list from the packet.
       */
      zips?: string[];
    };

export type PrescreenerAnswer = string | string[] | number | boolean | null;
export type PrescreenerAnswers = Record<string, PrescreenerAnswer>;

/* --------------------------------------------------------------- evaluation */

export type PrescreenerOutcome = "pass" | "fail";

export type PrescreenerVerdict = {
  outcome: PrescreenerOutcome;
  /** Ids of the questions that disqualified, in question order. */
  failedQuestionIds: string[];
  /** Ids of required questions left blank. A blank answer never passes. */
  unansweredQuestionIds: string[];
};

/**
 * Decide one question. Returns `"unanswered"` when there is nothing to judge —
 * kept distinct from `"fail"` because the two need different copy: an
 * unanswered question is a prompt to finish the quiz, a failed one is a
 * redirect to the educational path.
 *
 * Every arm delegates to `@/lib/screening/core`. This function is now only the
 * mapping from THIS question union onto those shared rules; the rules
 * themselves are shared with the clinical screener so the two can never
 * disagree about a single answer.
 */
function judge(
  question: PrescreenerQuestion,
  answer: PrescreenerAnswer,
): "pass" | "fail" | "unanswered" {
  switch (question.type) {
    case "boolean":
      return judgeBoolean(answer, question.disqualifyOn);

    case "single":
    case "multi":
      return judgeChoice(answer, question.options);

    case "number":
      return judgeNumber(answer, { min: question.min, max: question.max });

    case "zip":
      return judgeZip(answer, question.zips);

    default:
      return "unanswered";
  }
}

/**
 * Evaluate the whole quiz. Every question is judged (rather than short-
 * circuiting on the first failure) so the record of WHY someone was
 * disqualified is complete — a screener that fails on two criteria is a
 * different targeting signal from one that fails on one, and that is the only
 * reason the ids are kept.
 *
 * All questions are required: a 2–4 question quiz has no room for optional
 * ones, and a blank answer resolves to `fail` so a partially-filled quiz can
 * never be replayed into a handoff.
 */
export function evaluatePrescreener(
  questions: PrescreenerQuestion[],
  answers: PrescreenerAnswers,
): PrescreenerVerdict {
  const failedQuestionIds: string[] = [];
  const unansweredQuestionIds: string[] = [];

  for (const question of questions) {
    const result = judge(question, answers[question.id] ?? null);
    if (result === "fail") failedQuestionIds.push(question.id);
    else if (result === "unanswered") unansweredQuestionIds.push(question.id);
  }

  const outcome: PrescreenerOutcome =
    failedQuestionIds.length === 0 && unansweredQuestionIds.length === 0 ? "pass" : "fail";

  return { outcome, failedQuestionIds, unansweredQuestionIds };
}

/* -------------------------------------------------------------- authoring */

/**
 * Validate a question set at authoring time. Returns the list of problems,
 * empty when the set is publishable. Kept next to the evaluator so a rule
 * cannot be added to one without the other being obvious.
 */
export function validateQuestions(questions: PrescreenerQuestion[]): string[] {
  const problems: string[] = [];

  if (questions.length < MIN_QUESTIONS || questions.length > MAX_QUESTIONS) {
    problems.push(
      `A pre-screener must have ${MIN_QUESTIONS}–${MAX_QUESTIONS} questions (got ${questions.length})`,
    );
  }

  const seen = new Set<string>();
  for (const [i, q] of questions.entries()) {
    const at = `question ${i + 1}`;
    if (!q.id || !/^[a-z0-9_]{1,40}$/.test(q.id)) {
      problems.push(`${at}: id must be lowercase alphanumeric/underscore (got "${q.id}")`);
    }
    if (seen.has(q.id)) problems.push(`${at}: duplicate id "${q.id}"`);
    seen.add(q.id);
    if (!q.prompt || q.prompt.trim().length < 3) problems.push(`${at}: prompt is required`);

    if (q.type === "single" || q.type === "multi") {
      if (!Array.isArray(q.options) || q.options.length < 2) {
        problems.push(`${at}: needs at least 2 options`);
      } else {
        const values = new Set<string>();
        for (const o of q.options) {
          if (!o.value) problems.push(`${at}: an option is missing its value`);
          if (values.has(o.value)) problems.push(`${at}: duplicate option value "${o.value}"`);
          values.add(o.value);
        }
        // A question on which nothing can fail cannot filter anyone. It is
        // allowed (intent capture is a legitimate use) but it should be a
        // deliberate choice, so it is reported.
        if (!q.options.some((o) => o.disqualifies)) {
          problems.push(`${at}: no option disqualifies — this question cannot filter anyone`);
        }
      }
    }
    if (q.type === "number") {
      if (q.min == null && q.max == null) {
        problems.push(`${at}: a number question needs a min, a max, or both`);
      } else if (q.min != null && q.max != null && q.min > q.max) {
        problems.push(`${at}: min (${q.min}) is greater than max (${q.max})`);
      }
    }
    if (q.type === "zip" && q.zips?.some((z) => !ZIP_RE.test(z))) {
      problems.push(`${at}: every targeted ZIP must be 5 digits`);
    }
  }

  return problems;
}
