/**
 * The standard demographic block every screener collects — SOP-CLIN-004 §4.2.
 *
 * ===========================================================================
 * ONE DEFINITION IN CODE, SNAPSHOTTED AT PUBLISH
 * ===========================================================================
 * Neither obvious option works on its own.
 *
 * Copy the block into every screener and a typo in the ethnicity prompt has to
 * be fixed forty times, and forty screeners drift apart.
 *
 * Reference a single shared block at read time and editing it retroactively
 * rewrites what past patients were asked — which makes `screener_answers`
 * unauditable, and an audit trail that can be edited after the fact is the one
 * thing a clinical screener cannot have.
 *
 * So: one definition here, and `publishScreener` materialises it — plus the
 * screener's own patch — into the immutable `screener_versions.demographics`,
 * stamped with `DEMOGRAPHICS_VERSION`. Authors get a block they cannot typo;
 * past submissions keep the block they were actually shown. Same trick as
 * `appointments.display_label`: snapshot what was shown, never re-derive it.
 *
 * ===========================================================================
 * WHAT AN AUTHOR MAY AND MAY NOT CHANGE
 * ===========================================================================
 * MAY: hide a question (a screener with no language arm has no business asking
 * which language), tighten it (a state allow-list, a narrower age gate), mark
 * it required or not, and show a subset of a choice question's options or add
 * its own (`OPTION_EDITABLE_IDS`) -- gender, race, ethnicity, contact method and
 * language lists vary by advertiser and study.
 *
 * MAY NOT: rename an `id` or a block option's `value`, or rewrite a prompt. The ids
 * are the data contract keyed on by every outbound site field map and every
 * analytic, and the prompts are the wording legal and IRB signed off. Enforced
 * by `authoring.ts`, which recomputes the block from here and compares.
 *
 * ===========================================================================
 * CAPTURE-FIRST ORDERING IS BAKED IN
 * ===========================================================================
 * The `contact` questions come first and carry the consent. That is not a
 * layout preference — it is the fix for the thing Mike opened the 21 Sep
 * standup with: 14,420 real people produced 155 leads, partly because one
 * funnel did not ask for consent until step 26. Name, email, phone and consent
 * are taken before a single medical question, so a drop-off at question four
 * is still a person we may contact.
 *
 * `funnel-consent.ts` then finds the consent step by looking for the first
 * `tel` field, which is why `phone` sits in this first group.
 */
import type { ScreenerQuestion, Section } from "./types";

/**
 * Stamped onto every published version. Bump it when the block's SHAPE
 * changes — a new question, a removed one, a changed id — so a version can say
 * which block it was built from. Prompt typo fixes do not bump it; they are
 * why the block is versioned at all rather than frozen.
 */
export const DEMOGRAPHICS_VERSION = "2026-10-v3";

/** Ids the rest of the module addresses by name. */
export const FIRST_NAME_FIELD = "first_name";
export const LAST_NAME_FIELD = "last_name";
export const EMAIL_FIELD = "email";
export const PHONE_FIELD = "phone";
export const CONSENT_FIELD = "consent";
export const STATE_FIELD = "state";
export const ZIP_FIELD = "zip";
export const ADDRESS_FIELD = "address";

const LANGUAGES = [
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
];

const GENDERS = [
  { value: "female", label: "Female" },
  { value: "male", label: "Male" },
  { value: "other", label: "Another term" },
  { value: "undisclosed", label: "Prefer not to say" },
];

/**
 * OMB race and ethnicity categories, which is what a sponsor's enrolment
 * reporting expects. Collected, never screened on — every option here has
 * `disqualifies` absent, and `authoring.ts` refuses to let one be added.
 */
const ETHNICITIES = [
  { value: "hispanic", label: "Hispanic or Latino" },
  { value: "not_hispanic", label: "Not Hispanic or Latino" },
  { value: "undisclosed", label: "Prefer not to say" },
];

const RACES = [
  { value: "american_indian", label: "American Indian or Alaska Native" },
  { value: "asian", label: "Asian" },
  { value: "black", label: "Black or African American" },
  { value: "pacific_islander", label: "Native Hawaiian or Other Pacific Islander" },
  { value: "white", label: "White" },
  { value: "other", label: "Another race" },
  { value: "undisclosed", label: "Prefer not to say" },
];

