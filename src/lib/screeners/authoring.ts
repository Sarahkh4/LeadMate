/**
 * SOP-CLIN-004 as validation — the rules that block a publish.
 *
 * ===========================================================================
 * WHY THESE RULES ARE CODE AND NOT A CHECKLIST
 * ===========================================================================
 * The SOP already has a checklist, and §6.1 makes a 100% human QA review
 * mandatory. This does not replace the reviewer. It catches the failures the
 * SOP calls out BY NAME as the ones that keep happening, so the reviewer's
 * attention goes to the clinical content instead of to grepping for asterisks:
 *
 *   - Rule #1: "AI prompts must strictly prohibit generating internal tags like
 *     **Exclusion Criterion 3:** ... All text generated must be 100% clean,
 *     patient-facing copy without internal classification headers that patients
 *     could see."
 *   - Rule #2: "DO NOT render 15 individual select boxes as answer choices.
 *     Instead, list the criteria/bullets directly inside the question prompt
 *     body and present a single, clean Yes/No selection."
 *   - §4.1: "between 5 and 10 questions total (excluding standard baseline
 *     demographic fields)".
 *
 * Every rule here is either something the SOP states or something the type
 * system cannot express. Nothing here is a style preference.
 *
 * Pure and dependency-free so `check:screener-authoring` drives the real thing
 * and the admin screen can show problems as the author types.
 */
import {
  DEMOGRAPHIC_BLOCK,
  DEMOGRAPHICS_VERSION,
  UNHIDEABLE_IDS,
  materialiseDemographics,
} from "./demographics";
import type { DemographicPatch } from "./demographics";
import { getConcept, questionShape } from "./concepts";
import {
  MAX_KNOCKOUT_QUESTIONS,
  MAX_MEDICAL_QUESTIONS,
  MIN_MEDICAL_QUESTIONS,
  isFailTerminal,
  isTerminal,
} from "./types";
import type { ScoringConfig, ScreenerQuestion } from "./types";
import { formulaProblems } from "./formula";

const ID_RE = /^[a-z0-9_]{1,40}$/;
const ZIP_RE = /^\d{5}$/;

export type AuthoringProblems = {
  /** Block publication. */
  errors: string[];
  /** Reported but publishable — an author may have meant it. */
  warnings: string[];
};

/**
 * Copy that must never reach a patient.
 *
 * Two families. The first is SOP Rule #1 literally: internal classification
 * headers and criterion numbering. The second is PROTOCOL VOICE — a protocol
 * says "the subject must not have received", a screener says "have you ever
 * taken". Copy written in the third person is a reliable sign the AI
 * paraphrased the protocol instead of translating it, and it reads to a patient
 * as though they are being talked about rather than to.
 */
