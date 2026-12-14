/**
 * check:screener-eval — the branching evaluator does not fail people it never
 * asked.
 *
 * THE ASSERTION THAT MATTERS MOST IS FIRST. `evaluatePrescreener` judges every
 * question and treats a blank as fatal; port that loop into a branching
 * screener and every patient on a short path is disqualified by the questions
 * the branch jumped over. The symptom is a 100% DQ rate, which reads exactly
 * like strict protocol criteria — nobody would look for a bug. So the skipped
 * set is pinned before anything else here.
 *
 * The rest covers the rules from FRS-PROD-004 Module 2 that are easy to get
 * subtly wrong: the band being the worst severity rather than a threshold on
 * the sum, borderline being all-or-nothing, a fatal exclusion still recording
 * every other reason, and the derived values being server truth.
 */
import { evaluateScreener, isSubmittable, traverse } from "../src/lib/screeners/evaluator";
import { BORDERLINE_MARGIN, DQ_WEIGHTS, marginRatio, scoreDisqualification } from "../src/lib/screeners/dq-score";
import { DEFAULT_AGE_MAX, DEFAULT_AGE_MIN } from "../src/lib/screeners/derive";
import { TERMINAL_FAIL } from "../src/lib/screeners/types";
import type { PublishedVersion, ScreenerQuestion, ScoringConfig } from "../src/lib/screeners/types";
import { validateScreenerQuestions } from "../src/lib/screeners/authoring";

const failures: string[] = [];
function check(name: string, condition: boolean, detail?: string) {
  if (!condition) failures.push(detail ? `${name}\n    ${detail}` : name);
}
function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `expected ${e}\n    actual   ${a}`);
}

const SCORING: ScoringConfig = { reviewAt: 10, failAt: 50 };
const asOf = new Date("2026-09-22T12:00:00");

function bool(
  id: string,
  extra: Partial<ScreenerQuestion> = {},
): ScreenerQuestion {
  return {
    id,
    type: "boolean",
    prompt: `${id}?`,
    section: "medical",
    required: true,
    weight: DQ_WEIGHTS.major,
    severity: "major",
    disqualifyOn: "no",
    ...extra,
  } as ScreenerQuestion;
}

function version(questions: ScreenerQuestion[], scoring: ScoringConfig = SCORING): PublishedVersion {
  return { questions, demographics: [], scoring };
}

/* ======================================================================== */
/* 1. THE LANDMINE                                                          */
/* ======================================================================== */

{
  // "Do you have a sore?" -> no -> skip straight past the two follow-ups.
  const qs: ScreenerQuestion[] = [
    bool("has_sore", {
      disqualifyOn: null, // a routing question: it excludes nobody
      severity: "minor",
      weight: DQ_WEIGHTS.minor,
      branch: [{ when: { equals: "no" }, goto: "wrap_up" }],
    }),
    bool("sore_size"),
    bool("sore_duration"),
    bool("wrap_up", { severity: "minor", weight: DQ_WEIGHTS.minor, disqualifyOn: null }),
  ];

  const t = traverse(qs, { has_sore: "no", wrap_up: "yes" });
  eq("the branch skips the two follow-ups", t.visited, ["has_sore", "wrap_up"]);
  eq("and records them as skipped", t.skipped, ["sore_size", "sore_duration"]);

  const v = evaluateScreener(version(qs), { has_sore: "no", wrap_up: "yes" }, { asOf });

  // This is the assertion. A skipped question is blank, and blank used to mean
  // fail. If this regresses, every short-path patient is disqualified.
  eq("a SKIPPED question is never unanswered", v.unansweredQuestionIds, []);
  eq("a skipped question contributes no score", v.score, 0);
  eq("a skipped question is in no severity bucket", v.fatalQuestionIds, []);
  eq("a short path still passes", v.outcome, "pass");
  check("a short path is submittable", isSubmittable(v));
  check(
    "a skipped question gets no perQuestion entry at all",
    v.perQuestion.sore_size === undefined && v.perQuestion.sore_duration === undefined,
  );
}

