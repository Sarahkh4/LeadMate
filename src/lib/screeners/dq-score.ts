/**
 * Turning a list of failed criteria into a disqualification verdict —
 * FRS-PROD-004 §4 Module 2, "Weighted Inclusion/Exclusion Criteria Failure
 * Scoring".
 *
 * ===========================================================================
 * PURE AND CLIENT-SAFE ON PURPOSE
 * ===========================================================================
 * No `.server` suffix and no imports that need a server: the authoring screen's
 * outcome simulator calls exactly this function, so what an author sees while
 * tuning `reviewAt` and `failAt` is what the engine will store. A preview that
 * can disagree with the stored verdict is worse than no preview, because it is
 * believed.
 *
 * ===========================================================================
 * SCORED AT WRITE TIME, AGGREGATED AT READ TIME
 * ===========================================================================
 * The severity of a criterion is a property of the authored version at the
 * moment the patient answered. The engine stamps the verdict onto the
 * submission; analytics only ever re-folds stamped rows.
 *
 * Re-deriving severity at read time would mean an author retuning a weight
 * silently rewrites history — and the borderline bucket is not a statistic,
 * it is an operational queue that clinic staff work through. A queue whose
 * membership changes because somebody edited a screener is not a queue.
 *
 * ===========================================================================
 * THREE RULES, EACH A TEST CASE
 * ===========================================================================
 * Each is a mistake that is easy to make and expensive to find:
 *
 *  1. **`band` is the highest severity present, not a threshold on the summed
 *     score.** Four minor exclusions total 20 points; that is not "major".
 *     Summing across severities and then banding is the tempting shortcut and
 *     it fills the chart-review queue with people nobody should review.
 *  2. **`borderline` requires that EVERY failed criterion be minor**, and at
 *     least one be within the margin. One fatal exclusion beside a near-miss
 *     is not borderline, it is excluded.
 *  3. **A disqualified patient with no recorded criteria is a data error**,
 *     surfaced as its own count and never folded into a bucket. The
 *     `FunnelEconomicsSummary.unclassified` precedent applies: the whole
 *     taxonomy is worthless the moment unknowns quietly become the cheapest
 *     rung.
 */
import type { Severity } from "./types";

/**
 * Points contributed by one failed criterion of each severity.
 *
 * The gap between them is deliberately wide. `fatal` alone exceeds any
 * plausible `failAt`, so a fatal exclusion disqualifies without the thresholds
 * needing to be tuned for it; `minor` is small enough that several near-misses
 * accumulate towards review rather than straight to rejection.
 */
export const DQ_WEIGHTS: Record<Severity, number> = {
  fatal: 100,
  major: 25,
  minor: 5,
  // A guidance question collects; it does not screen. Zero is not a tuning
  // choice here, it is the definition -- see `Severity` in types.ts.
  guidance: 0,
};

/**
 * Default borderline band: within 10% of the nearer bound.
 *
 * A protocol may override per question via `tolerance`. Ten percent is the
 * starting point, not a clinical claim -- it is wide enough to catch "BMI 29.2
 * against a 30 floor" and narrow enough not to sweep in people who plainly do
 * not qualify.
 */
export const BORDERLINE_MARGIN = 0.1;

export type FailedCriterion = {
  questionId: string;
  severity: Severity;
  /**
   * How far outside the bound, as a fraction of it. Null for a criterion with
   * no numeric bound -- a yes/no exclusion is not "nearly" anything.
   */
  marginRatio: number | null;
  /** The points this failure adds: the question's own weight. Absent falls back to DQ_WEIGHTS. */
  weight?: number;
};

export type DqVerdict = {
  /** Sum of each failed criterion's weight (DQ_WEIGHTS where none was given). */
  score: number;
  /** The worst severity present. Null when nothing failed. */
  band: Severity | null;
  /**
   * Every failure is minor AND at least one is within its margin. This is the
   * chart-review flag, and it is the only reason this module has weights.
   */
  borderline: boolean;
  /** Ordered as supplied, so the authored question order survives. */
  reasons: FailedCriterion[];
};

const SEVERITY_RANK: Record<Severity, number> = { guidance: 0, minor: 1, major: 2, fatal: 3 };

/**
 * Rank a set of failed criteria into a verdict.
 *
 * Deliberately knows nothing about thresholds: `reviewAt`/`failAt` belong to
 * the screener version and are applied by the evaluator. This function answers
 * only "how bad is this set of failures", which is the part an author needs to
 * see while tuning and the part that must be identical on both sides.
 */
export function scoreDisqualification(failed: readonly FailedCriterion[]): DqVerdict {
  if (failed.length === 0) {
    return { score: 0, band: null, borderline: false, reasons: [] };
  }

  let score = 0;
  let band: Severity = "minor";
  for (const f of failed) {
    // The weight typed on the question counts; the severity defaults are only
    // what a question starts with. Guidance never scores, whatever is typed.
    score +=
      f.severity === "guidance"
        ? 0
        : f.weight != null && Number.isFinite(f.weight) && f.weight >= 0
          ? f.weight
          : (DQ_WEIGHTS[f.severity] ?? 0);
    // RULE 1: the band is the MAXIMUM severity present, never a function of
    // the total. Four minors are four minors.
    if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[band]) band = f.severity;
  }

  // RULE 2: borderline is an all-or-nothing property of the whole set.
  const borderline =
    failed.every((f) => f.severity === "minor") &&
    failed.some((f) => f.marginRatio != null && f.marginRatio <= BORDERLINE_MARGIN);

  return { score, band, borderline, reasons: [...failed] };
}

/**
 * How far a value sits outside an inclusive range, as a fraction of the bound
 * it missed. Returns null when the value is inside the range, when there is no
 * bound on the side it missed, or when the bound is zero (nothing is a
 * meaningful percentage of zero).
 *
 * Used by the evaluator to decide whether a numeric miss is borderline, and
 * stored on the answer row so the chart-review queue survives PHI redaction --
 * "missed the BMI floor by 3%" needs no BMI.
 */
export function marginRatio(
  value: number,
  range: { min?: number | null; max?: number | null },
): number | null {
  if (range.min != null && value < range.min) {
    if (range.min === 0) return null;
    return Math.abs((range.min - value) / range.min);
  }
  if (range.max != null && value > range.max) {
    if (range.max === 0) return null;
    return Math.abs((value - range.max) / range.max);
  }
  return null;
}

/**
 * Whether a numeric miss is close enough to the bound to be demoted to a
 * borderline chart review.
 *
 * `tolerance` is per question; absent means the question has no borderline
 * band at all and a miss counts at its authored severity. That default is
 * deliberate: silently giving every numeric criterion a 10% grace band would
 * loosen protocols nobody agreed to loosen.
 */
export function isWithinTolerance(ratio: number | null, tolerance?: number | null): boolean {
  if (ratio == null) return false;
  if (tolerance == null || !Number.isFinite(tolerance) || tolerance <= 0) return false;
  return ratio <= tolerance;
}
