/**
 * check:screener-derive — age and BMI are computed, not trusted.
 *
 * Both values gate eligibility (SOP-CLIN-004 §4.2: "DNQ if age < 18 or > 75"),
 * so a wrong one is a wrongly screened patient. The cases below are the ones
 * that actually go wrong:
 *
 *   - the timezone trap, which is why computeAge never builds a Date;
 *   - leap-day birthdays;
 *   - the exact 18 and 75 boundaries, where an off-by-one flips a verdict;
 *   - garbage inputs returning null rather than 0, because a 0 would read as a
 *     qualifying paediatric patient on a protocol with no lower bound;
 *   - applyDerived discarding a client-supplied age, which is the whole
 *     defence against a crafted POST.
 */
import {
  AGE_FIELD,
  BMI_FIELD,
  DEFAULT_AGE_MAX,
  DEFAULT_AGE_MIN,
  STATE_FIELD,
  applyDerived,
  computeAge,
  computeBmi,
  deriveFields,
  isStateFromZip,
  stateFromZip,
} from "../src/lib/screeners/derive";
import { evaluateScreener, isSubmittable } from "../src/lib/screeners/evaluator";
import { DEMOGRAPHIC_BLOCK } from "../src/lib/screeners/demographics";

const failures: string[] = [];
function check(name: string, condition: boolean, detail?: string) {
  if (!condition) failures.push(detail ? `${name}\n    ${detail}` : name);
}
function eq(name: string, actual: unknown, expected: unknown) {
  check(name, Object.is(actual, expected), `expected ${String(expected)}, got ${String(actual)}`);
}

const on = (iso: string) => new Date(`${iso}T12:00:00`);

/* ------------------------------------------------------------------ age */

eq("a birthday already passed this year", computeAge("1990-03-01", on("2026-09-22")), 36);
eq("a birthday not yet reached this year", computeAge("1990-12-01", on("2026-09-22")), 35);
eq("the birthday itself counts as reached", computeAge("1990-09-22", on("2026-09-22")), 36);
eq("the day before the birthday does not", computeAge("1990-09-23", on("2026-09-22")), 35);

// The reason this function does not construct a Date. `new Date("1951-03-01")`
// is UTC midnight, which is 1951-02-28 in America/Los_Angeles -- an age that
// changes with the deployment region is not an eligibility criterion.
eq(
  "a first-of-month DOB is not shifted by a timezone",
  computeAge("1951-03-01", on("2026-03-01")),
  75,
);
eq(
  "and the day before it is still 74",
  computeAge("1951-03-01", on("2026-02-28")),
  74,
);

eq("leap-day DOB resolves on 1 March in a non-leap year", computeAge("2000-02-29", on("2027-03-01")), 27);
eq("leap-day DOB has not resolved on 28 February", computeAge("2000-02-29", on("2027-02-28")), 26);
eq("leap-day DOB resolves on 29 February in a leap year", computeAge("2000-02-29", on("2028-02-29")), 28);

// The SOP's default gate. An off-by-one at either end screens the wrong person.
eq("exactly 18 on the boundary", computeAge("2008-09-22", on("2026-09-22")), DEFAULT_AGE_MIN);
eq("one day short of 18", computeAge("2008-09-23", on("2026-09-22")), 17);
eq("exactly 75 on the boundary", computeAge("1951-09-22", on("2026-09-22")), DEFAULT_AGE_MAX);
eq("one day past 75", computeAge("1951-09-21", on("2026-09-22")), 75);
eq("the day someone turns 76", computeAge("1950-09-22", on("2026-09-22")), 76);

eq("an unparseable DOB is null, never 0", computeAge("not-a-date", on("2026-09-22")), null);
eq("an empty DOB is null", computeAge("", on("2026-09-22")), null);
eq("a missing DOB is null", computeAge(undefined, on("2026-09-22")), null);
eq("a non-string DOB is null", computeAge(19900301, on("2026-09-22")), null);
eq("a US-format date is refused rather than guessed", computeAge("03/01/1990", on("2026-09-22")), null);
eq("30 February is refused", computeAge("1990-02-30", on("2026-09-22")), null);
eq("31 April is refused", computeAge("1990-04-31", on("2026-09-22")), null);
eq("month 13 is refused", computeAge("1990-13-01", on("2026-09-22")), null);
eq("a future DOB is null, not a negative age", computeAge("2030-01-01", on("2026-09-22")), null);
eq("an implausible age is null", computeAge("1800-01-01", on("2026-09-22")), null);

/* ------------------------------------------------------------------ bmi */