{
  // The same screener, taken the long way, must still work normally.
  const qs: ScreenerQuestion[] = [
    bool("has_sore", {
      disqualifyOn: null,
      severity: "minor",
      weight: DQ_WEIGHTS.minor,
      branch: [{ when: { equals: "no" }, goto: "wrap_up" }],
    }),
    bool("sore_size"),
    bool("wrap_up", { disqualifyOn: null, severity: "minor", weight: DQ_WEIGHTS.minor }),
  ];
  const v = evaluateScreener(version(qs), { has_sore: "yes", sore_size: "yes", wrap_up: "yes" }, { asOf });
  eq("the long path visits everything", v.visitedQuestionIds, ["has_sore", "sore_size", "wrap_up"]);
  eq("and skips nothing", v.skippedQuestionIds, []);
  eq("and passes", v.outcome, "pass");

  const blocked = evaluateScreener(version(qs), { has_sore: "yes", wrap_up: "yes" }, { asOf });
  eq("a VISITED required blank is unanswered", blocked.unansweredQuestionIds, ["sore_size"]);
  check("and blocks submission", !isSubmittable(blocked));
}

{
  const qs: ScreenerQuestion[] = [
    bool("a", { disqualifyOn: null, branch: [{ when: "qualifies", goto: "END" }] }),
    bool("b"),
    bool("c"),
  ];
  const t = traverse(qs, { a: "yes" });
  eq("END stops the walk", t.visited, ["a"]);
  eq("and everything after is skipped", t.skipped, ["b", "c"]);
}

{
  // A backward target is a publish-blocking authoring error; if one ever
  // reaches the evaluator it must not hang.
  const qs: ScreenerQuestion[] = [
    bool("a", { disqualifyOn: null }),
    bool("b", { disqualifyOn: null, branch: [{ when: "qualifies", goto: "a" }] }),
  ];
  const t = traverse(qs, { a: "yes", b: "yes" });
  check("a backward target cannot loop", t.visited.length <= qs.length, JSON.stringify(t.visited));
}

{
  const qs: ScreenerQuestion[] = [
    bool("a", { disqualifyOn: null, branch: [{ when: "qualifies", goto: "nowhere" }] }),
    bool("b", { disqualifyOn: null }),
  ];
  const t = traverse(qs, { a: "yes", b: "yes" });
  eq("an unresolvable target falls through rather than truncating", t.visited, ["a", "b"]);
}

{
  const qs: ScreenerQuestion[] = [
    bool("a", {
      disqualifyOn: null,
      branch: [
        { when: "answered", goto: "c" },
        { when: { equals: "yes" }, goto: "END" },
      ],
    }),
    bool("b", { disqualifyOn: null }),
    bool("c", { disqualifyOn: null }),
  ];
  const t = traverse(qs, { a: "yes", c: "yes" });
  eq("the FIRST matching branch rule wins", t.visited, ["a", "c"]);
}

/* ======================================================================== */
/* 2. SEVERITY, SCORE AND OUTCOME                                           */
/* ======================================================================== */

{
  const qs = [bool("dx", { severity: "fatal", weight: DQ_WEIGHTS.fatal }), bool("meds"), bool("other")];
  const v = evaluateScreener(version(qs), { dx: "no", meds: "no", other: "no" }, { asOf });

  eq("a fatal exclusion fails", v.outcome, "fail");
  // Accumulation continues past the fatal: two exclusions is a different
  // targeting signal from one, and that is the only reason the ids are kept.
  eq("every reason is still recorded past the fatal", v.reasons.length, 3);
  eq("the fatal bucket", v.fatalQuestionIds, ["dx"]);
  eq("the major bucket", v.majorQuestionIds, ["meds", "other"]);
  eq("score sums every failure", v.score, DQ_WEIGHTS.fatal + DQ_WEIGHTS.major * 2);
}

{
  // A fatal exclusion must fail even if the thresholds are mistuned above it.
  const qs = [bool("dx", { severity: "fatal", weight: DQ_WEIGHTS.fatal })];
  const v = evaluateScreener(version(qs, { reviewAt: 500, failAt: 900 }), { dx: "no" }, { asOf });
  eq("a fatal exclusion ignores the thresholds", v.outcome, "fail");
}

