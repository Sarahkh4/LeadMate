/**
 * Values the screener computes instead of asking for — SOP-CLIN-004 §4.2/4.3.
 *
 * The SOP is explicit that patients are asked for the things they know and the
 * system does the arithmetic:
 *
 *   - "Date of Birth ... Logic: System calculates age. Default rule triggers
 *     DNQ if age < 18 or > 75 unless protocol dictates otherwise"
 *   - "Height & Weight: Separate fields (Logic: System calculates BMI
 *     dynamically)"
 *
 * and §4.3 gives the reason: asking "what is your body mass index?" gets a
 * wrong answer or none at all, while height and weight get an accurate one.
 *
 * ===========================================================================
 * WHY THE DATE MATHS LOOKS LABORIOUS
 * ===========================================================================
 * `computeAge` compares (year, month, day) integers parsed out of the string.
 * It never constructs a `Date`, and that is the whole point.
 *
 * `new Date("1951-03-01")` is parsed as UTC midnight. Rendered in
 * America/Los_Angeles that instant is 1951-02-28, so any age derived from it is
 * a year out for everyone born on the first of a month, in a way that depends
 * on where the server happens to be. An eligibility decision cannot wobble with
 * the deployment region.
 *
 * A leap-day birthday resolves on 1 March in a non-leap year: (2, 29) is not
 * yet reached on (2, 28), which is the same answer the calendar gives.
 *
 * ===========================================================================
 * THESE ARE SERVER TRUTH
 * ===========================================================================
 * The browser may call these for instant feedback, exactly as it may call the
 * evaluator. But the evaluator OVERWRITES `answers.age` and `answers.bmi` with
 * its own computation before judging anything, so a crafted POST carrying
 * `{"age": 40}` decides nothing. Pinned by `check:screener-derive`.
 *
 * The state works the same way. A ZIP names exactly one state, and the patient
 * gives us the ZIP anyway, so asking "Which state do you live in?" as well is
 * redundant, and the two answers could disagree. `applyDerived` writes the
 * state from the ZIP, and the page no longer asks for it.
 *
 * Pure and dependency-free so the authoring preview, the public page and the
 * server all run the identical code.
 */
import { zipToState } from "@/lib/geo/zip-state";
import type { ScreeningAnswers } from "@/lib/screening/core";
import { evalFormula } from "./formula";

/** The canonical answer ids these read. They are part of the demographic block. */
export const DOB_FIELD = "dob";
export const HEIGHT_FIELD = "height";
export const WEIGHT_FIELD = "weight";

/** The ids the evaluator writes back, and that a `derived` question targets. */
export const AGE_FIELD = "age";
export const BMI_FIELD = "bmi";

/** The ZIP the state is read from, and the state answer it fills. */
export const ZIP_FIELD = "zip";
export const STATE_FIELD = "state";

/**
 * Whether a question is the standard block's state question, which is filled
 * from the ZIP rather than asked. Keyed on the id, as the state dropdown was,
 * so already-published versions (where it is still a `text` question) stop
 * asking it too, with no republish.
 */
export function isStateFromZip(q: { id: string; type: string }): boolean {
  return q.id === STATE_FIELD && q.type === "text";
}

/**
 * The 2-letter state a ZIP belongs to, or null for a ZIP with no state (a
 * military APO/FPO ZIP, an unassigned prefix) or a ZIP that is not five digits.
 */
export function stateFromZip(zip: unknown): string | null {
  return typeof zip === "string" && /^\d{5}$/.test(zip.trim()) ? zipToState(zip.trim()) : null;
}

/**
 * SOP-CLIN-004's default age gate. Overridable per screener via
 * `scoring.ageOverride` for a paediatric or geriatric protocol — the SOP says
 * "unless protocol dictates otherwise", so this is a default and not a law.
 */
export const DEFAULT_AGE_MIN = 18;
export const DEFAULT_AGE_MAX = 75;

/** Bounds beyond which an input is a typo rather than a person. */
const MIN_PLAUSIBLE_AGE = 0;
const MAX_PLAUSIBLE_AGE = 120;

export type Derived = {
  /** Whole years as of `asOf`. Null when the DOB is absent or unparseable. */
  age: number | null;
  /** Rounded to one decimal. Null when either measurement is absent or absurd. */
  bmi: number | null;
};

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Whole years between a `YYYY-MM-DD` date of birth and `asOf`.
 *
 * Returns null rather than a guess for anything unparseable, out of calendar
 * range, in the future, or implying an implausible age — a null age fails a
 * `required` age gate as `unanswered`, which is the honest outcome. It must
 * never silently become 0, which would read as a qualifying paediatric patient
 * on a protocol with no lower bound.
 */
