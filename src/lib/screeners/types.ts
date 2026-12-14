/**
 * The clinical-trial screener question model — SOP-CLIN-004.
 *
 * ===========================================================================
 * HOW THIS DIFFERS FROM THE PRE-SCREENER, AND WHY IT IS A SEPARATE UNION
 * ===========================================================================
 * `trials/prescreener-logic.ts` models a 2–4 question interstitial whose only
 * job is to filter obvious fails before handing someone to a sponsor. Every
 * question is judged, any failure or blank is fatal, and a pass means "worth
 * the sponsor's time", never "eligible".
 *
 * This models the sponsor's screener itself: 5–10 medical questions plus a
 * standard demographic block, deciding actual protocol eligibility and routing
 * the patient to a specific clinic. Three things follow that the pre-screener
 * union cannot express, and they are why this is a second union rather than a
 * widening of the first:
 *
 *  1. **Branching.** "Is the sore bigger than a postage stamp?" is only asked
 *     of someone who said they have a sore. A question nobody was asked cannot
 *     count against them — see the traversal note in `evaluator.ts`, which is
 *     the single most dangerous behaviour in this module.
 *  2. **Weight and severity.** A protocol distinguishes a fatal exclusion from
 *     a borderline one. FRS-PROD-004 wants "missed a numerical cutoff by a
 *     narrow margin" flagged for a clinic chart review, not killed.
 *  3. **Derived questions.** Age and BMI are authored with bounds but never
 *     typed by the patient.
 *
 * The per-answer RULES are shared with the pre-screener via
 * `@/lib/screening/core`. Only the model and the traversal differ.
 *
 * ===========================================================================
 * THE ID IS THE DATA CONTRACT
 * ===========================================================================
 * A question's `id` and an option's `value` are keyed on by scoring, branch
 * targets, `screener_answers` rows, every analytic, and each site's outbound
 * field map. None of those are visible from the authoring screen. So they are
 * read-only once a version is published, exactly as `funnel-questions.ts`
 * enforces for funnels, and for the same reason: rename one and the page still
 * renders, the form still submits, the answer still saves -- and the patient is
 * quietly screened against a criterion that no longer matches anything.
 */
import type { ScreeningOption } from "@/lib/screening/core";

/** SOP-CLIN-004 §4.1, the "5 to 10 Question" rule, on the MEDICAL section only. */
export const MIN_MEDICAL_QUESTIONS = 5;
export const MAX_MEDICAL_QUESTIONS = 10;
/**
 * An advertiser-hosted screener's own questions are KNOCK-OUTS, not a
 * screener: one to four things that rule somebody out before we send them to
 * the advertiser's page, which does the real screening. Matt, 2026-09-23: "If
 * they tell us they haven't been diagnosed with gout, there's no reason for me
 * to bring them to that page." Zero is allowed -- a straight handoff.
 */
export const MAX_KNOCKOUT_QUESTIONS = 4;

/**
 * How badly a failed question counts against the patient.
 *
 * Straight from FRS-PROD-004 §4 Module 2:
 *   - `fatal`   — lacks the primary diagnosis, or refuses medical record
 *                 release. Nothing else can rescue it.
 *   - `major`   — an active prohibited medication. Disqualifying on its own,
 *                 but a coordinator may still want to see the record.
 *   - `minor`   — missed a numerical cutoff by a narrow margin. Flagged for a
 *                 manual clinic chart review rather than rejected.
 *   - `guidance` — does not gate at all. Matt, 2026-09-22: "Other ones are
 *                 just for guidance ... that's just for the screening people at
 *                 the site to take note of when they talk to him in person."
 *                 Offer 849's Q9 is the real example: "Are you able to bring
 *                 your medical records?" sends both answers onward and scores
 *                 zero either way, but the site wants to know the answer.
 */
export type Severity = "fatal" | "major" | "minor" | "guidance";

// Stored as "fatal"; staff read it as "Disqualified".
export const SEVERITY_LABEL: Record<Severity, string> = {
  fatal: "Disqualified",
  major: "Major",
  minor: "Minor",
  guidance: "Guidance",
};

export function severityLabel(s: string | null | undefined): string {
  return (s && SEVERITY_LABEL[s as Severity]) || s || "";
}

