/**
 * check:screening-core — the pre-screener's verdicts must not have changed.
 *
 * WHY THIS EXISTS
 * The per-question rules were lifted out of `prescreener-logic.ts` into
 * `src/lib/screening/core.ts` so the clinical-trial screener can share them.
 * That refactor touched the function that decides who gets handed to a sponsor.
 * A behaviour change there is silent: the page still renders, the handoff still
 * writes, and the only symptom is a pass rate that moved for no stated reason.
 *
 * So this script does not test the core in isolation. It replays golden
 * fixtures through the PUBLIC `evaluatePrescreener` and asserts the exact
 * verdict — outcome, failed ids in order, unanswered ids in order — that the
 * pre-screener produced before the extraction. The expectations below were
 * derived from the pre-extraction implementation, not from the new one.
 *
 * It also pins the three rules that look like bugs and are not, because those
 * are the ones a future tidy-up will "fix".
 */
import {
  NONE_VALUE,
  evaluatePrescreener,
  validateQuestions,
  type PrescreenerAnswers,
  type PrescreenerQuestion,
  type PrescreenerVerdict,
} from "../src/lib/trials/prescreener-logic";
import { NONE_VALUE as CORE_NONE_VALUE, judgeZip } from "../src/lib/screening/core";

const failures: string[] = [];

function check(name: string, condition: boolean, detail?: string) {
  if (!condition) failures.push(detail ? `${name}\n    ${detail}` : name);
}

function verdictOf(questions: PrescreenerQuestion[], answers: PrescreenerAnswers): string {
  const v: PrescreenerVerdict = evaluatePrescreener(questions, answers);
  return `${v.outcome}|failed=[${v.failedQuestionIds.join(",")}]|unanswered=[${v.unansweredQuestionIds.join(",")}]`;
}

function expectVerdict(
  name: string,
  questions: PrescreenerQuestion[],
  answers: PrescreenerAnswers,
  expected: string,
) {
  const actual = verdictOf(questions, answers);
  check(name, actual === expected, `expected ${expected}\n    actual   ${actual}`);
}

/* ------------------------------------------------------------------ fixtures */

/** A realistic four-arm set: one of every question type the union supports. */
const ALL_TYPES: PrescreenerQuestion[] = [
  { id: "diagnosed", type: "boolean", prompt: "Diagnosed?", disqualifyOn: "no" },
  {
    id: "treatment",
    type: "single",
    prompt: "Current treatment?",
    options: [
      { value: "none", label: "None" },
      { value: "surgery", label: "Surgery", disqualifies: true },
    ],
  },
  {
    id: "conditions",
    type: "multi",
    prompt: "Any of these?",
    options: [
      { value: NONE_VALUE, label: "None of these" },
      { value: "cancer", label: "Cancer", disqualifies: true },
      { value: "asthma", label: "Asthma" },
    ],
  },
  { id: "age", type: "number", prompt: "Age?", min: 18, max: 75 },
  { id: "zip", type: "zip", prompt: "ZIP?", zips: ["30301", "30302"] },
];

const PASSING: PrescreenerAnswers = {
  diagnosed: "yes",
  treatment: "none",
  conditions: [NONE_VALUE],
  age: 40,
  zip: "30301",
};

/* -------------------------------------------------------- the golden replays */

expectVerdict("a fully qualifying set passes", ALL_TYPES, PASSING, "pass|failed=[]|unanswered=[]");

expectVerdict(
  "boolean disqualifyOn:no fails on a 'no'",
  ALL_TYPES,
  { ...PASSING, diagnosed: "no" },
  "fail|failed=[diagnosed]|unanswered=[]",
);

expectVerdict(
  "boolean accepts the native boolean form too",
  ALL_TYPES,
  { ...PASSING, diagnosed: false },
  "fail|failed=[diagnosed]|unanswered=[]",
);

expectVerdict(
  "a disqualifying single-select fails",
  ALL_TYPES,
  { ...PASSING, treatment: "surgery" },
  "fail|failed=[treatment]|unanswered=[]",
);

expectVerdict(
  "a number below min fails",
  ALL_TYPES,
  { ...PASSING, age: 17 },
  "fail|failed=[age]|unanswered=[]",
);

expectVerdict(
  "a number above max fails",
  ALL_TYPES,
  { ...PASSING, age: 76 },
  "fail|failed=[age]|unanswered=[]",
);