{
  const qs = [bool("meds")]; // major = 25, reviewAt 10, failAt 50
  const v = evaluateScreener(version(qs), { meds: "no" }, { asOf });
  eq("one major lands in review, not failure", v.outcome, "review");
  eq("and scores its weight", v.score, DQ_WEIGHTS.major);
}

{
  const qs = [bool("m1"), bool("m2")]; // 25 + 25 = 50 == failAt
  const v = evaluateScreener(version(qs), { m1: "no", m2: "no" }, { asOf });
  eq("the failAt threshold is inclusive", v.outcome, "fail");
}

{
  const qs = [bool("m1", { severity: "minor", weight: DQ_WEIGHTS.minor })]; // 5 < reviewAt 10
  const v = evaluateScreener(version(qs), { m1: "no" }, { asOf });
  eq("a single minor below reviewAt still passes", v.outcome, "pass");
  eq("but the reason is recorded", v.reasons.length, 1);
}

/* ======================================================================== */
/* 3. THE BORDERLINE BAND                                                   */
/* ======================================================================== */

const bmiQ = (tolerance: number | null): ScreenerQuestion => ({
  id: "bmi",
  type: "derived",
  source: "bmi",
  prompt: "BMI",
  section: "medical",
  required: true,
  weight: DQ_WEIGHTS.major,
  severity: "major",
  min: 30,
  max: 45,
  tolerance,
});

{
  // 703*190/70^2 = 27.3, which is 9% below the floor of 30 -> inside a 10% band.
  const v = evaluateScreener(version([bmiQ(BORDERLINE_MARGIN)]), { height: 70, weight: 190 }, { asOf });
  eq("a near miss is flagged, not failed", v.perQuestion.bmi.judged, "flag");
  eq("its severity is demoted to minor", v.perQuestion.bmi.severity, "minor");
  eq("it lands in the borderline bucket", v.borderlineQuestionIds, ["bmi"]);
  eq("and scores the minor weight, not the authored one", v.score, DQ_WEIGHTS.minor);
  eq("so it does not reach review on its own", v.outcome, "pass");
}

{
  // 703*150/70^2 = 21.5, which is 28% below the floor -- not a near miss.
  const v = evaluateScreener(version([bmiQ(BORDERLINE_MARGIN)]), { height: 70, weight: 150 }, { asOf });
  eq("a wide miss keeps its authored severity", v.perQuestion.bmi.severity, "major");
  eq("and is not borderline", v.borderlineQuestionIds, []);
  eq("and reaches review", v.outcome, "review");
}

{
  const v = evaluateScreener(version([bmiQ(null)]), { height: 70, weight: 190 }, { asOf });
  eq("with no tolerance authored there is no borderline band at all", v.perQuestion.bmi.severity, "major");
  check(
    "an absent tolerance must not silently grant a 10% grace band -- that would loosen protocols nobody agreed to loosen",
    v.borderlineQuestionIds.length === 0,
  );
}

check("the tolerance boundary is inclusive", (() => {
  // exactly 10% below a floor of 30 is 27.0
  const r = marginRatio(27, { min: 30, max: 45 });
  return r !== null && Math.abs(r - 0.1) < 1e-9;
})());

eq("marginRatio is null inside the range", marginRatio(35, { min: 30, max: 45 }), null);
eq("marginRatio measures against the bound that was missed", marginRatio(54, { min: 30, max: 45 }), 0.2);
eq("marginRatio is null against a zero bound", marginRatio(-1, { min: 0 }), null);

/* ======================================================================== */
/* 4. THE THREE dq-score RULES                                              */
/* ======================================================================== */

{
  const four = scoreDisqualification([
    { questionId: "a", severity: "minor", marginRatio: null },
    { questionId: "b", severity: "minor", marginRatio: null },
    { questionId: "c", severity: "minor", marginRatio: null },
    { questionId: "d", severity: "minor", marginRatio: null },
  ]);
  eq("four minors score 20", four.score, 20);
  // RULE 1. Summing across severities and then banding is the tempting
  // shortcut, and it fills the chart-review queue with people nobody should
  // review.
  eq("but four minors are still MINOR, not major", four.band, "minor");
}

