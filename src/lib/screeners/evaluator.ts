/**
 * The clinical-trial screener evaluator: branch, judge, score, decide.
 *
 * Runs in the browser for instant feedback and on the server for the verdict
 * that actually counts. One implementation, because two would eventually
 * disagree and the disagreement would be invisible.
 *
 * ===========================================================================
 * THE LANDMINE, STATED FIRST BECAUSE IT IS THE WHOLE REASON THIS IS NOT A COPY
 * ===========================================================================
 * `evaluatePrescreener` judges EVERY question unconditionally and treats a
 * blank as fatal. That is correct for a 2–4 question quiz where every question
 * is asked of everyone.
 *
 * Port that loop into a branching screener and it fails every patient who took
 * a short path — because the questions the branch jumped over are blank, and
 * blank meant fail. The symptom is a 100% disqualification rate, which reads
 * exactly like strict protocol criteria. Nobody would look for a bug.
 *
 * So: `traverse` computes which questions were actually reached, and NOTHING
 * outside that set is judged, scored, or counted as unanswered. A question
 * nobody was asked cannot count against them. `check:screener-eval` asserts
 * this first, before anything else.
 *
 * ===========================================================================
 * TERMINATION IS AN AUTHORING RULE, NOT A RUNTIME GUARD
 * ===========================================================================
 * A branch target must be a strictly LATER question or a named terminal,
 * enforced by `authoring.ts` at publish time. Forward-only makes the walk O(n)
 * and acyclic by construction, so there is no visited-set cycle check here and
 * no way for a published screener to loop. The belt-and-braces `guard` below
 * exists only to make a hand-constructed fixture fail loudly in tests rather
 * than hang.
 *
 * ===========================================================================
 * THE DESTINATION IS ON THE ANSWER, NOT THE QUESTION
 * ===========================================================================
 * Real screener configs put Next Step and Score on the choice row — Offer 849's
 * Q2 sends "Yes" to question 3 and "No" to the DQ page. So the chosen option's
 * `next` is consulted first, and the question's `branch` rules only serve the
 * types that have no options to hang a destination on.
 *
 * ===========================================================================
 * DERIVED VALUES ARE OVERWRITTEN, NOT READ
 * ===========================================================================
 * Before any question is judged, `applyDerived` recomputes age and BMI from
 * the DOB and the height/weight answers and replaces whatever arrived. A POST
 * carrying `{"age": 40}` beside a 2010 date of birth is screened as sixteen.
 */
import { judgeBoolean, judgeChoice, judgeNumber, judgeZip } from "@/lib/screening/core";
import type { Judgement, ScreeningAnswers } from "@/lib/screening/core";
import {
  AGE_FIELD,
  BMI_FIELD,
  DEFAULT_AGE_MAX,
  DEFAULT_AGE_MIN,
  applyDerived,
  fillDerivedQuestions,
  isStateFromZip,
} from "./derive";
import { DQ_WEIGHTS, isWithinTolerance, marginRatio, scoreDisqualification } from "./dq-score";
import type { FailedCriterion } from "./dq-score";
import { TERMINAL_FAIL, isTerminal } from "./types";
import type {
  AnswerJudgement,
  BranchRule,
  BranchWhen,
  PublishedVersion,
  ScreenerOption,
  ScreenerOutcome,
  ScreenerQuestion,
  ScreenerReason,
  ScreenerVerdict,
  Severity,
  Terminal,
} from "./types";

export type Traversal = {
  /** In the order the walk reached them. */
  visited: string[];
  /** Everything the branch jumped over. Counts for nothing. */
  skipped: string[];
  /** The ending reached, or null when the walk simply ran out of questions. */
  terminal: Terminal | null;
};

/**
 * Walk the question list, following branch rules.
 *
 * Rules are evaluated in authored order and the first match wins. A question
 * with no matching rule falls through to the next one in the list, which is
 * why a screener with no branching at all behaves exactly like a flat form.
 */