export const INTERNAL_COPY_PATTERNS: { re: RegExp; label: string; plainOnly?: true }[] = [
  { re: /\*\*[^*\n]{1,80}:\s*\*\*/, label: "a bolded internal header (e.g. **Exclusion Criterion 3:**)" },
  // Stray markup in a field that shows it as literal asterisks. The page bodies
  // render bold (CG-3682, rich-copy.ts), so there it is formatting, not debris;
  // the bolded-header rule above and the vocabulary rules still apply to them.
  { re: /^\s*\*\*/m, label: "a line beginning with bold markup", plainOnly: true },
  { re: /\binclusion\s+criteri(on|a)\b/i, label: 'the words "inclusion criteria"' },
  { re: /\bexclusion\s+criteri(on|a)\b/i, label: 'the words "exclusion criteria"' },
  { re: /\bcriteri(on|a)\s*#?\s*\d/i, label: "a numbered criterion" },
  { re: /\bI\/E\b/, label: 'the internal abbreviation "I/E"' },
  { re: /\bper\s+protocol\b/i, label: 'the phrase "per protocol"' },
  { re: /\bprotocol\s*(section|§|no\.?|number|\d)/i, label: "a protocol section reference" },
  { re: /\bIRB\b/, label: '"IRB", which is internal governance, not patient copy' },
  { re: /\bthe\s+(subject|participant)\s+(must|will|should|shall)\b/i, label: "protocol voice — patients are \"you\", not \"the subject\"" },
  { re: /\bsubjects?\s+(must|will|shall)\s+(not\s+)?have\b/i, label: "protocol voice" },
  { re: /\b(PI|principal\s+investigator)\b/, label: "a reference to the investigator" },
  { re: /\bsponsor\b/i, label: "a reference to the sponsor" },
  { re: /\bNCT\d{6,}\b/, label: "a ClinicalTrials.gov identifier" },
  { re: /\bwashout\s+period\b/i, label: 'the clinical term "washout period"' },
];

/** Scan one piece of patient-facing copy. Returns a problem per pattern hit. */
export function checkPatientFacingCopy(
  text: string | null | undefined,
  where: string,
  /** A field rendered through rich-copy.ts, where bold is formatting. */
  opts?: { rich?: boolean },
): string[] {
  if (!text) return [];
  const problems: string[] = [];
  for (const { re, label, plainOnly } of INTERNAL_COPY_PATTERNS) {
    if (plainOnly && opts?.rich) continue;
    if (re.test(text)) problems.push(`${where}: contains ${label}`);
  }
  return problems;
}

/**
 * SOP Rule #2 — a list of conditions must be ONE question with bullets, not
 * one question per condition.
 *
 * Detected two ways, because the mistake arrives in two shapes:
 *
 *  1. Consecutive yes/no questions sharing a long prompt stem ("Have you ever
 *     been diagnosed with ..."), which is what happens when an AI or an author
 *     walks a protocol's bullet list mechanically.
 *  2. A choice question with a great many options where every one of them
 *     disqualifies — that is fifteen checkboxes wearing a different hat, and
 *     the SOP's objection (a patient reading fifteen clinical terms and giving
 *     up) applies unchanged.
 *
 * A warning rather than an error in case 1, because three consecutive related
 * questions can be legitimate and a false positive that blocks a publish is
 * worse than one that prompts a look.
 */
export function checkMultiConditionSplit(questions: readonly ScreenerQuestion[]): AuthoringProblems {
  const errors: string[] = [];
  const warnings: string[] = [];

  const stem = (s: string) => s.trim().toLowerCase().split(/\s+/).slice(0, 4).join(" ");

  let runStart = 0;
  for (let i = 1; i <= questions.length; i += 1) {
    const prev = questions[i - 1];
    const cur = questions[i];
    const sameRun =
      cur != null &&
      cur.type === "boolean" &&
      prev.type === "boolean" &&
      stem(cur.prompt).length > 12 &&
      stem(cur.prompt) === stem(prev.prompt);
    if (sameRun) continue;

    const runLength = i - runStart;
    if (runLength >= 3 && questions[runStart].type === "boolean") {
      warnings.push(
        `questions ${runStart + 1}-${i} all start "${stem(questions[runStart].prompt)}…" — ` +
          "SOP-CLIN-004 Rule #2 asks for ONE question with the conditions as bullets in `body` " +
          "and a single Yes/No, rather than one question per condition",
      );
    }
    runStart = i;
  }

  for (const [i, q] of questions.entries()) {
    if ((q.type === "single" || q.type === "multi") && q.options.length > 12) {
      const allFail = q.options.every((o) => o.disqualifies);
      if (allFail) {
        errors.push(
          `question ${i + 1} ("${q.id}"): ${q.options.length} options and every one disqualifies — ` +
            "this is the checkbox list SOP-CLIN-004 Rule #2 forbids. Make it one Yes/No question " +
            "with the conditions as bullets in `body`",
        );
      }
    }
  }

  return { errors, warnings };
}

/**
 * The branch graph must be a forward-only DAG.
 *
 * Forward-only is what lets the evaluator walk in O(n) with no cycle guard, so
 * this is not a nicety — it is the precondition the runtime relies on. It also
 * catches the two authoring mistakes that produce a screener nobody can finish:
 * a target that does not exist, and a question nothing can reach.
 */
export function checkBranchGraph(questions: readonly ScreenerQuestion[]): AuthoringProblems {
  const errors: string[] = [];
  const warnings: string[] = [];
  const indexOf = new Map<string, number>();
  questions.forEach((q, i) => indexOf.set(q.id, i));

  /* ------------------------------------------- option-level destinations */
  // Where an imported config actually puts the flow. Same forward-only rule as
  // a branch rule, plus one consistency rule the two scoring models make
  // necessary: a config states the destination (TY-DQ) while our engine states
  // the severity (disqualifies). If those two ever disagree, the patient's
  // outcome depends on which one the reader happens to look at.
  for (const [i, q] of questions.entries()) {
    if (q.type !== "single" && q.type !== "multi") continue;
    const at = `question ${i + 1} ("${q.id}")`;
    for (const o of q.options) {
      if (!o.next) {
        if (o.disqualifies) {
          // Legitimate: falls through and is caught by the score. Worth saying
          // so an author who meant to send them to the DQ page notices.
          warnings.push(
            `${at}: option "${o.value}" disqualifies but has no destination, so the patient ` +
              "carries on and the score decides. Point it at a terminal to end the screener there.",
          );
        }
        continue;
      }
      if (isTerminal(o.next)) {
        if (isFailTerminal(o.next) && !o.disqualifies) {
          errors.push(
            `${at}: option "${o.value}" sends the patient to the disqualified page but is not ` +
              "marked as disqualifying, so the score would still call them eligible",
          );
        }
        if (!isFailTerminal(o.next) && o.disqualifies) {
          errors.push(
            `${at}: option "${o.value}" is marked as disqualifying but sends the patient to a ` +
              "passing terminal",
          );
        }
        continue;
      }
      const target = indexOf.get(o.next);
      if (target == null) {
        errors.push(`${at}: option "${o.value}" points at "${o.next}", which is not a question here`);
      } else if (target <= i) {
        errors.push(
          `${at}: option "${o.value}" points BACKWARD at "${o.next}". Destinations must come ` +
            "later, or a patient can be walked in a circle",
        );
      }
    }
  }

  for (const [i, q] of questions.entries()) {
    const at = `question ${i + 1} ("${q.id}")`;
    if (!q.branch?.length) continue;

    const seenWhen = new Set<string>();
    for (const [r, rule] of q.branch.entries()) {
      if (isTerminal(rule.goto)) continue;
      const target = indexOf.get(rule.goto);
      if (target == null) {
        errors.push(`${at}: branch ${r + 1} points at "${rule.goto}", which is not a question here`);
        continue;
      }
      if (target <= i) {
        errors.push(
          `${at}: branch ${r + 1} points BACKWARD at "${rule.goto}". Branch targets must come later, ` +
            "or a patient can be walked in a circle",
        );
      }

      // A rule that can never fire because an earlier rule always matches
      // first. The evaluator takes the first match, so this is silent.
      const key = JSON.stringify(rule.when);
      if (seenWhen.has(key)) {
        warnings.push(`${at}: branch ${r + 1} repeats an earlier condition and can never fire`);
      }
      seenWhen.add(key);
      if (seenWhen.has('"answered"') && r > 0) {
        warnings.push(
          `${at}: a rule after "answered" can never fire — "answered" matches every answered question`,
        );
      }
    }
  }

  // Reachability. Question 0 is always reachable; anything else needs either a
  // fall-through from its predecessor or a branch pointing at it.
  const reachable = new Set<string>();
  if (questions.length > 0) reachable.add(questions[0].id);
  for (const [i, q] of questions.entries()) {
    const rules = q.branch ?? [];
    // Falls through unless a rule matches unconditionally.
    const alwaysJumps = rules.some((r) => r.when === "answered" || r.when === "unanswered");
    if (!alwaysJumps && questions[i + 1]) reachable.add(questions[i + 1].id);
    for (const r of rules) if (!isTerminal(r.goto)) reachable.add(r.goto);
    if (q.type === "single" || q.type === "multi") {
      for (const o of q.options) if (o.next && !isTerminal(o.next)) reachable.add(o.next);
    }
  }
  for (const q of questions) {
    if (!reachable.has(q.id)) {
      errors.push(`question "${q.id}" cannot be reached by any path through this screener`);
    }
  }

  return { errors, warnings };
}

/**
 * Validate a whole draft.
 *
 * `demographics` is validated by RECOMPUTING it from the shared block and
 * comparing, rather than by inspecting whatever the draft happens to carry.
 * That is the only way to catch a draft whose block was edited by hand or left
 * behind by an older `DEMOGRAPHICS_VERSION`.
 */
export function validateScreenerQuestions(args: {
  questions: readonly ScreenerQuestion[];
  demographicPatch?: DemographicPatch;
  demographicsVersion?: string;
  scoring: ScoringConfig;
  /**
   * `protocol` is one trial's criteria set and is held to SOP-CLIN-004's 5-10
   * band. `bank` is the Mega Screener's shared repository, which FRS-PROD-012
   * §Module 1 wants exhaustive across every protocol.
   *
   * Without this split the validator refuses the bank before it is built --
   * and the SOP's own rationale is about what ONE patient is asked for ONE
   * trial ("too strict causes high drop-offs; too lenient floods clinics"),
   * which says nothing about how many questions may exist in a library.
   */
  kind?: "protocol" | "bank" | "knockout";
}): AuthoringProblems {
  const errors: string[] = [];
  const warnings: string[] = [];
  // Phone-only questions are never asked online, so they do not count toward
  // what the online screener asks.
  const medical = args.questions.filter((q) => q.section === "medical" && q.askedBy !== "phone");

  /* ------------------------------------------------ phone-only questions */
  const phoneIds = new Set(args.questions.filter((q) => q.askedBy === "phone").map((q) => q.id));
  if (phoneIds.size > 0) {
    for (const [i, q] of args.questions.entries()) {
      const targets = [
        ...(q.branch ?? []).map((r) => r.goto),
        ...("options" in q && Array.isArray(q.options) ? q.options.map((o) => o.next ?? "") : []),
      ];
      const hit = targets.find((t) => phoneIds.has(t));
      if (hit) {
        warnings.push(
          `question ${i + 1} ("${q.id}") jumps to "${hit}", which is asked on the phone only. ` +
            "Online, the jump lands on the next online question after it.",
        );
      }
    }
  }

  /* ------------------------------------------------ SOP §4.1: the 5-10 rule */
  const kind = args.kind ?? "protocol";
  if (kind === "knockout" && medical.length > MAX_KNOCKOUT_QUESTIONS) {
    errors.push(
      `An advertiser-hosted screener asks at most ${MAX_KNOCKOUT_QUESTIONS} knock-out questions ` +
        `(got ${medical.length}). The advertiser's own page does the screening; ours only stops ` +
        "people it would certainly turn away.",
    );
  }
  // 5-10 is the target for the baseline draft, not a limit: after client review a
  // trial may genuinely need 3 questions or 14. Only an empty screener is refused.
  if (kind === "protocol" && medical.length === 0) {
    errors.push(
      "A screener needs at least one medical question asked online, or it cannot screen anybody.",
    );
  } else if (
    kind === "protocol" &&
    (medical.length < MIN_MEDICAL_QUESTIONS || medical.length > MAX_MEDICAL_QUESTIONS)
  ) {
    warnings.push(
      `${medical.length} medical questions, outside the usual ${MIN_MEDICAL_QUESTIONS}–${MAX_MEDICAL_QUESTIONS}. ` +
        "Fine if the trial needs it: too few floods the clinic with people who do not qualify; " +
        "too many and they give up part way.",
    );
  }

  /* ------------------------------------------------------ ids and structure */
  const seen = new Set<string>();
  const concepts = new Map<string, string>();
  const demographicIdSet = new Set(DEMOGRAPHIC_BLOCK.map((q) => q.id));
  for (const [i, q] of args.questions.entries()) {
    const at = `question ${i + 1} ("${q.id}")`;
    if (!q.id || !ID_RE.test(q.id)) {
      errors.push(`${at}: id must be lowercase letters, digits and underscores, 1-40 characters`);
    }
    if (seen.has(q.id)) errors.push(`${at}: duplicate id`);
    seen.add(q.id);
    if (demographicIdSet.has(q.id)) {
      errors.push(
        `${at}: this id belongs to the standard demographic block. Adjust the block instead of ` +
          "redefining the question, or the two will disagree about what the id means.",
      );
    }
    if (!q.prompt || q.prompt.trim().length < 5) errors.push(`${at}: needs a prompt`);

    errors.push(...checkPatientFacingCopy(q.prompt, `${at} prompt`));
    errors.push(...checkPatientFacingCopy(q.body, `${at} body`));
    errors.push(...checkPatientFacingCopy(q.help, `${at} help text`));

    if (q.weight < 0) errors.push(`${at}: weight cannot be negative`);
    if (q.severity !== "fatal" && q.weight === 0 && q.section === "medical") {
      warnings.push(`${at}: weight 0 and not fatal — this question cannot affect the outcome`);
    }

    if (q.type === "single" || q.type === "multi") {
      if (!Array.isArray(q.options) || q.options.length < 2) {
        errors.push(`${at}: needs at least two options`);
      } else {
        const values = new Set<string>();
        for (const o of q.options) {
          if (!o.value) errors.push(`${at}: an option is missing its value`);
          if (values.has(o.value)) errors.push(`${at}: duplicate option value "${o.value}"`);
          values.add(o.value);
        }
        // Unlike the pre-screener, a question that cannot fail is ORDINARY
        // here -- half the block is demographic capture. So this is a warning
        // on medical questions only, and silence everywhere else.
        if (q.section === "medical" && !q.options.some((o) => o.disqualifies)) {
          warnings.push(`${at}: no option disqualifies, so this question cannot filter anyone`);
        }
      }
    }

    // CG-7476: a calculated question's formula must parse and read only
    // earlier numbers (or the standard height, weight, age, BMI); otherwise it
    // would be unanswered for every patient, which nobody would notice.
    if (q.type === "derived" && q.source === "formula") {
      const formula = typeof q.formula === "string" ? q.formula : "";
      if (!formula.trim()) errors.push(`${at}: a calculated question needs a formula`);
      else for (const p of formulaProblems(formula, q.id, args.questions.slice(0, i))) errors.push(`${at}: ${p}`);
    }

    if (q.type === "number" || q.type === "derived") {
      if (q.min == null && q.max == null) {
        if (q.type === "number") errors.push(`${at}: a number question needs a min, a max, or both`);
      } else if (q.min != null && q.max != null && q.min > q.max) {
        errors.push(`${at}: min (${q.min}) is greater than max (${q.max})`);
      }
      if (q.tolerance != null) {
        if (q.tolerance <= 0 || q.tolerance >= 1) {
          errors.push(`${at}: tolerance is a fraction of the bound and must be between 0 and 1`);
        } else if (q.min != null && q.max != null && q.min !== 0) {
          // A band wider than the range itself means nothing can ever fail
          // outright, which is not what an author thinks they are configuring.
          const span = (q.max - q.min) / Math.abs(q.min);
          if (q.tolerance > span) {
            errors.push(
              `${at}: a tolerance of ${q.tolerance} is wider than the qualifying range itself, ` +
                "so no answer could ever fail outright",
            );
          }
        }
      }
    }

    if (q.type === "zip" && q.zips?.some((z) => !ZIP_RE.test(z))) {
      errors.push(`${at}: every targeted ZIP must be five digits`);
    }

    // "Same question as...": a reused answer is only safe if the tag is real
    // and the two questions take the same shape of answer.
    if (q.concept) {
      const c = getConcept(q.concept);
      if (!c || c.key.startsWith("demo.")) {
        errors.push(`${at}: "${q.concept}" is not a question other screeners share`);
      } else if (q.section !== "medical") {
        errors.push(`${at}: only medical questions can be marked "same question as"`);
      } else if (questionShape(q) !== c.shape) {
        errors.push(
          `${at}: "${c.label}" takes a ${c.shape} answer, but this question is ${q.type}, ` +
            "so an answer from another screener could not be reused here",
        );
      } else if (concepts.has(c.key)) {
        errors.push(`${at}: "${c.label}" is already used by question "${concepts.get(c.key)}"`);
      } else {
        concepts.set(c.key, q.id);
      }
    }
  }

  /* ------------------------------------------------------------- the graph */
  const graph = checkBranchGraph(args.questions);
  errors.push(...graph.errors);
  warnings.push(...graph.warnings);

  const split = checkMultiConditionSplit(args.questions);
  errors.push(...split.errors);
  warnings.push(...split.warnings);

  /* ------------------------------------------------------------- thresholds */
  const { reviewAt, failAt } = args.scoring;
  if (!Number.isFinite(reviewAt) || !Number.isFinite(failAt)) {
    errors.push("reviewAt and failAt must both be numbers");
  } else if (failAt <= reviewAt) {
    errors.push(
      `failAt (${failAt}) must be greater than reviewAt (${reviewAt}), or every patient who ` +
        "would go to chart review is rejected instead",
    );
  }
  if (args.scoring.ageOverride) {
    const { min, max } = args.scoring.ageOverride;
    if (min > max) errors.push(`the age override's min (${min}) is greater than its max (${max})`);
  }
  const bmiRange = args.scoring.bmiRange;
  for (const v of [bmiRange?.min, bmiRange?.max]) {
    if (v != null && (v < 10 || v > 80)) errors.push(`a BMI limit of ${v} is outside 10 to 80`);
  }
  if (bmiRange && bmiRange.min != null && bmiRange.max != null && bmiRange.min > bmiRange.max) {
    errors.push(`the BMI range's lowest (${bmiRange.min}) is above its highest (${bmiRange.max})`);
  }
  // A Computed question or the BMI range is worked out from standard questions.
  // With those switched off it can never have a value, and every patient would
  // stop on a question they are never shown (CG-7457).
  {
    const asked = new Set(materialiseDemographics(args.demographicPatch ?? {}).map((q) => q.id));
    const usesBmi =
      Boolean(bmiRange && (bmiRange.min != null || bmiRange.max != null)) ||
      args.questions.some((q) => q.type === "derived" && q.source === "bmi");
    const usesAge = args.questions.some((q) => q.type === "derived" && q.source === "age");
    if (usesBmi && (!asked.has("height") || !asked.has("weight"))) {
      errors.push(
        "a BMI rule needs the standard height and weight questions; tick both under Standard questions",
      );
    }
    if (usesAge && !asked.has("dob")) {
      errors.push("an age rule needs the standard date of birth question; tick it under Standard questions");
    }
  }

  // A screener with no fatal exclusion anywhere is almost always an authoring
  // slip -- a protocol has at least one thing that rules a patient out flat.
  if (medical.length > 0 && !medical.some((q) => q.severity === "fatal")) {
    warnings.push(
      "no medical question is a fatal exclusion. Most protocols have at least one criterion " +
        "that rules a patient out regardless of anything else",
    );
  }

  /* ----------------------------------------------------------- demographics */
  if (args.demographicsVersion && args.demographicsVersion !== DEMOGRAPHICS_VERSION) {
    errors.push(
      `this draft was built against demographic block ${args.demographicsVersion}, but the ` +
        `current block is ${DEMOGRAPHICS_VERSION}. Reopen and re-save the draft.`,
    );
  }
  for (const id of args.demographicPatch?.hidden ?? []) {
    if (UNHIDEABLE_IDS.includes(id)) {
      errors.push(
        `the demographic question "${id}" cannot be hidden — without it there is no lead to ` +
          "deliver or no way to route one",
      );
    }
  }
  const materialised = materialiseDemographics(args.demographicPatch);
  if (materialised.length === 0) errors.push("the demographic block cannot be empty");

  return { errors, warnings };
}

// Risen's validationKindFor and checkPublishCopy (web-page publish checks) are
// deliberately not copied: this app has no web screener pages.