expectVerdict(
  "the range is INCLUSIVE at both bounds",
  ALL_TYPES,
  { ...PASSING, age: 18 },
  "pass|failed=[]|unanswered=[]",
);
expectVerdict(
  "the range is inclusive at the upper bound",
  ALL_TYPES,
  { ...PASSING, age: 75 },
  "pass|failed=[]|unanswered=[]",
);

expectVerdict(
  "an out-of-area ZIP fails",
  ALL_TYPES,
  { ...PASSING, zip: "90210" },
  "fail|failed=[zip]|unanswered=[]",
);

expectVerdict(
  "EVERY question is judged, not short-circuited at the first failure",
  ALL_TYPES,
  { ...PASSING, diagnosed: "no", treatment: "surgery", age: 9 },
  "fail|failed=[diagnosed,treatment,age]|unanswered=[]",
);

expectVerdict(
  "failed ids come back in QUESTION order, not answer order",
  ALL_TYPES,
  { ...PASSING, zip: "90210", diagnosed: "no" },
  "fail|failed=[diagnosed,zip]|unanswered=[]",
);

expectVerdict(
  "a blank answer is unanswered, and a blank never passes",
  ALL_TYPES,
  { ...PASSING, diagnosed: null },
  "fail|failed=[]|unanswered=[diagnosed]",
);

expectVerdict(
  "an entirely empty answer set is every question unanswered",
  ALL_TYPES,
  {},
  "fail|failed=[]|unanswered=[diagnosed,treatment,conditions,age,zip]",
);

/* ------------------------------- the three rules that look like bugs and are not */

expectVerdict(
  "RULE 1: an unknown option value is UNANSWERED, never a free pass",
  ALL_TYPES,
  { ...PASSING, treatment: "chiropractic" },
  "fail|failed=[]|unanswered=[treatment]",
);

expectVerdict(
  "RULE 1 on multi: every selection unknown means unanswered",
  ALL_TYPES,
  { ...PASSING, conditions: ["gout", "shingles"] },
  "fail|failed=[]|unanswered=[conditions]",
);

expectVerdict(
  "RULE 3: one disqualifying selection fails even beside a harmless one",
  ALL_TYPES,
  { ...PASSING, conditions: ["asthma", "cancer"] },
  "fail|failed=[conditions]|unanswered=[]",
);

expectVerdict(
  "a multi of only harmless selections passes",
  ALL_TYPES,
  { ...PASSING, conditions: ["asthma"] },
  "pass|failed=[]|unanswered=[]",
);

{
  const informational: PrescreenerQuestion[] = [
    { id: "diagnosed", type: "boolean", prompt: "Diagnosed?", disqualifyOn: "no" },
    { id: "zip", type: "zip", prompt: "ZIP?" },
  ];
  expectVerdict(
    "RULE 2: an absent ZIP allow-list cannot fail anyone",
    informational,
    { diagnosed: "yes", zip: "99999" },
    "pass|failed=[]|unanswered=[]",
  );
  expectVerdict(
    "RULE 2: an EMPTY ZIP allow-list also cannot fail anyone",
    [informational[0], { id: "zip", type: "zip", prompt: "ZIP?", zips: [] }],
    { diagnosed: "yes", zip: "99999" },
    "pass|failed=[]|unanswered=[]",
  );
}

check(
  "a malformed ZIP is unanswered, never a fail — we cannot say someone is out of area when we could not read where they are",
  judgeZip("3030", ["30301"]) === "unanswered" && judgeZip("", ["30301"]) === "unanswered",
);

/* ------------------------------------------------------------- housekeeping */

check(
  "NONE_VALUE is re-exported from the shared core, not re-declared",
  NONE_VALUE === CORE_NONE_VALUE && NONE_VALUE === "__none",
  `prescreener=${NONE_VALUE} core=${CORE_NONE_VALUE}`,
);

check(
  "validateQuestions still enforces the 2-4 count",
  validateQuestions([ALL_TYPES[0]]).some((p) => p.includes("2–4")) &&
    validateQuestions(ALL_TYPES).some((p) => p.includes("2–4")),
  "a 1-question and a 5-question set must both be reported",
);

check(
  "validateQuestions accepts a well-formed 3-question set",
  validateQuestions(ALL_TYPES.slice(0, 3)).length === 0,
  validateQuestions(ALL_TYPES.slice(0, 3)).join("; "),
);

/* ------------------------------------------------------------------- report */

if (failures.length > 0) {
  console.error(`\ncheck:screening-core FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  console.error("");
  process.exit(1);
}
console.log("check:screening-core OK — pre-screener verdicts unchanged by the core extraction");