// 703 * 180 / 70^2 = 25.8
eq("a worked BMI, rounded to one decimal", computeBmi(70, 180), 25.8);
eq("string inputs parse", computeBmi("70", "180"), 25.8);
eq("a decimal height parses", computeBmi(65.5, 150), 24.6);

eq("zero height is null, not Infinity", computeBmi(0, 180), null);
eq("negative height is null", computeBmi(-70, 180), null);
eq("zero weight is null", computeBmi(70, 0), null);
eq("a missing measurement is null", computeBmi(70, undefined), null);
eq("an empty string is null", computeBmi("", "180"), null);
eq("non-numeric input is null", computeBmi("tall", "heavy"), null);
eq("an implausible height is null", computeBmi(4, 180), null);
eq("an implausible weight is null", computeBmi(70, 5), null);

check(
  "a zero height can never clear an upper BMI bound",
  computeBmi(0, 180) === null,
  "Infinity would satisfy every `max` and qualify the patient",
);

/* --------------------------------------------------- derived are server truth */

{
  const raw = { dob: "1990-03-01", height: 70, weight: 180 };
  const d = deriveFields(raw, on("2026-09-22"));
  eq("deriveFields reads dob", d.age, 36);
  eq("deriveFields reads height and weight", d.bmi, 25.8);
}

{
  // The crafted-POST case: the browser claims to be 40 with a BMI of 22, and
  // supplies a DOB and measurements that say otherwise.
  const hostile = { dob: "2010-01-01", height: 70, weight: 400, age: 40, bmi: 22 };
  const applied = applyDerived(hostile, on("2026-09-22"));
  eq("a client-supplied age is discarded", applied[AGE_FIELD], 16);
  eq("a client-supplied bmi is discarded", applied[BMI_FIELD], 57.4);
}

{
  // A browser that omits its DOB but supplies an age must not keep the age.
  const partial = { age: 40, bmi: 22 };
  const applied = applyDerived(partial, on("2026-09-22"));
  eq("an underivable age becomes null, not the client's value", applied[AGE_FIELD], null);
  eq("an underivable bmi becomes null", applied[BMI_FIELD], null);
}

{
  const raw = { dob: "1990-03-01", height: 70, weight: 180, other: "kept" };
  const applied = applyDerived(raw, on("2026-09-22"));
  eq("applyDerived leaves other answers alone", applied.other, "kept");
  eq("applyDerived does not mutate its input", (raw as Record<string, unknown>).age, undefined);
}

/* ---------------------------------------------------------- state from ZIP */

// The page no longer asks for the state: a ZIP names exactly one.
eq("a Pennsylvania ZIP gives PA", stateFromZip("19103"), "PA");
eq("a New Jersey ZIP keeps its leading zero", stateFromZip("08540"), "NJ");
eq("a ZIP that is not five digits gives nothing", stateFromZip("1910"), null);
eq("a military APO ZIP names no state", stateFromZip("09001"), null);
eq("no ZIP gives nothing", stateFromZip(undefined), null);

eq(
  "the ZIP overwrites a state the browser sent",
  applyDerived({ zip: "19103", state: "CA" })[STATE_FIELD],
  "PA",
);
eq(
  "a ZIP with no state keeps the state already given",
  applyDerived({ zip: "09001", state: "NY" })[STATE_FIELD],
  "NY",
);
eq("no ZIP and no state adds no state", STATE_FIELD in applyDerived({ dob: "1990-03-01" }), false);

{
  const stateQ = DEMOGRAPHIC_BLOCK.find((q) => q.id === STATE_FIELD);
  check(
    "the standard block's state question is the one filled from the ZIP",
    !!stateQ && isStateFromZip(stateQ),
  );
  // A published version still carries the state question as required. An APO
  // ZIP gives no state, and the patient has no box to fill, so a blank state
  // must never hold the submission.
  const version = {
    demographics: DEMOGRAPHIC_BLOCK.filter((q) => q.id === "zip" || q.id === STATE_FIELD).map(
      (q) => ({
        ...q,
        required: true,
      }),
    ),
    questions: [],
    scoring: {},
  } as unknown as Parameters<typeof evaluateScreener>[0];
  const verdict = evaluateScreener(version, { zip: "09001" });
  check(
    "a blank state never blocks submission",
    isSubmittable(verdict),
    `unanswered: ${verdict.unansweredQuestionIds.join(", ")}`,
  );
  const blankZip = evaluateScreener(version, {});
  check("a blank ZIP still does", !isSubmittable(blankZip));
}

/* ------------------------------------------------------------------- report */

if (failures.length > 0) {
  console.error(`\ncheck:screener-derive FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  console.error("");
  process.exit(1);
}
console.log("check:screener-derive OK — age, BMI and state are computed, and client values are discarded");
