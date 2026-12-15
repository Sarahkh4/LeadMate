/**
 * The campaign editor's question model (FR-S2) and its translation to and
 * from Risen's screener question model (screeners/types.ts), so the copied
 * evaluator works unchanged. Pure: pinned by scripts/check-campaign-editor.ts.
 *
 * FR-S2 types: yes_no, choice (single or multi), number (min/max), text, zip.
 * Any question can disqualify on certain answers.
 */
import { z } from "zod";
import { RESERVED_QUESTION_IDS } from "@/lib/convo/script";
import type { ScreenerQuestion } from "@/lib/screeners/types";

export const EDITOR_TYPES = ["yes_no", "choice", "multi_choice", "number", "text", "zip"] as const;
export type EditorType = (typeof EDITOR_TYPES)[number];

export const TYPE_LABEL: Record<EditorType, string> = {
  yes_no: "Yes / No",
  choice: "Choice (pick one)",
  multi_choice: "Choice (pick any)",
  number: "Number",
  text: "Text",
  zip: "ZIP code",
};

export const editorQuestionSchema = z.object({
  id: z.string().trim(),
  type: z.enum(EDITOR_TYPES),
  prompt: z.string().trim(),
  /** yes_no: which answer disqualifies (or none). */
  disqualifyOn: z.enum(["yes", "no"]).nullable().default(null),
  /** choice / multi_choice. */
  options: z.array(z.object({ value: z.string().trim(), label: z.string().trim(), disqualifies: z.boolean().default(false) })).default([]),
  /** number: outside this range disqualifies. */
  min: z.number().nullable().default(null),
  max: z.number().nullable().default(null),
  unit: z.string().trim().max(20).nullable().default(null),
});
export type EditorQuestion = z.infer<typeof editorQuestionSchema>;

export const ID_RE = /^[a-z][a-z0-9_]{1,40}$/;

/** "Do you have knee pain?" → "do_you_have_knee_pain" (an id the editor suggests). */
export function suggestId(prompt: string, taken: readonly string[]): string {
  let base = prompt.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 30) || "question";
  if (!/^[a-z]/.test(base)) base = `q_${base}`;
  if ((RESERVED_QUESTION_IDS as readonly string[]).includes(base)) base = `${base}_answer`;
  let id = base;
  for (let i = 2; taken.includes(id); i++) id = `${base}_${i}`;
  return id;
}

/** Plain-English problems that stop a save. Empty = fine. */
export function editorProblems(questions: readonly EditorQuestion[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  questions.forEach((q, i) => {
    const n = `Question ${i + 1}`;
    if (!q.prompt) problems.push(`${n} has no wording.`);
    if (q.prompt.length > 200) problems.push(`${n} is too long (200 characters at most).`);
    if (!ID_RE.test(q.id)) problems.push(`${n}: its id "${q.id}" must start with a letter and use only lower-case letters, numbers and _ (2-41 characters).`);
    if ((RESERVED_QUESTION_IDS as readonly string[]).includes(q.id)) problems.push(`${n}: the id "${q.id}" is reserved (it is calculated automatically). Use e.g. "${q.id}_answer".`);
    if (seen.has(q.id)) problems.push(`${n}: the id "${q.id}" is used twice.`);
    seen.add(q.id);
    if (q.type === "choice" || q.type === "multi_choice") {
      if (q.options.length < 2) problems.push(`${n} needs at least 2 choices.`);
      const values = q.options.map((o) => o.value);
      if (new Set(values).size !== values.length) problems.push(`${n} has two choices with the same value.`);
      q.options.forEach((o, j) => {
        if (!o.label) problems.push(`${n}, choice ${j + 1} has no wording.`);
        if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(o.value)) problems.push(`${n}, choice ${j + 1}: its value "${o.value}" must use lower-case letters, numbers, _ or -.`);
      });
      if (q.options.length && q.options.every((o) => o.disqualifies)) problems.push(`${n}: every choice disqualifies, so nobody could pass.`);
    }
    if (q.type === "number" && q.min != null && q.max != null && q.min > q.max) problems.push(`${n}: the lowest allowed number is above the highest.`);
  });
  return problems;
}

/** Disqualifying questions are fatal (one wrong answer fails); others only collect information. */
function base(q: EditorQuestion, disqualifying: boolean) {
  return {
    id: q.id,
    prompt: q.prompt,
    section: "medical" as const,
    required: true,
    weight: disqualifying ? 100 : 0,
    severity: disqualifying ? ("fatal" as const) : ("guidance" as const),
  };
}

export function toScreenerQuestion(q: EditorQuestion): ScreenerQuestion {
  switch (q.type) {
    case "yes_no":
      return { ...base(q, q.disqualifyOn !== null), type: "boolean", disqualifyOn: q.disqualifyOn };
    case "choice":
    case "multi_choice":
      return {
        ...base(q, q.options.some((o) => o.disqualifies)),
        type: q.type === "choice" ? "single" : "multi",
        options: q.options.map((o) => ({ value: o.value, label: o.label, ...(o.disqualifies ? { disqualifies: true } : {}) })),
      };
    case "number":
      return { ...base(q, q.min != null || q.max != null), type: "number", min: q.min, max: q.max, unit: q.unit };
    case "zip":
      return { ...base(q, false), type: "zip" };
    default:
      return { ...base(q, false), type: "text", maxLength: 200 };
  }
}

/** Back to the editor's shape. Types the editor doesn't offer come back as text. */
export function fromScreenerQuestion(q: ScreenerQuestion): EditorQuestion {
  const common = { id: q.id, prompt: q.prompt, disqualifyOn: null, options: [], min: null, max: null, unit: null };
  switch (q.type) {
    case "boolean":
      return { ...common, type: "yes_no", disqualifyOn: q.disqualifyOn };
    case "single":
    case "multi":
      return { ...common, type: q.type === "single" ? "choice" : "multi_choice", options: q.options.map((o) => ({ value: o.value, label: o.label, disqualifies: !!o.disqualifies })) };
    case "number":
      return { ...common, type: "number", min: q.min ?? null, max: q.max ?? null, unit: q.unit ?? null };
    case "zip":
      return { ...common, type: "zip" };
    default:
      return { ...common, type: "text" };
  }
}

export function blankQuestion(type: EditorType, taken: readonly string[]): EditorQuestion {
  const id = suggestId(`question_${taken.length + 1}`, taken);
  return {
    id,
    type,
    prompt: "",
    disqualifyOn: null,
    options: type === "choice" || type === "multi_choice" ? [{ value: "yes", label: "Yes", disqualifies: false }, { value: "no", label: "No", disqualifies: false }] : [],
    min: null,
    max: null,
    unit: null,
  };
}

/** FR-S4: did the script (questions, FAQ, rules) change? Then a live campaign gets a new version. */
export function scriptChanged(
  a: { questions: unknown; faq: unknown; rules: unknown },
  b: { questions: unknown; faq: unknown; rules: unknown },
): boolean {
  const canon = (v: unknown): string =>
    JSON.stringify(v, (_k, val) => (val && typeof val === "object" && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).sort(([x], [y]) => x.localeCompare(y))) : val));
  return canon(a.questions) !== canon(b.questions) || canon(a.faq) !== canon(b.faq) || canon(a.rules ?? {}) !== canon(b.rules ?? {});
}

/** A valid IANA time zone (Intl knows it). */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