const CONTACT_PREFERENCES = [
  { value: "phone", label: "Phone call" },
  { value: "text", label: "Text message" },
  { value: "email", label: "Email" },
];

function field(
  id: string,
  type: ScreenerQuestion["type"],
  prompt: string,
  section: Section,
  extra: Record<string, unknown> = {},
): ScreenerQuestion {
  return {
    id,
    type,
    prompt,
    section,
    required: true,
    // Demographic questions collect; they do not screen. Weight and severity
    // are inert here and exist only because the shape is shared.
    weight: 0,
    severity: "minor",
    ...extra,
  } as ScreenerQuestion;
}

/**
 * The block, in the order it is asked.
 *
 * The first five are the capture step. Everything after is the rest of the
 * SOP's standard set, which a patient answers once they have already committed.
 */
export const DEMOGRAPHIC_BLOCK: readonly ScreenerQuestion[] = Object.freeze([
  /* --- capture-first: name, contact, consent, before anything medical --- */
  field(FIRST_NAME_FIELD, "text", "What is your first name?", "contact", { maxLength: 80 }),
  field(LAST_NAME_FIELD, "text", "What is your last name?", "contact", { maxLength: 80 }),
  field(EMAIL_FIELD, "email", "What is your email address?", "contact"),
  field(PHONE_FIELD, "tel", "What is your phone number?", "contact"),
  field(CONSENT_FIELD, "consent", "Do we have your permission to contact you about this study?", "contact", {
    policyKey: "tcpa",
    // A refusal stops the screener. Not a medical exclusion, but there is
    // nothing we may lawfully do with the result, so it is authored fatal.
    severity: "fatal",
    weight: 100,
  }),

  /* --------------------------- the standard set --------------------------- */
  field("dob", "date", "What is your date of birth?", "demographics"),
  // Derived from the DOB above. The patient never sees an input for it; it is
  // here so the SOP's default 18-75 gate has somewhere to live and so a
  // protocol can override the bounds. See derive.ts.
  field("age", "derived", "Age", "demographics", { source: "age", severity: "fatal", weight: 100 }),
  field("gender", "single", "What is your gender?", "demographics", { options: GENDERS }),
  // Never asked: filled from the ZIP below (derive.ts `applyDerived`), because
  // a ZIP names one state and asking for both is redundant. Still `text` with
  // the 2-letter code as the answer, so every stored answer, reuse profile and
  // site filter keeps reading the same thing.
  field(STATE_FIELD, "text", "Which state do you live in?", "demographics", { maxLength: 2 }),
  field(ZIP_FIELD, "zip", "What is your ZIP code?", "demographics"),
  // SOP-CLIN-004 §5.2 lists the street address. It is a full identifier and
  // another field to fill, so it is OFF unless a screener turns it on
  // (OPT_IN_IDS). Masked like contact details (phi-mask.ts), and sent to the
  // site with the referral only when given.
  field(ADDRESS_FIELD, "text", "What is your street address?", "demographics", { maxLength: 200 }),
  // Asked as feet + inches (qualify.$slug.tsx FeetInchesInput), stored as total inches.
  field("height", "number", "How tall are you?", "demographics", { unit: "in", min: 20, max: 100 }),
  field("weight", "number", "How much do you weigh, in pounds?", "demographics", { unit: "lb", min: 20, max: 1400 }),
  // Derived from height and weight. Unbounded here: a protocol that screens on
  // BMI authors its own bounds, and one that does not should not inherit any.
  field("bmi", "derived", "BMI", "demographics", { source: "bmi", required: false }),
  field("preferred_contact", "single", "How would you prefer we reach you?", "demographics", {
    options: CONTACT_PREFERENCES,
  }),
  field("language", "single", "Which language would you prefer?", "demographics", { options: LANGUAGES }),
  field("ethnicity", "single", "Which best describes your ethnicity?", "demographics", {
    options: ETHNICITIES,
    required: false,
  }),
  field("race", "multi", "Which best describes your race?", "demographics", {
    options: RACES,
    required: false,
  }),
]);

