/**
 * The questions two screeners can agree are "the same question".
 *
 * Mike, 2026-09-23: "they only have to answer the last three questions to be
 * qualified." That needs an answer given on the gout screener to count on the
 * next gout screener, and question ids cannot do it: they are per screener, so
 * `q_gout_dx` on one and `diagnosed_gout` on another are strangers.
 *
 * A concept is the shared name. Staff tag a question with one explicitly in the
 * editor ("Same question as...") -- nothing is matched by wording or guessed by
 * AI, because reusing an answer to a question that only LOOKS the same would
 * screen a patient on something they never said.
 *
 * The list is curated on purpose. Adding a concept is a code change a person
 * reviews, which is the point: a key here is a promise that every question
 * tagged with it asks the same thing in the same shape.
 *
 * `freshForDays` is how long an answer stays true enough to reuse. A diagnosis
 * does not expire (null); a weight or a lab value does; "in the last 6 months"
 * is only true for so long after it was said.
 */

import type { ScreenerQuestion } from "./types";

export type ConceptShape = "boolean" | "number" | "date" | "single" | "multi" | "text";

export type Concept = {
  key: string;
  label: string;
  shape: ConceptShape;
  freshForDays: number | null;
};

/** Medical concepts staff can tag a question with. */
export const CONCEPTS: readonly Concept[] = Object.freeze([
  { key: "dx.gout", label: "Diagnosed with gout", shape: "boolean", freshForDays: null },
  { key: "dx.non24", label: "Diagnosed with Non-24-Hour Sleep-Wake Disorder", shape: "boolean", freshForDays: null },
  { key: "dx.type2_diabetes", label: "Diagnosed with type 2 diabetes", shape: "boolean", freshForDays: null },
  { key: "dx.type1_diabetes", label: "Diagnosed with type 1 diabetes", shape: "boolean", freshForDays: null },
  { key: "dx.ckd", label: "Diagnosed with chronic kidney disease", shape: "boolean", freshForDays: null },
  { key: "dx.hypertension", label: "Diagnosed with high blood pressure", shape: "boolean", freshForDays: null },
  { key: "dx.heart_failure", label: "Diagnosed with heart failure", shape: "boolean", freshForDays: null },
  { key: "dx.cancer_active", label: "Being treated for cancer now", shape: "boolean", freshForDays: 90 },
  { key: "dx.hiv", label: "Diagnosed with HIV", shape: "boolean", freshForDays: null },
  { key: "dx.hepatitis", label: "Diagnosed with hepatitis B or C", shape: "boolean", freshForDays: null },
  { key: "event.mi_6m", label: "Heart attack in the last 6 months", shape: "boolean", freshForDays: 30 },
  { key: "event.stroke_6m", label: "Stroke in the last 6 months", shape: "boolean", freshForDays: 30 },
  { key: "event.chf_6m", label: "Heart failure hospital stay in the last 6 months", shape: "boolean", freshForDays: 30 },
  { key: "rx.ult_current", label: "Taking a urate-lowering medicine now", shape: "boolean", freshForDays: 60 },
  { key: "rx.insulin_current", label: "Using insulin now", shape: "boolean", freshForDays: 60 },
  { key: "rx.glp1_current", label: "Taking a GLP-1 medicine now", shape: "boolean", freshForDays: 60 },
  { key: "rx.dialysis", label: "On dialysis", shape: "boolean", freshForDays: 60 },
  { key: "status.pregnant", label: "Pregnant or planning pregnancy", shape: "boolean", freshForDays: 30 },
  { key: "status.smoker", label: "Smokes now", shape: "boolean", freshForDays: 90 },
  { key: "status.trial_30d", label: "In another clinical study in the last 30 days", shape: "boolean", freshForDays: 14 },
  { key: "count.gout_flares_12m", label: "Gout flares in the last 12 months", shape: "number", freshForDays: 60 },
  { key: "lab.a1c", label: "Most recent A1C (%)", shape: "number", freshForDays: 90 },
  { key: "lab.egfr", label: "Most recent eGFR", shape: "number", freshForDays: 90 },
  { key: "lab.serum_urate", label: "Most recent uric acid level (mg/dL)", shape: "number", freshForDays: 90 },
]);

/**
 * The standard demographic block already has fixed ids, so those questions are
 * the same question everywhere without anybody tagging them. Contact fields are
 * absent on purpose: consent is given fresh for every study.
 */
export const DEMOGRAPHIC_CONCEPTS: Readonly<Record<string, Concept>> = Object.freeze({
  dob: { key: "demo.dob", label: "Date of birth", shape: "date", freshForDays: null },
  gender: { key: "demo.gender", label: "Gender", shape: "single", freshForDays: 365 },
  state: { key: "demo.state", label: "State", shape: "text", freshForDays: 180 },
  zip: { key: "demo.zip", label: "ZIP code", shape: "text", freshForDays: 180 },
  height: { key: "demo.height", label: "Height", shape: "number", freshForDays: 365 },
  weight: { key: "demo.weight", label: "Weight", shape: "number", freshForDays: 90 },
  language: { key: "demo.language", label: "Preferred language", shape: "single", freshForDays: 365 },
  ethnicity: { key: "demo.ethnicity", label: "Ethnicity", shape: "single", freshForDays: null },
  race: { key: "demo.race", label: "Race", shape: "multi", freshForDays: null },
});

const BY_KEY = new Map<string, Concept>(
  [...CONCEPTS, ...Object.values(DEMOGRAPHIC_CONCEPTS)].map((c) => [c.key, c]),
);

export function getConcept(key: string | null | undefined): Concept | null {
  return key ? (BY_KEY.get(key) ?? null) : null;
}

/** The shape a question's answer takes, in the terms a concept uses. */
export function questionShape(q: ScreenerQuestion): ConceptShape | null {
  switch (q.type) {
    case "boolean":
      return "boolean";
    case "number":
      return "number";
    case "date":
      return "date";
    case "single":
      return "single";
    case "multi":
      return "multi";
    case "text":
    case "zip":
      return "text";
    default:
      return null;
  }
}

/**
 * The concept a question answers, or null. Demographic ids map on their own;
 * everything else only when staff tagged it AND the tag still fits the type.
 */
export function conceptForQuestion(q: ScreenerQuestion): Concept | null {
  if (q.section === "contact") return null;
  const demo = DEMOGRAPHIC_CONCEPTS[q.id];
  const concept = demo ?? (q.section === "medical" ? getConcept(q.concept) : null);
  if (!concept) return null;
  return questionShape(q) === concept.shape ? concept : null;
}
