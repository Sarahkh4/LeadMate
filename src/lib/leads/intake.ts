/**
 * Lead intake: the pure half (FRD 5.1, FR-L1, FR-L2, FR-L5, FR-C1).
 * No database, no env: pinned by scripts/check-intake-rules.ts.
 */
import { z } from "zod";
import { zipToState } from "@/lib/geo/zip-state";
import { stateForAreaCode } from "@/lib/sms/area-codes";
import { consentCoversSms, finalizeSmsBody, normalizeUsPhone, SMS_STATE_ZONES, SMS_WINDOW, type LocalWindow } from "@/lib/sms/rules";

// ── FR-L1: the webhook body ─────────────────────────────────────────────────

const trimmed = (max: number) => z.string().trim().min(1).max(max);
const optional = (max: number) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().max(max).optional());

export const leadInputSchema = z.object({
  campaign_key: trimmed(64),
  first_name: trimmed(80),
  phone: trimmed(40),
  consent_text: trimmed(4000),
  consent_at: z.string().trim().refine((v) => !Number.isNaN(Date.parse(v)), "consent_at must be a date and time (ISO 8601)"),
  consent_url: optional(2000),
  last_name: optional(80),
  email: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().email().max(254).optional()),
  zip: optional(10),
  state: optional(2),
  source: optional(200),
  custom: z.record(z.unknown()).optional(),
});
export type LeadInput = z.infer<typeof leadInputSchema>;

/** zod's issues as one plain sentence per field, for the API's 400 answer. */
export function describeIssues(err: z.ZodError): string[] {
  return err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
}

// ── FR-L5: the lead's time zone ─────────────────────────────────────────────

export type ZoneSource = "state" | "zip" | "area_code" | "campaign_default";

/**
 * The lead's IANA time zone, and where it came from: the given state, else the
 * ZIP's state, else the phone's area code, else the campaign's default (FR-L5;
 * the ZIP step uses the copied zip-state table, FRD 12.3).
 */
export function zoneForLead(args: {
  state?: string | null;
  zip?: string | null;
  phoneE164: string;
  campaignZone: string;
}): { zone: string; state: string | null; source: ZoneSource } {
  const given = args.state?.trim().toUpperCase();
  if (given && SMS_STATE_ZONES[given]) return { zone: SMS_STATE_ZONES[given], state: given, source: "state" };
  const fromZip = zipToState(args.zip ?? null);
  if (fromZip && SMS_STATE_ZONES[fromZip]) return { zone: SMS_STATE_ZONES[fromZip], state: fromZip, source: "zip" };
  const fromArea = stateForAreaCode(args.phoneE164);
  if (fromArea && SMS_STATE_ZONES[fromArea]) return { zone: SMS_STATE_ZONES[fromArea], state: fromArea, source: "area_code" };
  return { zone: args.campaignZone, state: null, source: "campaign_default" };
}

// ── Quiet hours by zone ─────────────────────────────────────────────────────
// The copied rules work per state; once a lead's zone is settled (above) the
// window is judged in that one zone. Same window, same forward walk (so DST
// comes out right) as Risen's inSmsWindow / nextSmsSendTime.

function localHour(at: Date, zone: string): number {
  const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(at));
  return h === 24 ? 0 : h;
}

export function inWindowForZone(at: Date, zone: string, window: LocalWindow = SMS_WINDOW): boolean {
  const h = localHour(at, zone);
  return h >= window.startHour && h < window.endHour;
}

export function nextSendTimeForZone(at: Date, zone: string, window: LocalWindow = SMS_WINDOW): Date {
  if (inWindowForZone(at, zone, window)) return at;
  const step = 15 * 60_000;
  let t = new Date(Math.ceil(at.getTime() / step) * step);
  for (let i = 0; i < 4 * 48; i++) {
    if (inWindowForZone(t, zone, window)) return t;
    t = new Date(t.getTime() + step);
  }
  return t;
}

/** Midnight at the start of `at`'s local day in `zone`, as an instant (for the daily cap). */
export function startOfLocalDay(at: Date, zone: string): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const sinceMidnight = ((get("hour") % 24) * 3600 + get("minute") * 60 + get("second")) * 1000;
  return new Date(Math.floor((at.getTime() - sinceMidnight) / 1000) * 1000);
}

/** The first window opening on the NEXT local day (a number at its daily cap waits for it). */
export function nextDayWindowOpen(at: Date, zone: string, window: LocalWindow = SMS_WINDOW): Date {
  const tomorrow = new Date(startOfLocalDay(at, zone).getTime() + 26 * 3600_000); // safely inside tomorrow, DST or not
  return nextSendTimeForZone(startOfLocalDay(tomorrow, zone), zone, window);
}

// ── FRD 5.1 step 5: the opening text ────────────────────────────────────────

export const DEFAULT_OPENING =
  "Hi {first_name}, thanks for your interest. We have a couple of quick questions to see if this is a fit. Is now a good time?";

/** Fill {first_name} / {brand} and finalize (brand prefix + STOP line, FR-M2). */
export function renderOpening(template: string | null | undefined, firstName: string, brandName: string): string {
  const text = (template?.trim() || DEFAULT_OPENING)
    .replace(/\{\s*first_name\s*\}/gi, firstName.trim())
    .replace(/\{\s*brand\s*\}/gi, brandName.trim());
  return finalizeSmsBody(text, brandName);
}

// ── The decision ────────────────────────────────────────────────────────────

export type IntakeDecision =
  | { ok: false; reason: "invalid_phone" | "no_sms_consent"; message: string }
  | { ok: true; phoneE164: string; zone: string; state: string | null; zoneSource: ZoneSource; dueAt: Date; opening: string };

/**
 * Everything about one lead that can be decided without the database:
 * phone, consent, zone, when the opening text may go, and its words.
 * Suppression and the duplicate rule need the database (intake_lead SQL).
 */
export function decideIntake(
  input: LeadInput,
  campaign: { brandName: string; openingText: string | null; zone: string },
  now: Date,
): IntakeDecision {
  const phone = normalizeUsPhone(input.phone);
  if (!phone) {
    return { ok: false, reason: "invalid_phone", message: "Phone must be a valid US number (phase 1 is US only)." };
  }
  if (!consentCoversSms(input.consent_text)) {
    return { ok: false, reason: "no_sms_consent", message: "no SMS consent" };
  }
  const z = zoneForLead({ state: input.state, zip: input.zip, phoneE164: phone, campaignZone: campaign.zone });
  return {
    ok: true,
    phoneE164: phone,
    zone: z.zone,
    state: z.state,
    zoneSource: z.source,
    dueAt: nextSendTimeForZone(now, z.zone),
    opening: renderOpening(campaign.openingText, input.first_name, campaign.brandName),
  };
}