/** Ids an author may never hide: without them there is no lead and no routing. */
export const UNHIDEABLE_IDS: readonly string[] = Object.freeze([
  FIRST_NAME_FIELD,
  LAST_NAME_FIELD,
  EMAIL_FIELD,
  PHONE_FIELD,
  CONSENT_FIELD,
  ZIP_FIELD,
  "dob",
  "age",
]);

/**
 * Questions that are hidden unless a screener turns them on (`shown` in its
 * patch), the reverse of every other question. Kept out of the block a
 * screener gets by default because most studies do not need them.
 */
export const OPT_IN_IDS: readonly string[] = Object.freeze([ADDRESS_FIELD]);

/** What a patch leaves out: what it hides, plus every opt-in question it has not turned on. */
export function hiddenIds(patch: DemographicPatch = {}): Set<string> {
  const shown = new Set(patch.shown ?? []);
  const out = new Set((patch.hidden ?? []).filter((id) => !UNHIDEABLE_IDS.includes(id)));
  for (const id of OPT_IN_IDS) if (!shown.has(id)) out.add(id);
  return out;
}

/**
 * Choice questions whose options vary by advertiser or study, so a screener may
 * show a subset of the block's and add its own. The block's values are never
 * renamed -- a subset only leaves some out -- so every analytic keyed on
 * "hispanic" or "female" still reads the same. An added option's value always
 * starts `x_`, so it can never collide with a block value, and a report can tell
 * a study's own option from a standard one.
 */
export const OPTION_EDITABLE_IDS: readonly string[] = Object.freeze([
  "gender",
  "race",
  "ethnicity",
  "preferred_contact",
  "language",
]);

/** A choice question needs two options to be a choice. */
export const MIN_OPTIONS = 2;

/** `x_` + a slug of the label: "Non-binary" -> "x_non_binary". */
export function customOptionValue(label: string): string {
  const slug = label
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return `x_${slug || "option"}`;
}

/**
 * The options a patched choice question shows, or null to leave the block's.
 * Null too when the patch would leave fewer than two, rather than publishing a
 * question with one answer -- the admin save refuses that, so reaching it here
 * means a hand-edited patch, and the block's own list is the safe reading.
 */
export function patchedOptions(
  q: ScreenerQuestion,
  o: NonNullable<DemographicPatch["overrides"]>[string]["options"],
): Array<{ value: string; label: string }> | null {
  if (!o || !OPTION_EDITABLE_IDS.includes(q.id)) return null;
  if (q.type !== "single" && q.type !== "multi") return null;
  const keep = o.keep ? new Set(o.keep) : null;
  const base = q.options.filter((opt) => !keep || keep.has(opt.value));
  const seen = new Set(base.map((opt) => opt.value));
  const added: Array<{ value: string; label: string }> = [];
  for (const a of o.add ?? []) {
    const label = String(a.label ?? "").trim().slice(0, 80);
    const value = String(a.value ?? "");
    if (!label || !/^x_[a-z0-9_]{1,40}$/.test(value) || seen.has(value)) continue;
    seen.add(value);
    added.push({ value, label });
  }
  const out = [...base, ...added];
  return out.length >= MIN_OPTIONS ? out : null;
}

/**
 * A screener's own adjustments to the block. Stored on the draft; materialised
 * at publish. Deliberately narrow — anything not expressible here is a change
 * an author is not allowed to make.
 */
export type DemographicPatch = {
  /** Questions to leave out entirely. Refused for `UNHIDEABLE_IDS`. */
  hidden?: string[];
  /** `OPT_IN_IDS` this screener asks; the rest of them stay out. */
  shown?: string[];
  /** Per-question overrides of the few properties an author may tighten. */
  overrides?: Record<
    string,
    {
      required?: boolean;
      /** Numeric questions only: a narrower range than the block's. */
      min?: number | null;
      max?: number | null;
      /** ZIP and state questions only: an allow-list. */
      allow?: string[];
      /**
       * Choice questions in `OPTION_EDITABLE_IDS` only. `keep` is the block's
       * option values to show, in block order; absent means all of them.
       * `add` is this screener's own extra options, asked after the block's.
       */
      options?: { keep?: string[]; add?: Array<{ value: string; label: string }> };
    }
  >;
  /** Ids in the order they should be asked. Unlisted ids keep block order, after. */
  order?: string[];
};