{
  const mixed = scoreDisqualification([
    { questionId: "a", severity: "minor", marginRatio: 0.02 },
    { questionId: "b", severity: "fatal", marginRatio: null },
  ]);
  eq("the band is the worst severity present", mixed.band, "fatal");
  // RULE 2. One fatal exclusion beside a near-miss is not borderline.
  check("a set containing a fatal is never borderline", mixed.borderline === false);
}

{
  const allMinor = scoreDisqualification([
    { questionId: "a", severity: "minor", marginRatio: 0.02 },
    { questionId: "b", severity: "minor", marginRatio: null },
  ]);
  check("all-minor with one near miss is borderline", allMinor.borderline === true);
}

{
  const noMargin = scoreDisqualification([{ questionId: "a", severity: "minor", marginRatio: null }]);
  check(
    "a minor with no numeric margin is not borderline -- a yes/no exclusion is not 'nearly' anything",
    noMargin.borderline === false,
  );
}

{
  const none = scoreDisqualification([]);
  eq("nothing failed means no band", none.band, null);
  eq("and a zero score", none.score, 0);
  check("and not borderline", none.borderline === false);
}

/* ======================================================================== */
/* 5. DERIVED VALUES ARE SERVER TRUTH                                       */
/* ======================================================================== */

const ageQ: ScreenerQuestion = {
  id: "age",
  type: "derived",
  source: "age",
  prompt: "Age",
  section: "demographics",
  required: true,
  weight: DQ_WEIGHTS.fatal,
  severity: "fatal",
};

{
  const v = evaluateScreener(
    { questions: [], demographics: [ageQ], scoring: SCORING },
    { dob: "2010-01-01", age: 40 },
    { asOf },
  );
  eq("a client-supplied age is discarded", v.derived.age, 16);
  eq("so the default age gate excludes them", v.outcome, "fail");
  eq("and records it as fatal", v.fatalQuestionIds, ["age"]);
}

{
  const v = evaluateScreener(
    { questions: [], demographics: [ageQ], scoring: SCORING },
    { dob: "1990-03-01" },
    { asOf },
  );
  eq("an in-range age passes the default gate", v.outcome, "pass");
  eq("and the computed age is reported", v.derived.age, 36);
}

{
  // SOP-CLIN-004: "unless protocol dictates otherwise".
  const paediatric: ScoringConfig = { ...SCORING, ageOverride: { min: 2, max: 17 } };
  const v = evaluateScreener(
    { questions: [], demographics: [ageQ], scoring: paediatric },
    { dob: "2014-01-01" },
    { asOf },
  );
  eq("a protocol override replaces the default gate", v.outcome, "pass");

  const adult = evaluateScreener(
    { questions: [], demographics: [ageQ], scoring: paediatric },
    { dob: "1990-01-01" },
    { asOf },
  );
  eq("and excludes those outside the override", adult.outcome, "fail");
}

{
  const bounded: ScreenerQuestion = { ...ageQ, min: 40, max: 60 } as ScreenerQuestion;
  const v = evaluateScreener(
    { questions: [], demographics: [bounded], scoring: SCORING },
    { dob: "1990-03-01" },
    { asOf },
  );
  eq("authored bounds win over the SOP default", v.outcome, "fail");
}

check(
  `the SOP default gate is ${DEFAULT_AGE_MIN}-${DEFAULT_AGE_MAX}`,
  DEFAULT_AGE_MIN === 18 && DEFAULT_AGE_MAX === 75,
);

/* ======================================================================== */
/* 6. IDENTITY FIELDS AND OPTIONAL BLANKS                                   */
/* ======================================================================== */

{
  const contact: ScreenerQuestion[] = [
    { id: "email", type: "email", prompt: "Email", section: "contact", required: true, weight: 0, severity: "minor" },
    { id: "middle", type: "text", prompt: "Middle name", section: "contact", required: false, weight: 0, severity: "minor" },
  ];
  const v = evaluateScreener({ questions: [], demographics: contact, scoring: SCORING }, { email: "a@b.com" }, { asOf });
  eq("an OPTIONAL blank does not block submission", v.unansweredQuestionIds, []);
  check("so the screener is submittable", isSubmittable(v));
  eq("and an identity field can never disqualify anyone", v.outcome, "pass");

  const missing = evaluateScreener({ questions: [], demographics: contact, scoring: SCORING }, {}, { asOf });
  eq("a REQUIRED blank does block", missing.unansweredQuestionIds, ["email"]);
  eq("but is not a failure", missing.outcome, "pass");
}