export function traverse(
  questions: readonly ScreenerQuestion[],
  answers: ScreeningAnswers,
): Traversal {
  const indexOf = new Map<string, number>();
  questions.forEach((q, i) => indexOf.set(q.id, i));

  const visited: string[] = [];
  const seen = new Set<string>();
  let cursor = 0;
  let terminal: Terminal | null = null;
  // Forward-only targets make this unreachable for any published screener;
  // it exists so a malformed fixture fails a test instead of hanging one.
  let guard = questions.length + 1;

  while (cursor < questions.length && guard-- > 0) {
    const q = questions[cursor];
    visited.push(q.id);
    seen.add(q.id);

    const target = nextTarget(q, answers[q.id] ?? null);
    if (target !== null && isTerminal(target)) {
      terminal = target;
      break;
    }
    if (target === null) {
      cursor += 1;
      continue;
    }
    const at = indexOf.get(target);
    // An unresolvable target is treated as "carry on" rather than as a stop.
    // Authoring refuses to publish one, and a stale draft should not silently
    // truncate a patient's screener.
    cursor = at == null || at <= cursor ? cursor + 1 : at;
  }

  const skipped = questions.map((q) => q.id).filter((id) => !seen.has(id));
  return { visited, skipped, terminal };
}

/**
 * Where this question sends the patient next.
 *
 * The chosen OPTION's `next` wins over the question's `branch` rules. It is the
 * more specific statement, and it is the one an imported config actually wrote
 * — Offer 849 puts Next Step on the choice row, not the question row.
 */
export function nextTarget(q: ScreenerQuestion, answer: ScreeningAnswers[string]): string | null {
  const fromOption = optionTarget(q, answer);
  if (fromOption) return fromOption;

  const rules = q.branch;
  if (!rules || rules.length === 0) return null;
  for (const rule of rules) {
    if (branchMatches(rule, q, answer)) return rule.goto;
  }
  return null;
}

/** The `next` on whichever option the patient actually chose. */
function optionTarget(q: ScreenerQuestion, answer: ScreeningAnswers[string]): string | null {
  const chosen = chosenOptions(q, answer);
  for (const o of chosen) {
    if (o.next) return o.next;
  }
  return null;
}

/**
 * The authored options the patient selected.
 *
 * Order follows the AUTHORED list, not the order the patient clicked, so a
 * multi-select's destination is reproducible. Selections matching no authored
 * option are ignored here exactly as `judgeChoice` ignores them.
 */
function chosenOptions(q: ScreenerQuestion, answer: ScreeningAnswers[string]): ScreenerOption[] {
  if (q.type !== "single" && q.type !== "multi") return [];
  const selected = new Set(
    Array.isArray(answer)
      ? answer.map((v) => String(v))
      : answer === null || answer === undefined || answer === ""
        ? []
        : [String(answer)],
  );
  return q.options.filter((o) => selected.has(o.value));
}

function branchMatches(rule: BranchRule, q: ScreenerQuestion, answer: unknown): boolean {
  const when: BranchWhen = rule.when;
  if (typeof when === "string") {
    const j = judgeOne(q, answer as never);
    switch (when) {
      case "qualifies":
        return j === "pass";
      case "disqualifies":
        return j === "fail";
      case "answered":
        return j !== "unanswered";
      case "unanswered":
        return j === "unanswered";
      default:
        return false;
    }
  }
  if ("equals" in when) return String(answer ?? "") === when.equals;
  if ("includes" in when) {
    const list = Array.isArray(answer) ? answer.map(String) : [String(answer ?? "")];
    return list.includes(when.includes);
  }
  const n = typeof answer === "number" ? answer : Number.parseFloat(String(answer ?? ""));
  if (!Number.isFinite(n)) return false;
  if ("gt" in when) return n > when.gt;
  if ("lt" in when) return n < when.lt;
  return false;
}