/** Which block options to show and which to add, per option-editable question. */
export type OptionLists = Record<string, { keep: string[]; add: Array<{ label: string }> }>;

/**
 * Fold option lists into a patch's overrides -- the one rule shared by the
 * Standard questions card and the workbook import.
 *
 * Refused, not trimmed, when a list would leave fewer than two answers:
 * silently restoring the block's list would publish options somebody just
 * removed. All of the block's options and nothing added is the block itself,
 * so nothing is stored and a later change to the block reaches this screener.
 */
export function applyOptionLists(
  overrides: NonNullable<DemographicPatch["overrides"]>,
  lists: OptionLists,
): NonNullable<DemographicPatch["overrides"]> {
  const out = { ...overrides };
  for (const [qid, o] of Object.entries(lists)) {
    const q = DEMOGRAPHIC_BLOCK.find((b) => b.id === qid);
    if (!q || !OPTION_EDITABLE_IDS.includes(qid) || (q.type !== "single" && q.type !== "multi")) {
      continue;
    }
    const blockValues = q.options.map((b) => b.value);
    const keep = blockValues.filter((v) => o.keep.includes(v));
    const add: Array<{ value: string; label: string }> = [];
    for (const a of o.add) {
      const value = customOptionValue(a.label);
      if (blockValues.includes(value) || add.some((x) => x.value === value)) continue;
      add.push({ value, label: a.label.trim() });
    }
    if (keep.length + add.length < MIN_OPTIONS) {
      throw new Error(`"${q.prompt}" needs at least ${MIN_OPTIONS} answers to choose from.`);
    }
    const { options: _drop, ...rest } = out[qid] ?? {};
    out[qid] =
      keep.length === blockValues.length && add.length === 0 ? rest : { ...rest, options: { keep, add } };
  }
  return out;
}

/**
 * Materialise the block for one screener.
 *
 * Called at publish time, and by the authoring preview so what an author sees
 * is what will be frozen. Pure: same patch in, same block out, forever.
 */
export function materialiseDemographics(patch: DemographicPatch = {}): ScreenerQuestion[] {
  const hidden = hiddenIds(patch);
  const overrides = patch.overrides ?? {};

  const kept = DEMOGRAPHIC_BLOCK.filter((q) => !hidden.has(q.id)).map((q) => {
    const o = overrides[q.id];
    if (!o) return { ...q };
    const next: Record<string, unknown> = { ...q };
    if (o.required != null) next.required = o.required;
    // Only tighten. A patch that widens the block's own bounds is ignored
    // rather than honoured -- the block's limits are plausibility limits, and
    // an author has no reason to accept a 200-inch patient.
    if (o.min != null && (q.type === "number" || q.type === "derived")) {
      next.min = q.min == null ? o.min : Math.max(q.min, o.min);
    }
    if (o.max != null && (q.type === "number" || q.type === "derived")) {
      next.max = q.max == null ? o.max : Math.min(q.max, o.max);
    }
    if (o.allow && (q.type === "zip" || q.type === "text")) {
      if (q.type === "zip") next.zips = [...o.allow];
    }
    const options = patchedOptions(q, o.options);
    if (options) next.options = options;
    return next as ScreenerQuestion;
  });

  if (!patch.order || patch.order.length === 0) return kept;

  // Reorder within the block, but never move a `contact` question after a
  // non-contact one: capture-first is the point, not a preference.
  const byId = new Map(kept.map((q) => [q.id, q]));
  const ordered: ScreenerQuestion[] = [];
  for (const id of patch.order) {
    const q = byId.get(id);
    if (q) {
      ordered.push(q);
      byId.delete(id);
    }
  }
  for (const q of kept) if (byId.has(q.id)) ordered.push(q);

  const contact = ordered.filter((q) => q.section === "contact");
  const rest = ordered.filter((q) => q.section !== "contact");
  return [...contact, ...rest];
}

/** The block's ids, for authoring validation and the admin read-only view. */
export function demographicIds(): string[] {
  return DEMOGRAPHIC_BLOCK.map((q) => q.id);
}
