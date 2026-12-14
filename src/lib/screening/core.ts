/**
 * Shared screening primitives — the per-question judgement rules that the MoFu
 * pre-screener and the full clinical-trial screener must agree on.
 *
 * ===========================================================================
 * WHY THIS FILE EXISTS
 * ===========================================================================
 * There are now two things in this codebase that ask a visitor questions and
 * decide whether the answers qualify them:
 *
 *   - `src/lib/trials/prescreener-logic.ts` — the 2–4 question MoFu
 *     interstitial. Flat, unweighted, every question judged, any failure fatal.
 *   - `src/lib/screeners/evaluator.ts` — the 5–10 question protocol screener.
 *     Branching, weighted, with a third `review` outcome.
 *
 * Their TRAVERSALS are deliberately different and must stay that way. But
 * "does this one answer qualify?" is the same question in both, and the day
 * they disagree about it is the day a visitor passes one and fails the other
 * on identical input. So the per-question rules live here, once.
 *
 * Pure, client-safe, zero imports: both evaluators run in the browser for
 * instant feedback and on the server for the verdict that actually counts.
 *
 * ===========================================================================
 * THREE RULES THAT LOOK LIKE BUGS AND ARE NOT
 * ===========================================================================
 * Each was a deliberate choice in the pre-screener. They are preserved here
 * verbatim, because "tidying" any of them changes who qualifies:
 *
 *  1. **An unknown option value is `unanswered`, not `pass`.** It means the
 *     option list changed under a stale client. Guessing in the visitor's
 *     favour would hand the sponsor a lead screened against questions that no
 *     longer exist.
 *  2. **An empty ZIP allow-list passes.** The question is informational and
 *     cannot fail — the honest default when no ZIP list came with the packet,
 *     since geography is then enforced downstream.
 *  3. **A `multi` fails on any one disqualifying selection.** "I also selected
 *     something harmless" does not un-exclude an exclusion.
 *
 * Pinned by `scripts/check-screening-core.ts`, which replays golden
 * pre-screener fixtures and requires byte-identical verdicts to the ones the
 * pre-screener produced before this extraction.
 */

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
 * disqualifying option it fails through the normal path and is recorded, which
 * is the more useful signal of the two.
 */
export const NONE_VALUE = "__none";

/** A US ZIP is exactly five digits here. ZIP+4 is never stored or matched. */
export const ZIP_RE = /^\d{5}$/;

/** Every answer shape either evaluator can hold. */
export type ScreeningAnswer = string | string[] | number | boolean | null;
export type ScreeningAnswers = Record<string, ScreeningAnswer>;

/**
 * The verdict on ONE question.
 *
 * `unanswered` is kept distinct from `fail` because the two need different
 * copy and different handling: an unanswered question is a prompt to finish,
 * a failed one is a routing decision. The pre-screener treats both as fatal;
 * the screener does not, which is precisely why the distinction cannot be
 * collapsed here.
 */
export type Judgement = "pass" | "fail" | "unanswered";

/** An option on a choice question. `value` is the data contract; never renamed. */
export type ScreeningOption = {
  value: string;
  label: string;
  /** Selecting this option disqualifies the visitor. */
  disqualifies?: boolean;
};

/**
 * Normalise any answer into the string array the choice rules work on.
 *
 * `""` collapses to an empty array on purpose: an empty string is what an
 * untouched control submits, and it must not become the one-element array
 * `[""]`, which would then read as "answered with an unknown value".
 */
export function asArray(value: ScreeningAnswer): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (value === null || value === undefined || value === "") return [];
  return [String(value)];
}

/**
 * A yes/no question.
 *
 * Accepts the boolean and the string forms, because a radio group submits
 * `"yes"` while a programmatic caller submits `true`, and both reach this
 * function. Anything that is neither is `unanswered` rather than a guess.
 *
 * `disqualifyOn: null` means NEITHER answer disqualifies — the question exists
 * to route the patient down a branch, not to exclude them. SOP-CLIN-004's
 * worked example is exactly this shape: "Do you have a sore on your foot?"
 * decides which questions come next and excludes nobody by itself. Without
 * this, such a question has to be authored as disqualifying on one of the two
 * answers, which is a lie the evaluator would then act on.
 */
export function judgeBoolean(
  answer: ScreeningAnswer,
  disqualifyOn: "yes" | "no" | null,
): Judgement {
  if (answer === null || answer === undefined || answer === "") return "unanswered";
  const yes = answer === true || answer === "yes" || answer === "true";
  const no = answer === false || answer === "no" || answer === "false";
  if (!yes && !no) return "unanswered";
  if (disqualifyOn === null) return "pass";
  const said: "yes" | "no" = yes ? "yes" : "no";
  return said === disqualifyOn ? "fail" : "pass";
}

/**
 * A single- or multi-select question.
 *
 * Rule 1 above lives here: selections that match no authored option are
 * discarded, and if NOTHING survives that filter the question is `unanswered`.
 * A stale client is not a qualified visitor.
 */
export function judgeChoice(
  answer: ScreeningAnswer,
  options: readonly ScreeningOption[],
): Judgement {
  const selected = asArray(answer);
  if (selected.length === 0) return "unanswered";
  const known = selected.filter((v) => options.some((o) => o.value === v));
  if (known.length === 0) return "unanswered";
  const disqualifying = options.filter((o) => o.disqualifies).map((o) => o.value);
  return known.some((v) => disqualifying.includes(v)) ? "fail" : "pass";
}

/**
 * A numeric question with an inclusive qualifying range.
 *
 * Outside the range on either side is a `fail`, not an `unanswered` — the
 * visitor answered, the answer excludes them. Only an unparseable value is
 * `unanswered`. The screener's borderline band is applied by its own evaluator
 * on top of this verdict; this function has no opinion about tolerance,
 * because the pre-screener has none.
 */
export function judgeNumber(
  answer: ScreeningAnswer,
  range: { min?: number | null; max?: number | null },
): Judgement {
  const n = typeof answer === "number" ? answer : Number.parseFloat(String(answer ?? ""));
  if (!Number.isFinite(n)) return "unanswered";
  if (range.min != null && n < range.min) return "fail";
  if (range.max != null && n > range.max) return "fail";
  return "pass";
}

/**
 * A ZIP question against an allow-list.
 *
 * Rule 2 above lives here: an empty or absent list means the question is
 * informational and cannot fail. A malformed ZIP is `unanswered`, never a
 * `fail`, because we cannot claim someone is out of area when we could not
 * read where they are.
 */
export function judgeZip(answer: ScreeningAnswer, zips?: readonly string[]): Judgement {
  const zip = String(answer ?? "").trim();
  if (!ZIP_RE.test(zip)) return "unanswered";
  const list = zips ?? [];
  if (list.length === 0) return "pass";
  return list.includes(zip) ? "pass" : "fail";
}