{
  const consent: ScreenerQuestion[] = [
    { id: "tcpa", type: "consent", policyKey: "tcpa", prompt: "Agree?", section: "contact", required: true, weight: DQ_WEIGHTS.fatal, severity: "fatal" },
  ];
  const refused = evaluateScreener({ questions: [], demographics: consent, scoring: SCORING }, { tcpa: "no" }, { asOf });
  eq("refusing consent stops the screener", refused.outcome, "fail");
  const given = evaluateScreener({ questions: [], demographics: consent, scoring: SCORING }, { tcpa: "yes" }, { asOf });
  eq("giving consent does not", given.outcome, "pass");
}

/* ======================================================================== */
/* 7. OFFER 849 — the real screener, rebuilt from the config sheet          */
/* ======================================================================== */
/*
 * EverFlow Offer 849, Amgen Heart Failure + Obesity. Transcribed from the
 * config workbook's `Question ID | … | Next Step | Score` columns, mapping
 * their binary model onto ours: score 1 -> disqualifies + TY-DQ + fatal,
 * score 0 -> carry on. The two "I don't know" options score zero and continue
 * in their model, which cannot say that somebody still has to make a phone
 * call. Ours can, and that is what flagForReview is for.
 *
 * This is the acceptance test for the engine: the rebuilt screener must
 * reproduce the live SurveySparrow build's documented DNQ paths exactly.
 */
{
  type Opt = { value: string; label: string; disqualifies?: boolean; next?: string; flagForReview?: boolean; reviewNote?: string };
  const dq = (value: string, label: string): Opt => ({ value, label, disqualifies: true, next: TERMINAL_FAIL });
  const go = (value: string, label: string, next: string): Opt => ({ value, label, next });
  const unsure = (value: string, label: string, next: string, note: string): Opt => ({
    value,
    label,
    next,
    flagForReview: true,
    reviewNote: note,
  });

  const single = (id: string, prompt: string, options: Opt[], extra: Record<string, unknown> = {}): ScreenerQuestion =>
    ({
      id,
      type: "single",
      prompt,
      section: "medical",
      required: true,
      weight: DQ_WEIGHTS.fatal,
      severity: "fatal",
      options,
      ...extra,
    }) as ScreenerQuestion;

  const OFFER_849: ScreenerQuestion[] = [
    single("hf_diagnosis", "Have you been officially diagnosed with Heart Failure?", [
      go("yes", "Yes", "hf_meds"),
      dq("no", "No"),
    ]),
    single("hf_meds", "Are you currently taking at least one daily medication for it?", [
      go("yes", "Yes", "weight_rx_90d"),
      dq("no", "No"),
      unsure("unsure", "I don't know / I'm not sure", "weight_rx_90d", "Send to Phone Screen to verify meds"),
    ]),
    single("weight_rx_90d", "In the past 90 days, have you taken any prescription weight-loss medication?", [
      dq("yes", "Yes"),
      go("no", "No", "lvef"),
    ]),
    single("lvef", "Have you been told your Left Ventricular Ejection Fraction is 40% or lower?", [
      dq("yes", "Yes"),
      go("no", "No (my LVEF is greater than 40%)", "cardiac_event_60d"),
      unsure("unsure", "I don't know / I'm not sure", "cardiac_event_60d", "Can be measured at the site"),
    ]),
    single("cardiac_event_60d", "In the past 60 days, have you had a heart attack or a stroke?", [
      dq("yes", "Yes"),
      go("no", "No", "t1d_or_insulin"),
    ]),
    single("t1d_or_insulin", "Have you been diagnosed with Type 1 Diabetes, or do you use insulin?", [
      dq("yes", "Yes"),
      go("no", "No", "exclusions"),
    ]),
    single(
      "exclusions",
      "Do any of the following statements apply to you?",
      [dq("yes", "Yes, one or more apply"), go("no", "No, none apply", "medical_records")],
      {
        // SOP-CLIN-004 Rule #2 as the real screener writes it: four conditions,
        // one Yes/No, the list inside the question body.
        body: [
          "- You have had cancer in the past 5 years.",
          "- You have had a heart or other major organ transplant.",
          "- You have recently had, or plan to have, bariatric weight-loss surgery.",
          "- You have a blood pressure reading consistently over 180.",
        ].join("\n"),
      },
    ),
    // Both answers carry on and score zero in their sheet. It collects, it does
    // not screen -- but the clinic still wants to know.
    single(
      "medical_records",
      "Are you able to bring your medical records to your visit?",
      [
        { value: "yes", label: "Yes, I can provide them" },
        { value: "no", label: "No, I cannot provide them" },
      ],
      { severity: "guidance", weight: 0 },
    ),
  ];

  const v849 = { questions: OFFER_849, demographics: [], scoring: SCORING };
  const CLEAN: Record<string, string> = {
    hf_diagnosis: "yes",
    hf_meds: "yes",
    weight_rx_90d: "no",
    lvef: "no",
    cardiac_event_60d: "no",
    t1d_or_insulin: "no",
    exclusions: "no",
    medical_records: "yes",
  };

  {
    const r = validateScreenerQuestions({ questions: OFFER_849, scoring: SCORING });
    check("Offer 849 publishes cleanly through the SOP validator", r.errors.length === 0, r.errors.join("\n    "));
    check("and its 8 medical questions sit inside the 5-10 band", OFFER_849.length === 8);
  }

  {
    const v = evaluateScreener(v849, CLEAN, { asOf });
    eq("a clean run walks every question", v.visitedQuestionIds.length, 8);
    eq("and passes", v.outcome, "pass");
    eq("with no score", v.score, 0);
    eq("and no terminal — it simply ran out of questions", v.terminal, null);
  }

  // The documented DNQ paths, one per question.
  const dqPaths: [string, string, string][] = [
    ["hf_diagnosis", "no", "Q2 No"],
    ["hf_meds", "no", "Q3 No"],
    ["weight_rx_90d", "yes", "Q4 Yes"],
    ["lvef", "yes", "Q5 Yes"],
    ["cardiac_event_60d", "yes", "Q6 Yes"],
    ["t1d_or_insulin", "yes", "Q7 Yes"],
    ["exclusions", "yes", "Q8 Yes, one or more apply"],
  ];
  for (const [id, answer, label] of dqPaths) {
    const v = evaluateScreener(v849, { ...CLEAN, [id]: answer }, { asOf });
    eq(`${label} disqualifies`, v.outcome, "fail");
    eq(`${label} lands on the DQ page`, v.terminal, TERMINAL_FAIL);
  }

  {
    // The whole reason the engine has three outcomes. Their sheet scores this
    // zero and calls it a pass; somebody still has to ring the patient.
    const v = evaluateScreener(v849, { ...CLEAN, hf_meds: "unsure" }, { asOf });
    eq("Q3 'I don't know' goes to review, not a clean pass", v.outcome, "review");
    eq("and carries the coordinator's note", v.reviewFlags.length, 1);
    eq("naming the action", v.reviewFlags[0].note, "Send to Phone Screen to verify meds");
    eq("while the score stays zero", v.score, 0);
    eq("and the walk continues past it", v.visitedQuestionIds.includes("weight_rx_90d"), true);
  }

  {
    const v = evaluateScreener(v849, { ...CLEAN, lvef: "unsure" }, { asOf });
    eq("Q5 'I don't know' also reviews rather than failing", v.outcome, "review");
    eq("with its own note", v.reviewFlags[0].note, "Can be measured at the site");
  }

  {
    const v = evaluateScreener(v849, { ...CLEAN, hf_meds: "unsure", lvef: "unsure" }, { asOf });
    eq("two uncertain answers produce two notes", v.reviewFlags.length, 2);
    eq("and still only review", v.outcome, "review");
  }

  {
    const v = evaluateScreener(v849, { ...CLEAN, hf_meds: "unsure", exclusions: "yes" }, { asOf });
    eq("an exclusion outranks a review flag", v.outcome, "fail");
  }

  for (const answer of ["yes", "no"]) {
    const v = evaluateScreener(v849, { ...CLEAN, medical_records: answer }, { asOf });
    eq(`Q9 "${answer}" does not change the outcome`, v.outcome, "pass");
    eq(`Q9 "${answer}" scores nothing`, v.score, 0);
    check(`Q9 "${answer}" is recorded as a note, not a failure`, v.perQuestion.medical_records.judged !== "fail");
  }

  {
    // Consistency: the config states the destination, our engine states the
    // severity. If they disagree, the outcome depends on which one you read.
    const inconsistent = OFFER_849.map((q) =>
      q.id !== "hf_diagnosis"
        ? q
        : ({
            ...q,
            options: [
              { value: "yes", label: "Yes", next: "hf_meds" },
              { value: "no", label: "No", next: TERMINAL_FAIL },
            ],
          } as ScreenerQuestion),
    );
    const r = validateScreenerQuestions({ questions: inconsistent, scoring: SCORING });
    check(
      "an option routed to the DQ page but not marked disqualifying is refused",
      r.errors.some((e) => e.includes("not marked as disqualifying")),
      r.errors.join("; "),
    );
  }

  {
    const backward = OFFER_849.map((q) =>
      q.id !== "lvef"
        ? q
        : ({
            ...q,
            options: [dq("yes", "Yes"), go("no", "No", "hf_diagnosis")],
          } as ScreenerQuestion),
    );
    check(
      "an option pointing backward is refused — the walk has no cycle guard",
      validateScreenerQuestions({ questions: backward, scoring: SCORING }).errors.some((e) =>
        e.includes("BACKWARD"),
      ),
    );
  }
}