/**
 * Which part of the screener a question belongs to.
 *
 * `contact` is the capture-first step -- name, email, phone, consent -- taken
 * before anything medical so a drop-off is still a person we can follow up
 * with. `demographics` is the SOP's standard block. Only `medical` counts
 * against the 5–10 rule.
 */
export type Section = "contact" | "demographics" | "medical";

/**
 * An answer choice.
 *
 * `next` and the review flags sit HERE, on the choice, because that is where
 * the real screener configs put them. Offer 849's config sheet is columns
 * `Question ID | Section | Question Text | Type | Choice Text | Next Step |
 * Score | …`, with one row per choice:
 *
 *     2.0  Have you been diagnosed with Heart Failure…   MC - Single
 *                                       Yes    -> 3.0      score 0
 *                                       No     -> TY-DQ    score 1
 *
 * Expressing that with a question-level rule list would mean translating every
 * imported screener into a shape its authors do not use, and translating it
 * back to show them. The choice owns its own destination.
 */
export type ScreenerOption = ScreeningOption & {
  /**
   * Where choosing this goes next: a later question id, or a terminal.
   * Absent means fall through to the next question in order.
   */
  next?: string | null;
  /**
   * Raise the outcome to `review` — a human has to resolve something before
   * this patient is truly qualified.
   *
   * Offer 849's Q3 offers "I'm not sure (Send to Phone Screen to verify meds)"
   * and Q5 "I don't know (Pass — this can be measured at the site)". Both score
   * zero and continue, so in a binary model they are indistinguishable from a
   * clean pass. They are not: somebody has to make a phone call. This flag is
   * the difference, and it is why the engine has a third outcome at all.
   */
  flagForReview?: boolean;
  /** Carried to the site as a coordinator note. Never shown to the patient. */
  reviewNote?: string | null;
};

/**
 * Where a walk can end.
 *
 * Not one `END`. A real config names its endings — Offer 849 has `TY Eligible
 * for Study` and `TY-DQ Thank you DQ` as distinct destinations with different
 * copy, and the fail page is the one that re-monetises ("Find more trials in
 * your area"). A screener that could only say "stopped" would have nowhere to
 * put that difference.
 */
export const TERMINAL_PASS = "TY";
export const TERMINAL_FAIL = "TY-DQ";
/** Retained so an existing authored `goto: "END"` still resolves. */
export const BRANCH_END = "END";

export const TERMINALS = [TERMINAL_PASS, TERMINAL_FAIL, BRANCH_END] as const;
export type Terminal = (typeof TERMINALS)[number];

export function isTerminal(target: string): target is Terminal {
  return (TERMINALS as readonly string[]).includes(target);
}

/** Terminals that mean "this patient did not qualify". */
export function isFailTerminal(target: string): boolean {
  return target === TERMINAL_FAIL;
}

/**
 * A branch rule: when this matches the patient's answer, jump to `goto`.
 *
 * Still here for the question types that have no options to hang a `next` on —
 * `number`, `derived`, `zip`, `date`. For choice questions prefer the option's
 * own `next`; when both are present the option wins, because it is the more
 * specific statement and it is the one an imported config wrote.
 *
 * Rules are evaluated in authored order and the FIRST match wins, so a general
 * rule placed above a specific one shadows it. The authoring validator reports
 * that rather than silently accepting it.
 *
 * `goto` must name a question with a strictly GREATER index, or a terminal.
 * Forward-only is what makes the traversal O(n) and acyclic by construction, so
 * there is no cycle guard anywhere at runtime and no way to author an infinite
 * screener. A backward target is a publish-blocking error.
 */
export type BranchWhen =
  | "qualifies"
  | "disqualifies"
  | "answered"
  | "unanswered"
  | { equals: string }
  | { includes: string }
  | { gt: number }
  | { lt: number };

export type BranchRule = {
  when: BranchWhen;
  goto: string;
};