/** The raw pass/fail/unanswered for one question, before severity is applied. */
function judgeOne(q: ScreenerQuestion, answer: ScreeningAnswers[string]): Judgement {
  switch (q.type) {
    case "boolean":
      return judgeBoolean(answer, q.disqualifyOn);
    case "single":
    case "multi":
      return judgeChoice(answer, q.options);
    case "number":
    case "derived":
      return judgeNumber(answer, { min: q.min, max: q.max });
    case "zip":
      return judgeZip(answer, q.zips);
    case "consent":
      // Consent is a boolean that must be affirmative. A refusal is not a
      // medical exclusion but it does stop the screener, so it is modelled as
      // a failure and authored as `fatal`.
      return judgeBoolean(answer, "no");
    case "text":
    case "email":
    case "tel":
    case "date": {
      // Identity fields cannot disqualify anyone -- they are collected, not
      // screened. Present is a pass, absent is unanswered, and `required` is
      // what decides whether absent blocks submission.
      const s = typeof answer === "string" ? answer.trim() : answer == null ? "" : String(answer);
      return s === "" ? "unanswered" : "pass";
    }
    default:
      return "unanswered";
  }
}

/** Numeric bounds, if this question type has any. */
function boundsOf(q: ScreenerQuestion): { min?: number | null; max?: number | null } | null {
  if (q.type === "number" || q.type === "derived") return { min: q.min, max: q.max };
  return null;
}

function toleranceOf(q: ScreenerQuestion): number | null | undefined {
  if (q.type === "number" || q.type === "derived") return q.tolerance;
  return undefined;
}

/**
 * Apply SOP-CLIN-004's default age gate to a `derived` age question that the
 * author left unbounded.
 *
 * The SOP says "DNQ if age < 18 or > 75 unless protocol dictates otherwise",
 * so the gate applies unless somebody said otherwise -- either by authoring
 * bounds on the question or by setting `scoring.ageOverride`. An author who
 * forgets is not thereby running a protocol with no age limit.
 */
function effectiveBounds(
  q: ScreenerQuestion,
  scoring: PublishedVersion["scoring"],
): { min?: number | null; max?: number | null } | null {
  const bounds = boundsOf(q);
  if (!bounds) return null;
  if (q.type === "derived" && q.source === "age" && bounds.min == null && bounds.max == null) {
    const o = scoring.ageOverride;
    return o ? { min: o.min, max: o.max } : { min: DEFAULT_AGE_MIN, max: DEFAULT_AGE_MAX };
  }
  return bounds;
}

/**
 * The scoring card's BMI range (CG-7457), applied to the standard BMI the way
 * the age gate is applied to the standard age: that row collects by default
 * (weight 0), so with a range set it is judged as a fatal criterion instead.
 */
function withBmiRange(
  questions: ScreenerQuestion[],
  scoring: PublishedVersion["scoring"],
): ScreenerQuestion[] {
  const r = scoring.bmiRange;
  if (!r || (r.min == null && r.max == null)) return questions;
  return questions.map((q) =>
    q.id === BMI_FIELD && q.type === "derived"
      ? ({
          ...q,
          min: r.min,
          max: r.max,
          tolerance: r.tolerance ?? null,
          severity: "fatal",
          weight: DQ_WEIGHTS.fatal,
        } as ScreenerQuestion)
      : q,
  );
}

/**
 * Evaluate a whole submission against a published version.
 *
 * Demographics are walked before the medical questions because that is the
 * order the patient answers them and because the derived age gate lives in the
 * demographic block -- a patient outside the age range should be excluded
 * before being asked about their symptoms.
 */
