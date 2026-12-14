/**
 * check:screener-formula -- calculated screener questions (CG-7476).
 *
 * A calculated question is worked out from earlier answers by a formula the
 * admin writes ("bmi(height, max_weight)" for a lifetime BMI,
 * "cigs_per_day / 20 * years_smoked" for pack-years) and scored like a number.
 *
 * What must hold, because each failure is silent:
 *   - the arithmetic is right (precedence, BMI the standard way);
 *   - a missing or non-numeric answer, or a division by zero, is UNANSWERED
 *     (null), never 0 -- a 0 would quietly pass every "at most" rule;
 *   - the formula is parsed, never run as code: no eval, no property access;
 *   - the server works the value out itself and ignores what the browser sent;
 *   - publishing refuses a formula that does not parse or reads a later or
 *     non-numeric question, which would leave it unanswered for everyone.
 *
 * Pure: no DB, no network.
 */
import { evalFormula, formulaProblems, formulaRefs, parseFormula } from "../src/lib/screeners/formula";
import { fillDerivedQuestions } from "../src/lib/screeners/derive";
import { evaluateScreener } from "../src/lib/screeners/evaluator";
import { validateScreenerQuestions } from "../src/lib/screeners/authoring";
import type { PublishedVersion, ScreenerQuestion } from "../src/lib/screeners/types";

const failures: string[] = [];
function check(name: string, condition: boolean, detail?: string) {
  if (!condition) failures.push(detail ? `${name}\n    ${detail}` : name);
}
const eq = (name: string, actual: unknown, expected: unknown) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

/* ----------------------------------------------------------- arithmetic */

eq("pack-years: 20 a day for 10 years is 10", evalFormula("cigs_per_day / 20 * years_smoked", { cigs_per_day: 20, years_smoked: 10 }), 10);
eq("pack-years: 30 a day for 15 years is 22.5", evalFormula("(cigs_per_day / 20) * years_smoked", { cigs_per_day: "30", years_smoked: "15" }), 22.5);
eq("lifetime BMI: 70 in and 250 lb is 35.9", evalFormula("bmi(height, max_weight)", { height: 70, max_weight: 250 }), 35.9);
eq("precedence: 2 + 3 * 4", evalFormula("2 + 3 * 4", { x: 1 }), 14);
eq("brackets: (2 + 3) * 4", evalFormula("(2 + 3) * 4", {}), 20);
eq("power is right-associative: 2 ^ 3 ^ 2", evalFormula("2 ^ 3 ^ 2", {}), 512);
eq("unary minus", evalFormula("-a + 5", { a: 2 }), 3);
eq("× works as times", evalFormula("a × 2", { a: 4 }), 8);
eq("min / max / round / abs", evalFormula("round(max(a, b) / 3, 1) + abs(min(-1, 0))", { a: 10, b: 4 }), 4.3);
eq("floating noise is rounded away: 0.1 + 0.2", evalFormula("a + b", { a: 0.1, b: 0.2 }), 0.3);
eq("a function name is not case sensitive", evalFormula("BMI(h, w)", { h: 70, w: 150 }), 21.5);

/* ----------------------------------------------- unanswered, never zero */

eq("a missing answer leaves it unanswered", evalFormula("a / 20 * b", { a: 20 }), null);
eq("a blank answer leaves it unanswered", evalFormula("a * 2", { a: "  " }), null);
eq("a non-numeric answer leaves it unanswered", evalFormula("a * 2", { a: "daily" }), null);
eq("division by zero leaves it unanswered", evalFormula("a / b", { a: 1, b: 0 }), null);
eq("an absurd height for bmi() leaves it unanswered", evalFormula("bmi(h, w)", { h: 5, w: 150 }), null);
eq("an overflow leaves it unanswered", evalFormula("a ^ 1000", { a: 10 }), null);

/* ------------------------------------------- parsed, never run as code */

for (const bad of ["alert(1)", "a; b", "a.b", "a[0]", "`x`", "'1'", "a = 1", "eval(1)", "constructor(1)", "a b", "(a + 1", "a +", ""]) {
  let threw = false;
  try {
    parseFormula(bad);
  } catch {
    threw = true;
  }
  check(`refused: ${JSON.stringify(bad)}`, threw);
}
eq("an object key is not a number", evalFormula("constructor * 1", {}), null);
eq("__proto__ is not a number", evalFormula("__proto__ + 1", {}), null);
eq("refs are listed in order, once", formulaRefs(parseFormula("bmi(height, w) + w * x")), ["height", "w", "x"]);

/* ----------------------------------------------------- authoring rules */

const num = (id: string): ScreenerQuestion =>
  ({ id, type: "number", prompt: `${id}?`, section: "medical", required: true, weight: 100, severity: "fatal", min: 0, max: 2000 }) as ScreenerQuestion;
const calc = (id: string, formula: string, extra: Partial<ScreenerQuestion> = {}): ScreenerQuestion =>
  ({
    id,
    type: "derived",
    source: "formula",
    formula,
    prompt: "Lifetime BMI",
    section: "medical",
    required: true,
    weight: 100,
    severity: "fatal",
    min: 25,
    max: 40,
    ...extra,
  }) as ScreenerQuestion;