/* ------------------------------------------------------------------- report */

/* ======================================================================== */
/* THE WEIGHT BOX COUNTS                                                    */
/* ======================================================================== */

{
  // One major answered wrong, with a hand-tuned weight of 40 instead of 25.
  const heavy = [bool("on_banned_drug", { weight: 40 })];
  const v = evaluateScreener(version(heavy), { on_banned_drug: "no" }, { asOf });
  eq("the typed weight is the score, not the severity default", v.score, 40);
  eq("and what the Responses page shows matches it", v.reasons[0]?.weight, 40);
  eq("40 is still under failAt 50, so review", v.outcome, "review");

  const two = [bool("a", { weight: 30 }), bool("b", { weight: 30 })];
  const both = evaluateScreener(version(two), { a: "no", b: "no" }, { asOf });
  eq("two weight-30 majors add to 60", both.score, 60);
  eq("and fail at failAt 50", both.outcome, "fail");

  const light = [bool("a", { weight: 5 })];
  eq(
    "a major tuned down to 5 no longer sends anyone to review",
    evaluateScreener(version(light), { a: "no" }, { asOf }).outcome,
    "pass",
  );

  const fatal = [bool("no_diagnosis", { severity: "fatal", weight: 1 })];
  eq(
    "a Disqualified answer still fails whatever weight is typed",
    evaluateScreener(version(fatal), { no_diagnosis: "no" }, { asOf }).outcome,
    "fail",
  );

  const guidance = [bool("records", { severity: "guidance", weight: 50 })];
  eq(
    "a guidance question never scores, whatever weight is typed",
    evaluateScreener(version(guidance), { records: "no" }, { asOf }).score,
    0,
  );

  eq(
    "a failure with no weight falls back to the severity default",
    scoreDisqualification([{ questionId: "x", severity: "major", marginRatio: null }]).score,
    DQ_WEIGHTS.major,
  );
}