export function evaluateScreener(
  version: PublishedVersion,
  rawAnswers: ScreeningAnswers,
  opts?: { asOf?: Date },
): ScreenerVerdict {
  const asOf = opts?.asOf ?? new Date();
  const questions = withBmiRange([...version.demographics, ...version.questions], version.scoring);
  // Server truth: whatever the client said age and BMI were is replaced here,
  // and every Computed question takes the value it is computed from.
  const answers = fillDerivedQuestions(questions, applyDerived(rawAnswers, asOf));

  const { visited, skipped, terminal } = traverse(questions, answers);
  const visitedSet = new Set(visited);
  const reviewFlags: ScreenerVerdict["reviewFlags"] = [];

  const unansweredQuestionIds: string[] = [];
  const fatalQuestionIds: string[] = [];
  const majorQuestionIds: string[] = [];
  const borderlineQuestionIds: string[] = [];
  const reasons: ScreenerReason[] = [];
  const failed: FailedCriterion[] = [];
  const perQuestion: ScreenerVerdict["perQuestion"] = {};

  let sawFatal = false;

  for (const q of questions) {
    // THE LANDMINE. A question the branch jumped over is not judged, not
    // scored, and not unanswered. It was never asked.
    if (!visitedSet.has(q.id)) continue;

    const answer = answers[q.id] ?? null;

    // Collected before the verdict, because a flagged option is usually one
    // that PASSES -- "I don't know" scores zero and carries on. The note is the
    // only trace that a human still has to resolve something.
    for (const o of chosenOptions(q, answer)) {
      if (o.flagForReview) {
        reviewFlags.push({ questionId: q.id, optionValue: o.value, note: o.reviewNote ?? null });
      }
    }

    const bounds = effectiveBounds(q, version.scoring);
    const raw: Judgement =
      bounds && (q.type === "number" || q.type === "derived")
        ? judgeNumber(answer, bounds)
        : judgeOne(q, answer);

    if (raw === "unanswered") {
      // Only a REQUIRED blank blocks anything. An optional blank is recorded
      // and moved past -- it is not evidence of anything.
      perQuestion[q.id] = { judged: "unanswered", severity: null, weight: 0, marginRatio: null };
      // The state is filled from the ZIP, never asked, so a ZIP with no state
      // (an APO address) must not hold the patient on a question they cannot see.
      if (q.required && !isStateFromZip(q)) unansweredQuestionIds.push(q.id);
      continue;
    }

    if (raw === "pass") {
      perQuestion[q.id] = { judged: "pass", severity: null, weight: 0, marginRatio: null };
      continue;
    }

    // A guidance question collects, it does not screen. Its "failing" answer is
    // recorded so the site sees it and so per-question analytics still counts
    // it, but it contributes nothing to the score, enters no severity bucket
    // and cannot move the outcome. Offer 849's Q9 is the real case: both
    // answers to "can you bring your medical records?" score zero, and the
    // clinic still wants to know which one they gave.
    if (q.severity === "guidance") {
      perQuestion[q.id] = { judged: "note", severity: "guidance", weight: 0, marginRatio: null };
      continue;
    }

    // A failure. Work out whether it is a near miss before recording severity.
    const numeric = bounds ? toNumber(answer) : null;
    const ratio = numeric != null && bounds ? marginRatio(numeric, bounds) : null;
    const nearMiss = isWithinTolerance(ratio, toleranceOf(q));

    const severity: Severity = nearMiss ? "minor" : q.severity;
    const judged: AnswerJudgement = nearMiss ? "flag" : "fail";
    const weight = severity === "fatal" ? DQ_WEIGHTS.fatal : nearMiss ? DQ_WEIGHTS.minor : q.weight;

    perQuestion[q.id] = { judged, severity, weight, marginRatio: ratio };
    // The same weight the Responses page shows is the one that is scored.
    failed.push({ questionId: q.id, severity, marginRatio: ratio, weight });
    reasons.push({
      questionId: q.id,
      severity,
      weight,
      judged,
      marginRatio: ratio,
      label: internalLabel(q, severity, nearMiss),
    });

    if (severity === "fatal") {
      sawFatal = true;
      fatalQuestionIds.push(q.id);
    } else if (severity === "major") {
      majorQuestionIds.push(q.id);
    } else if (nearMiss) {
      borderlineQuestionIds.push(q.id);
    }
  }

  const dq = scoreDisqualification(failed);
  const outcome = decideOutcome(dq.score, sawFatal, version.scoring, {
    terminal,
    hasReviewFlag: reviewFlags.length > 0,
  });
  const washoutDays = outcome === "fail" ? washoutOf(failed.map((f) => questions.find((q) => q.id === f.questionId))) : null;

  return {
    outcome,
    score: dq.score,
    terminal,
    reviewFlags,
    derived: { age: asNumberOrNull(answers[AGE_FIELD]), bmi: asNumberOrNull(answers[BMI_FIELD]) },
    visitedQuestionIds: visited,
    skippedQuestionIds: skipped,
    unansweredQuestionIds,
    fatalQuestionIds,
    majorQuestionIds,
    borderlineQuestionIds,
    washoutDays,
    reasons,
    perQuestion,
  };
}