type Base = {
  /** Read-only once published. The data contract. */
  id: string;
  /**
   * The question this was imported from in another tool -- today a
   * SurveySparrow question id (surveysparrow-import.ts). Lets the
   * `screener.completed` webhook key an answer the way SurveySparrow did, so a
   * Keragon flow built on SurveySparrow's ids reads Risen's answers unchanged.
   */
  sourceId?: string | null;
  /**
   * The patient-facing question. One sentence, second person, no protocol
   * vocabulary. `authoring.ts` refuses to publish copy containing internal
   * headings, criterion numbers or the words inclusion/exclusion.
   */
  prompt: string;
  /**
   * A markdown bullet list rendered INSIDE the prompt, above the answer
   * controls.
   *
   * This is the mechanical expression of SOP-CLIN-004 Rule #2: fifteen
   * exclusion conditions become ONE question whose body lists them and whose
   * answer is a single Yes/No, never fifteen checkboxes. The public page
   * renders it inside the `<legend>` so a screen reader announces the
   * conditions as part of the question rather than as fifteen separate group
   * members.
   */
  body?: string | null;
  help?: string | null;
  section: Section;
  /**
   * A blank answer on a VISITED required question blocks submission. On an
   * optional one it is recorded and moved past. A question the branch skipped
   * is neither -- it was never asked.
   */
  required: boolean;
  /**
   * Points added to the disqualification score when this question does not
   * qualify. Ignored for `fatal`, which does not need arithmetic to decide.
   */
  weight: number;
  severity: Severity;
  branch?: BranchRule[];
  /**
   * Why this question is on the screener, for the CLIENT and staff -- never the
   * patient. `text` is one plain sentence; `criterion` quotes the protocol line
   * it comes from, so it may use exactly the investigator vocabulary the
   * patient-facing fields are forbidden. `public-payload.ts` is an allow-list,
   * so this never reaches a browser; the approval email is where it is read.
   */
  rationale?: QuestionRationale | null;
  /**
   * A TIME-LIMITED exclusion: failing this question means "not yet", not "no".
   * The usual case is a prohibited medication the protocol allows after a
   * washout ("no allopurinol in the last 30 days"). Somebody who fails ONLY on
   * questions like this is a washout candidate (FRS-PROD-004 §2.1), and gets
   * the one "still enrolling" email once the longest washout has passed
   * (recontact.ts). Whole days, 1-365; absent or 0 means a permanent exclusion.
   */
  washoutDays?: number | null;
  /**
   * "Same question as..." -- a key from `concepts.ts` saying this question asks
   * exactly what every other question with the key asks, so an answer given
   * on one screener can be reused on another. Set by staff, never guessed.
   * Medical questions only; the demographic block's ids already are concepts.
   */
  concept?: string | null;
  /**
   * "phone" = asked by the site on the call, never online. The online runtime
   * strips it (`asked-by.ts`, via `toPublishedVersion`), so it can never judge
   * or score an online submission. Absent means online.
   */
  askedBy?: "online" | "phone" | null;
};

export type QuestionRationale = { text: string; criterion?: string | null };

export type ScreenerQuestion =
  | (Base & {
      /**
       * `disqualifyOn: null` is a ROUTING question — neither answer excludes
       * anyone, it only decides which questions come next. SOP-CLIN-004's own
       * example ("Do you have a sore on your foot?") is this shape, and
       * without it such a question has to be authored as disqualifying on one
       * of the two answers, which is a lie the evaluator would act on.
       */
      type: "boolean";
      disqualifyOn: "yes" | "no" | null;
    })
  | (Base & { type: "single" | "multi"; options: ScreenerOption[] })
  | (Base & {
      type: "number";
      min?: number | null;
      max?: number | null;
      unit?: string | null;
      /**
       * The borderline band, as a FRACTION of the nearer bound.
       *
       * A value outside [min, max] but within `tolerance × bound` of it is
       * demoted to `minor` and flagged for chart review instead of counting at
       * its authored severity. `tolerance: 0.1` on `min: 30` means 27–30 is
       * borderline. This is FRS-PROD-004's "missed numerical cutoff by a
       * narrow margin", and it is the only reason weights exist at all.
       */
      tolerance?: number | null;
    })
  | (Base & {
      /**
       * A value the system computes rather than asks for: see `derive.ts`.
       * Authored with bounds exactly like a `number`, but the patient never
       * sees an input for it -- they answered the DOB or the height/weight
       * questions that feed it.
       */
      type: "derived";
      /**
       * "formula" (CG-7476): worked out from earlier answers by `formula`
       * (formula.ts), e.g. bmi(height, max_weight) for a lifetime BMI, or
       * cigs_per_day / 20 * years_smoked for pack-years.
       */
      source: "age" | "bmi" | "formula";
      formula?: string | null;
      min?: number | null;
      max?: number | null;
      tolerance?: number | null;
    })
  | (Base & { type: "zip"; zips?: string[] })
  | (Base & { type: "text"; maxLength?: number })
  | (Base & { type: "email" })
  | (Base & { type: "tel" })
  | (Base & { type: "date" })
  | (Base & { type: "consent"; policyKey: string });

