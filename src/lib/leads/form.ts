/**
 * The public lead form (/f/<campaign key>): the pure half. No database, no env:
 * pinned by scripts/check-form-rules.ts. Validation itself is NOT here: the
 * form's answers go through the same leadInputSchema + decideIntake as the
 * lead webhook; this file only words the consent and the answers' messages.
 */
import type { z } from "zod";

/** Submissions allowed from one visitor (IP address) per window. */
export const FORM_SUBMISSIONS_PER_IP = 5;
export const FORM_RATE_WINDOW_MS = 10 * 60_000;

/**
 * The exact consent words shown next to the checkbox AND stored with the lead.
 * Built on the server from the brand, so the browser can't change what is stored.
 * It must name text messages, or decideIntake refuses the lead (FR-C1).
 */
export function formConsentText(brandName: string): string {
  return (
    `By ticking this box, I agree that ${brandName.trim()} may send me text messages about my enquiry, ` +
    "including automated texts, at the mobile number above. Consent is not a condition of purchase. " +
    "Message frequency varies. Msg & data rates may apply. Reply STOP to opt out or HELP for help."
  );
}

/** The visitor's IP address: the host's own header first, as it can't be faked by the visitor. */
export function clientIp(headers: Headers): string {
  const first = (v: string | null) => v?.split(",")[0]?.trim() || null;
  return first(headers.get("x-vercel-forwarded-for")) ?? first(headers.get("x-real-ip")) ?? first(headers.get("x-forwarded-for")) ?? "unknown";
}

/** The start of the rate window `now` falls in. */
export function formRateWindow(now: Date): Date {
  return new Date(Math.floor(now.getTime() / FORM_RATE_WINDOW_MS) * FORM_RATE_WINDOW_MS);
}

export type FormFields = "firstName" | "lastName" | "phone" | "email" | "zip" | "service" | "consent";

/** leadInputSchema's field names → the form's, with words a visitor understands. */
const FIELD_FOR: Record<string, { field: FormFields; message: string }> = {
  first_name: { field: "firstName", message: "Please enter your first name." },
  last_name: { field: "lastName", message: "Your last name is too long." },
  phone: { field: "phone", message: "Please enter your mobile number." },
  email: { field: "email", message: "Please enter a valid email address, or leave it empty." },
  zip: { field: "zip", message: "Please enter a valid ZIP code." },
  custom: { field: "service", message: "Please choose a shorter answer." },
};

/** zod's issues from leadInputSchema, as one friendly message per form field. */
export function formFieldErrors(err: z.ZodError): Partial<Record<FormFields, string>> {
  const out: Partial<Record<FormFields, string>> = {};
  for (const issue of err.issues) {
    const f = FIELD_FOR[String(issue.path[0])];
    if (f && !out[f.field]) out[f.field] = f.message;
  }
  return out;
}

export const BAD_PHONE_MESSAGE = "Please enter a valid US mobile number, e.g. (214) 555-0123.";
export const NO_CONSENT_MESSAGE = "Please tick the box to agree to text messages, so we can reply to you.";

/** The ZIP box takes 5 digits (or ZIP+4); anything else is a typing mistake. */
export const ZIP_RE = /^\d{5}(-\d{4})?$/;

/** What the visitor is told, in every case the server can answer. */
export type FormResult =
  | { kind: "queued"; firstName: string; heldForQuietHours: boolean }
  | { kind: "duplicate" }
  | { kind: "invalid"; fields: Partial<Record<FormFields, string>> }
  | { kind: "error"; message: string };