export function computeAge(dob: unknown, asOf: Date = new Date()): number | null {
  if (typeof dob !== "string") return null;
  const m = DATE_RE.exec(dob.trim());
  if (!m) return null;

  const by = Number(m[1]);
  const bm = Number(m[2]);
  const bd = Number(m[3]);
  if (bm < 1 || bm > 12 || bd < 1 || bd > 31) return null;
  // Reject 31 April and 30 February rather than letting them roll forward.
  if (bd > daysInMonth(by, bm)) return null;

  // Compare against the LOCAL calendar date of `asOf`. Using the UTC parts
  // would reintroduce the off-by-one-day problem this function exists to avoid.
  const ny = asOf.getFullYear();
  const nm = asOf.getMonth() + 1;
  const nd = asOf.getDate();

  let age = ny - by;
  // Birthday not yet reached this year.
  if (nm < bm || (nm === bm && nd < bd)) age -= 1;

  if (age < MIN_PLAUSIBLE_AGE || age > MAX_PLAUSIBLE_AGE) return null;
  return age;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * BMI from imperial height and weight: 703 × lb / in².
 *
 * Imperial because that is what the demographic block collects and what a US
 * patient knows. Rounded to one decimal, which is the precision a protocol
 * cutoff is written to ("BMI ≥ 30"); carrying more would make a borderline
 * band depend on floating-point noise.
 */
export function computeBmi(heightInches: unknown, weightPounds: unknown): number | null {
  const h = toNumber(heightInches);
  const w = toNumber(weightPounds);
  if (h === null || w === null) return null;
  // A zero or negative measurement is not a small person, it is a bad input,
  // and dividing by it yields Infinity, which would clear every upper bound.
  if (h <= 0 || w <= 0) return null;
  if (h < 20 || h > 100) return null; // inches: below 20" or above 8'4"
  if (w < 20 || w > 1400) return null; // pounds
  const bmi = (703 * w) / (h * h);
  if (!Number.isFinite(bmi)) return null;
  return Math.round(bmi * 10) / 10;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const n = Number.parseFloat(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Compute every derived value from a raw answer set.
 *
 * Reads only the canonical demographic ids. It deliberately does NOT read
 * `answers.age` or `answers.bmi` — whatever is already there came from the
 * browser and is about to be replaced.
 */
export function deriveFields(answers: ScreeningAnswers, asOf: Date = new Date()): Derived {
  return {
    age: computeAge(answers[DOB_FIELD], asOf),
    bmi: computeBmi(answers[HEIGHT_FIELD], answers[WEIGHT_FIELD]),
  };
}

/**
 * Return a copy of `answers` with the derived ids replaced by our computation.
 *
 * This is the function that makes the derived values server truth. A null
 * result writes `null`, not "leave whatever the client sent" — a browser that
 * omits its DOB but supplies an age must not keep the age.
 *
 * The state is the exception: when the ZIP names no state, whatever state was
 * already there stays. That is a submission from before the page stopped
 * asking, and the state that person chose is still the best we have.
 */
/**
 * A Computed (age or BMI) question under any id other than the standard `age` /
 * `bmi` takes the value it is computed from (CG-7457). Without this a medical
 * "q10, BMI, 18-40" read `answers.q10`, which nothing ever writes: it was always
 * unanswered, so it either blocked submission or judged nobody. Run on answers
 * that have been through `applyDerived`.
 */
export function fillDerivedQuestions(
  questions: readonly { id: string; type: string; source?: unknown; formula?: unknown }[],
  answers: ScreeningAnswers,
): ScreeningAnswers {
  let out = answers;
  for (const q of questions) {
    if (q.type !== "derived" || q.id === AGE_FIELD || q.id === BMI_FIELD) continue;
    // A calculated question (CG-7476): worked out from the answers so far,
    // in question order, so one calculation may read an earlier one. Server
    // truth like age and BMI: whatever the browser sent under this id is
    // replaced, by null when the formula cannot be worked out.
    if (q.source === "formula") {
      if (out === answers) out = { ...answers };
      out[q.id] = typeof q.formula === "string" ? evalFormula(q.formula, out) : null;
      continue;
    }
    const from = q.source === "age" ? AGE_FIELD : q.source === "bmi" ? BMI_FIELD : null;
    if (!from) continue;
    if (out === answers) out = { ...answers };
    out[q.id] = answers[from] ?? null;
  }
  return out;
}

export function applyDerived(answers: ScreeningAnswers, asOf: Date = new Date()): ScreeningAnswers {
  const derived = deriveFields(answers, asOf);
  const state = stateFromZip(answers[ZIP_FIELD]);
  return {
    ...answers,
    [AGE_FIELD]: derived.age,
    [BMI_FIELD]: derived.bmi,
    ...(state ? { [STATE_FIELD]: state } : {}),
  };
}