eq("an earlier number and the standard height are fine", formulaProblems("bmi(height, q6)", "q7", [num("q6")]), []);
check("a later (or unknown) question is refused", formulaProblems("q9 * 2", "q7", [num("q6")]).length === 1);
check("its own answer is refused", formulaProblems("q7 * 2", "q7", [num("q6")]).length === 1);
check(
  "a yes/no question is refused",
  formulaProblems("q1 * 2", "q7", [{ id: "q1", type: "boolean" }]).some((p) => p.includes("not a number")),
);
eq(
  "a choice whose options are numbers is allowed",
  formulaProblems("q1 * 2", "q7", [{ id: "q1", type: "single", options: [{ value: "5" }, { value: "10" }] }]),
  [],
);
check(
  "a choice with word options is refused",
  formulaProblems("q1 * 2", "q7", [{ id: "q1", type: "single", options: [{ value: "daily" }] }]).length === 1,
);
check("a formula with no answers in it is refused", formulaProblems("2 * 3", "q7", []).length === 1);

const pub = (questions: ScreenerQuestion[]) =>
  validateScreenerQuestions({ questions, scoring: { reviewAt: 10, failAt: 50 } } as Parameters<typeof validateScreenerQuestions>[0]);
check(
  "publishing refuses a formula reading a later question",
  pub([calc("q7", "bmi(height, q8)"), num("q8")]).errors.some((e) => e.includes("q7") && e.includes("q8")),
  JSON.stringify(pub([calc("q7", "bmi(height, q8)"), num("q8")]).errors),
);
check(
  "publishing refuses an empty formula",
  pub([num("q6"), calc("q7", "")]).errors.some((e) => e.includes("needs a formula")),
);
check(
  "publishing accepts a good formula",
  !pub([num("q6"), calc("q7", "bmi(height, q6)")]).errors.some((e) => e.includes("q7")),
  JSON.stringify(pub([num("q6"), calc("q7", "bmi(height, q6)")]).errors),
);

/* ---------------------------------------- server truth and the scoring */

const filled = fillDerivedQuestions([num("q6"), calc("q7", "bmi(height, q6)")], { height: 70, q6: 250, q7: 22 });
eq("the server works it out and replaces what the browser sent", filled.q7, 35.9);
const chained = fillDerivedQuestions([calc("a2", "q * 2"), calc("a3", "a2 + 1")], { q: 5 });
eq("one calculation may read an earlier one", chained.a3, 11);

const version = (questions: ScreenerQuestion[]): PublishedVersion => ({ questions, demographics: [], scoring: { reviewAt: 10, failAt: 50 } });
const asOf = new Date("2026-11-10T12:00:00");
const lifetime = version([num("q6"), calc("q7", "bmi(height, q6)", { min: 25, max: 40 })]);
// Ticket's case: today's weight is low, the most they ever weighed is not.
const pass = evaluateScreener(lifetime, { height: 70, weight: 150, q6: 220 }, { asOf });
eq("lifetime BMI 31.6 (25-40) passes, whatever today's weight", pass.perQuestion.q7?.judged, "pass");
const fail = evaluateScreener(lifetime, { height: 70, weight: 150, q6: 160 }, { asOf });
eq("lifetime BMI 23 (under 25) fails", fail.perQuestion.q7?.judged, "fail");
const missing = evaluateScreener(lifetime, { height: 70, weight: 150 }, { asOf });
check("with the weight question blank it is unanswered, not passed", missing.perQuestion.q7?.judged !== "pass", JSON.stringify(missing.perQuestion.q7));

const packs = version([num("cigs"), num("years"), calc("pack_years", "cigs / 20 * years", { min: 20, max: null })]);
eq("pack-years 30 (at least 20) passes", evaluateScreener(packs, { cigs: 40, years: 15 }, { asOf }).perQuestion.pack_years?.judged, "pass");
eq("pack-years 5 (under 20) fails", evaluateScreener(packs, { cigs: 10, years: 10 }, { asOf }).perQuestion.pack_years?.judged, "fail");

// 788 (2026-11-13): SurveySparrow's weight_loss = ROUND((before - current) /
// before * 100, 2) and weight_loss_eval fails unless it is ABOVE 10. Values
// round to 2 decimals, so "above 10" is min 10.01: exactly 10% must fail.
const loss = version([num("q2"), calc("weight_loss_pct", "(q2 - weight) / q2 * 100", { min: 10.01, max: null } as Partial<ScreenerQuestion>)]);
const lossJudged = (before: number, now: number) =>
  evaluateScreener(loss, { height: 67, weight: now, q2: before }, { asOf }).perQuestion.weight_loss_pct?.judged;
eq("788: lost 16.67% passes", lossJudged(240, 200), "pass");
eq("788: lost exactly 10% fails, as SurveySparrow's > 10", lossJudged(250, 225), "fail");
eq("788: lost 10.04% passes", lossJudged(250, 224.9), "pass");
eq("788: lost 9.09% fails", lossJudged(220, 200), "fail");
eq("788: gained weight fails", lossJudged(200, 210), "fail");

if (failures.length) {
  console.error(`\ncheck:screener-formula FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("check:screener-formula OK — calculated questions add up, a missing answer is unanswered (never 0), and a bad formula cannot publish");