/** A question's washout in whole days, or null for a permanent exclusion. */
export function washoutDaysOf(q: { washoutDays?: number | null } | undefined): number | null {
  const n = Number(q?.washoutDays);
  return Number.isFinite(n) && n >= 1 ? Math.min(365, Math.floor(n)) : null;
}

/**
 * The longest washout among the questions that failed, when every one of them
 * has one. A single permanent failure (or a fail the DQ terminal decided with
 * nothing failing) means waiting would not change the answer.
 */
function washoutOf(failedQuestions: ReadonlyArray<{ washoutDays?: number | null } | undefined>): number | null {
  if (failedQuestions.length === 0) return null;
  let longest = 0;
  for (const q of failedQuestions) {
    const d = washoutDaysOf(q);
    if (d === null) return null;
    longest = Math.max(longest, d);
  }
  return longest;
}

/**
 * Turn a score into an outcome.
 *
 * A fatal exclusion fails regardless of thresholds — it does not need
 * arithmetic, and making it depend on `failAt` would mean a mistuned threshold
 * could pass someone who lacks the primary diagnosis. Note that accumulation
 * in the loop above CONTINUES past a fatal so `reasons` is complete: a patient
 * excluded on two criteria is a different targeting signal from one excluded
 * on one, which is the same argument the pre-screener makes for judging every
 * question.
 */
function decideOutcome(
  score: number,
  sawFatal: boolean,
  scoring: PublishedVersion["scoring"],
  ctx: { terminal: Terminal | null; hasReviewFlag: boolean },
): ScreenerOutcome {
  // Landing on the DQ terminal is a decision the author wrote down explicitly.
  // It is honoured even when the score did not reach failAt, because an
  // imported config states the outcome directly and only implies the score.
  if (ctx.terminal === TERMINAL_FAIL) return "fail";
  if (sawFatal) return "fail";
  if (score >= scoring.failAt) return "fail";
  if (score >= scoring.reviewAt) return "review";
  // A flagged answer cannot rescue a failure, but it does stop a pass being
  // reported as clean when somebody still has to make a phone call.
  if (ctx.hasReviewFlag) return "review";
  return "pass";
}

/** Operator-facing only. Never rendered to a patient. */
function internalLabel(q: ScreenerQuestion, severity: Severity, nearMiss: boolean): string {
  const what = nearMiss ? "borderline" : severity;
  return `${q.section}/${q.id} (${what})`;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const n = Number.parseFloat(String(value ?? ""));
  return Number.isFinite(n) ? n : null;
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Whether a verdict may be submitted at all.
 *
 * Separate from the outcome because "you left something blank" and "you do not
 * qualify" are different conversations: the first is a prompt to finish, the
 * second is a routing decision. The public page uses this to decide whether to
 * advance, and never disables the submit button for it.
 */
export function isSubmittable(verdict: ScreenerVerdict): boolean {
  return verdict.unansweredQuestionIds.length === 0;
}