/** Question types that carry a `derived` source. Narrowing helper. */
export function isDerivedQuestion(
  q: ScreenerQuestion,
): q is Extract<ScreenerQuestion, { type: "derived" }> {
  return q.type === "derived";
}

/** Question types the patient actually types or picks an answer into. */
export function isAnswerable(q: ScreenerQuestion): boolean {
  return q.type !== "derived";
}

/**
 * Thresholds and protocol overrides for one screener version.
 *
 * `failAt` must exceed `reviewAt`, validated at authoring time -- inverted
 * thresholds would make every reviewable patient a rejection, which is the
 * silent failure this whole severity model exists to prevent.
 */
export type ScoringConfig = {
  /** Score at or above which the patient goes to manual chart review. */
  reviewAt: number;
  /** Score at or above which the patient is disqualified outright. */
  failAt: number;
  /** Overrides SOP-CLIN-004's default 18/75 gate for a paediatric or geriatric protocol. */
  ageOverride?: { min: number; max: number } | null;
  /**
   * A BMI the protocol requires (CG-7457), judged on the BMI worked out from the
   * standard height and weight. Like the age gate it is fatal: outside it fails,
   * and a near miss inside `tolerance` is a minor flag instead. Null = no BMI rule.
   */
  bmiRange?: { min: number | null; max: number | null; tolerance?: number | null } | null;
};

/** The three outcomes. `review` is the chart-review queue, NOT a rejection. */
export type ScreenerOutcome = "pass" | "review" | "fail";

/**
 * How one visited question resolved.
 *
 * `note` is a guidance answer: recorded, carried to the site, and deliberately
 * not a verdict about the patient.
 */
export type AnswerJudgement = "pass" | "fail" | "flag" | "note" | "unanswered";

/**
 * One reason a patient did not simply pass.
 *
 * `label` is INTERNAL -- it names the criterion for an operator and is never
 * rendered to the patient, who sees only the screener's own fail or review
 * copy.
 */
export type ScreenerReason = {
  questionId: string;
  severity: Severity;
  weight: number;
  judged: Exclude<AnswerJudgement, "pass">;
  /** How far outside the bound, as a fraction of it. Null for non-numeric questions. */
  marginRatio: number | null;
  label: string;
};

export type ScreenerVerdict = {
  outcome: ScreenerOutcome;
  score: number;
  /** The computed age and BMI actually used, for the submission record. */
  derived: { age: number | null; bmi: number | null };
  /** Ids the branch traversal actually reached, in the order it reached them. */
  visitedQuestionIds: string[];
  /** Ids the branch jumped over. These count for nothing. */
  skippedQuestionIds: string[];
  /** Visited, required and blank. Blocks submission; distinct from a failure. */
  unansweredQuestionIds: string[];
  fatalQuestionIds: string[];
  majorQuestionIds: string[];
  borderlineQuestionIds: string[];
  /**
   * Set when the verdict is a fail and EVERY question that failed is a
   * time-limited exclusion: the longest of their washouts, in days. Null when
   * any failure is permanent, or nothing failed.
   */
  washoutDays: number | null;
  /**
   * Which ending the walk reached, or null when it simply ran out of
   * questions. Decides which page the patient sees, and the fail page is the
   * one carrying the offer wall.
   */
  terminal: Terminal | null;
  /**
   * Answers a coordinator has to resolve. Never shown to the patient; travels
   * to the site on the referral.
   */
  reviewFlags: { questionId: string; optionValue: string; note: string | null }[];
  reasons: ScreenerReason[];
  perQuestion: Record<
    string,
    { judged: AnswerJudgement; severity: Severity | null; weight: number; marginRatio: number | null }
  >;
};

/** A published, immutable version -- what a submission is evaluated against. */
export type PublishedVersion = {
  questions: ScreenerQuestion[];
  demographics: ScreenerQuestion[];
  scoring: ScoringConfig;
};