/* ======================================================================== */
/* WASHOUT: a fail that is "not yet", not "no" (FRS-PROD-004 §2.1)          */
/* ======================================================================== */

{
  const onDrug = bool("on_allopurinol", { disqualifyOn: "yes", severity: "fatal", washoutDays: 30 });
  const longer = bool("on_febuxostat", { disqualifyOn: "yes", severity: "fatal", washoutDays: 45 });
  const noGout = bool("has_gout", { disqualifyOn: "no", severity: "fatal" });
  const a = evaluateScreener(version([noGout, onDrug, longer]), { has_gout: "yes", on_allopurinol: "yes", on_febuxostat: "no" }, { asOf });
  eq("failing only a washout question is a fail", a.outcome, "fail");
  eq("with that question's washout", a.washoutDays, 30);
  const b = evaluateScreener(version([noGout, onDrug, longer]), { has_gout: "yes", on_allopurinol: "yes", on_febuxostat: "yes" }, { asOf });
  eq("several washouts: the longest", b.washoutDays, 45);
  const c = evaluateScreener(version([noGout, onDrug]), { has_gout: "no", on_allopurinol: "yes" }, { asOf });
  eq("one permanent failure beside it: waiting changes nothing", c.washoutDays, null);
  const d = evaluateScreener(version([noGout, onDrug]), { has_gout: "yes", on_allopurinol: "no" }, { asOf });
  eq("a pass is no washout candidate", d.washoutDays, null);
  const e = evaluateScreener(version([bool("x", { disqualifyOn: "yes", severity: "fatal", washoutDays: 9999 })]), { x: "yes" }, { asOf });
  eq("a washout is capped at a year", e.washoutDays, 365);
}

/* ======================================================================== */
/* CG-7457: A COMPUTED BMI IS WORKED OUT, NEVER ASKED, AND CAN BE SCORED    */
/* ======================================================================== */

{
  // 70 in tall: 150 lb is a BMI of about 21.5, 250 lb about 35.9.
  const slim = { height: 70, weight: 150 };
  const heavy = { height: 70, weight: 250 };

  // A medical "Computed (age or BMI)" question under its own id. It used to read
  // answers.q10, which nothing writes: always unanswered.
  const q10 = {
    id: "q10",
    type: "derived",
    source: "bmi",
    prompt: "BMI",
    section: "medical",
    required: true,
    weight: DQ_WEIGHTS.major,
    severity: "major",
    min: 18,
    max: 30,
  } as ScreenerQuestion;
  const inRange = evaluateScreener(version([q10]), slim, { asOf });
  check("a Computed BMI question takes the BMI from height and weight", inRange.perQuestion.q10?.judged === "pass", JSON.stringify(inRange.perQuestion.q10));
  check("and is not left unanswered", !inRange.unansweredQuestionIds.includes("q10"));
  const outOfRange = evaluateScreener(version([q10]), heavy, { asOf });
  check("a BMI outside a Computed question's range fails it", outOfRange.perQuestion.q10?.judged === "fail", JSON.stringify(outOfRange.perQuestion.q10));

  // The scoring card's BMI range, on the standard BMI row (weight 0 by default).
  const stdBmi = {
    id: "bmi",
    type: "derived",
    source: "bmi",
    prompt: "BMI",
    section: "demographics",
    required: false,
    weight: 0,
    severity: "minor",
  } as ScreenerQuestion;
  const withRange: PublishedVersion = {
    questions: [],
    demographics: [stdBmi],
    scoring: { ...SCORING, bmiRange: { min: 18.5, max: 30 } },
  };
  eq("the BMI range passes a BMI inside it", evaluateScreener(withRange, slim, { asOf }).outcome, "pass");
  eq("the BMI range fails a BMI outside it", evaluateScreener(withRange, heavy, { asOf }).outcome, "fail");
  eq(
    "with no BMI range the standard BMI still only collects",
    evaluateScreener({ ...withRange, scoring: SCORING }, heavy, { asOf }).outcome,
    "pass",
  );

  // A BMI rule with height or weight switched off can never have a value.
  const noHeight = validateScreenerQuestions({
    questions: [q10],
    demographicPatch: { hidden: ["height"] },
    scoring: SCORING,
  });
  check(
    "publishing refuses a BMI rule without the height question",
    noHeight.errors.some((e) => /height and weight/.test(e)),
    JSON.stringify(noHeight.errors),
  );
  const rangeNoWeight = validateScreenerQuestions({
    questions: [],
    demographicPatch: { hidden: ["weight"] },
    scoring: { ...SCORING, bmiRange: { min: 18.5, max: 30 } },
  });
  check(
    "and refuses the BMI range without the weight question",
    rangeNoWeight.errors.some((e) => /height and weight/.test(e)),
    JSON.stringify(rangeNoWeight.errors),
  );
}

if (failures.length > 0) {
  console.error(`\ncheck:screener-eval FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  console.error("");
  process.exit(1);
}
console.log("check:screener-eval OK — skipped questions count for nothing, and severity bands are not thresholds");
