/**
 * SMS rules: the pure, compliance-bearing half (FRD 12.1).
 *
 * EXTRACTED unchanged from Risen's src/lib/sms/campaign-sms.ts (lines 33-213:
 * phone numbers, sender identity + opt-out, quiet hours, consent, inbound
 * keywords). Risen-only parts (email system, brand readiness, legal pages)
 * are deliberately left behind. Two imports are replaced, as the FRD says:
 *   - CAMPAIGN_KEYWORDS is pasted here instead of importing telnyx-10dlc.config.ts;
 *   - smsSegments is copied here from Risen's src/lib/workflow-tokens.ts.
 *
 * The rules (from Risen's header):
 *  1. IDENTIFY THE SENDER. Every text starts with the brand's name.
 *  2. OFFER THE WAY OUT. "Reply STOP to opt out." unless it already names STOP.
 *  3. QUIET HOURS. Only 9am-8pm at the recipient (inside TCPA's 8am-9pm).
 *     A text outside the window is HELD to the next allowed minute, never dropped.
 *  4. STOP / START / HELP are the carriers' standard keyword set.
 *
 * No Supabase, no process.env, no DOM: pinned by scripts/check-sms-rules.ts.
 */

export const CAMPAIGN_KEYWORDS = {
  optinKeywords: "START,SUBSCRIBE,UNSTOP",
  optoutKeywords: "STOP,STOPALL,UNSUBSCRIBE,CANCEL,END,QUIT",
  helpKeywords: "HELP,INFO",
} as const;

// ── Phone numbers ───────────────────────────────────────────────────────────

/** A US number as E.164 (+1XXXXXXXXXX), or null when it isn't one. */
export function normalizeUsPhone(raw: string | null | undefined): string | null {
  const digits = (raw ?? "").replace(/\D/g, "");
  const ten = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (ten.length !== 10) return null;
  // NANP: area code and exchange can't start with 0 or 1.
  if (/^[01]/.test(ten) || /^[01]/.test(ten.slice(3))) return null;
  return `+1${ten}`;
}

/**
 * Every spelling a suppression row might hold for one number. The list has
 * been written three ways over time — raw lower-cased input (manual adds),
 * digits with a "+" (bot suppression), E.164 — so a lookup by one spelling
 * misses the others and texts someone who opted out.
 */
export function phoneSuppressionKeys(e164: string): string[] {
  const ten = e164.replace(/\D/g, "").slice(-10);
  return [...new Set([e164, `+1${ten}`, `1${ten}`, ten, `+${ten}`,
    `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`,
    `${ten.slice(0, 3)}-${ten.slice(3, 6)}-${ten.slice(6)}`,
  ])];
}

// ── Sender identity + opt-out ───────────────────────────────────────────────

export const SMS_STOP_FOOTER = "Reply STOP to opt out.";

/** "MedTrialMatch.com" → "MedTrialMatch", the form the 10DLC samples use. */
export function smsBrandName(brandName: string): string {
  return brandName.trim().replace(/\.(com|net|org|io|ai|co)$/i, "").trim() || brandName.trim();
}

/**
 * The text with its line breaks and blank lines kept as typed (ticket,
 * 2026-10-31: the preview "stacking everything together"): only runs of
 * spaces inside a line, spaces at a line's ends, and blank space around the
 * whole text are tidied.
 */
export function tidySmsText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .trim();
}

/**
 * The text exactly as it is sent: brand prefix, then the copy, then the STOP
 * line — each added only when missing. Idempotent, so running it twice (the
 * composer preview, then the sender) can't double either.
 *
 * `stopLine: false` leaves the STOP line off: a campaign whose operator chose
 * to save the characters (email_campaigns.sms_stop_line), as the Lime and NOC
 * sends' "As typed" already does. A STOP reply opts out either way.
 */
export function finalizeSmsBody(text: string, brandName: string, opts: { stopLine?: boolean } = {}): string {
  const name = smsBrandName(brandName);
  let body = tidySmsText(text);
  const prefixRe = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`, "i");
  if (!prefixRe.test(body)) body = `${name}: ${body}`;
  // "reply/text STOP", not just the word: "don't stop now" is not an opt-out line.
  if (opts.stopLine !== false && !/\b(reply|text)\s+stop\b/i.test(body)) {
    body = `${body.replace(/[\s]+$/, "")} ${SMS_STOP_FOOTER}`;
  }
  return body;
}

/** Characters the prefix + footer will add, so the composer can count honestly. */
export function smsOverheadFor(text: string, brandName: string, opts: { stopLine?: boolean } = {}): number {
  return finalizeSmsBody(text, brandName, opts).length - tidySmsText(text).length;
}

// ── SMS size (copied from Risen's src/lib/workflow-tokens.ts) ───────────────


/**
 * GSM-7 characters that cost TWO, because they are sent as an escape pair.
 *
 * This is why a message can go from one segment to two without a single
 * character being added: swapping a hyphen for an em dash, or wrapping a macro
 * in braces, silently doubles that character's cost. `{` and `}` are on this
 * list, which matters because unrendered tokens are made of them.
 */
const GSM_EXTENDED = new Set(["{", "}", "[", "]", "~", "^", "\\", "|", "€"]);

const GSM_BASE =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";

/**
 * How many segments this message will be billed as.
 *
 * Every send is priced per segment, so a message that quietly crosses the
 * boundary doubles the cost of a campaign without changing a word of it. The
 * limits are the GSM-7 / UCS-2 ones: a single segment holds 160 (or 70), and a
 * concatenated one holds 153 (or 67) because the rest carries the part header.
 */
export function smsSegments(text: string): {
  encoding: "GSM-7" | "UCS-2";
  characters: number;
  segments: number;
} {
  let units = 0;
  let unicode = false;
  for (const ch of text) {
    if (GSM_EXTENDED.has(ch)) units += 2;
    else if (GSM_BASE.includes(ch)) units += 1;
    else {
      unicode = true;
      break;
    }
  }

  if (unicode) {
    // Surrogate pairs (emoji) occupy two UCS-2 units each.
    const units16 = [...text].reduce((n, ch) => n + (ch.codePointAt(0)! > 0xffff ? 2 : 1), 0);
    return {
      encoding: "UCS-2",
      characters: units16,
      segments: units16 === 0 ? 0 : units16 <= 70 ? 1 : Math.ceil(units16 / 67),
    };
  }

  return {
    encoding: "GSM-7",
    characters: units,
    segments: units === 0 ? 0 : units <= 160 ? 1 : Math.ceil(units / 153),
  };
}


// ── Quiet hours ─────────────────────────────────────────────────────────────

/** Local hours a campaign text may go out: [9:00, 20:00). */
export const SMS_WINDOW = { startHour: 9, endHour: 20 } as const;

/** State → IANA zone for quiet hours. Mirrored in SQL by sms_zones_for_state (check:sms-queue). */
export const SMS_STATE_ZONES: Record<string, string> = {
  AL: "America/Chicago", AK: "America/Anchorage", AZ: "America/Phoenix", AR: "America/Chicago",
  CA: "America/Los_Angeles", CO: "America/Denver", CT: "America/New_York", DE: "America/New_York",
  DC: "America/New_York", FL: "America/New_York", GA: "America/New_York", HI: "Pacific/Honolulu",
  ID: "America/Boise", IL: "America/Chicago", IN: "America/Indiana/Indianapolis", IA: "America/Chicago",
  KS: "America/Chicago", KY: "America/New_York", LA: "America/Chicago", ME: "America/New_York",
  MD: "America/New_York", MA: "America/New_York", MI: "America/Detroit", MN: "America/Chicago",
  MS: "America/Chicago", MO: "America/Chicago", MT: "America/Denver", NE: "America/Chicago",
  NV: "America/Los_Angeles", NH: "America/New_York", NJ: "America/New_York", NM: "America/Denver",
  NY: "America/New_York", NC: "America/New_York", ND: "America/Chicago", OH: "America/New_York",
  OK: "America/Chicago", OR: "America/Los_Angeles", PA: "America/New_York", RI: "America/New_York",
  SC: "America/New_York", SD: "America/Chicago", TN: "America/Chicago", TX: "America/Chicago",
  UT: "America/Denver", VT: "America/New_York", VA: "America/New_York", WA: "America/Los_Angeles",
  WV: "America/New_York", WI: "America/Chicago", WY: "America/Denver", PR: "America/Puerto_Rico",
};

/** Zones a text to this state must be inside the window in. Unknown → both coasts. */
export function smsZonesForState(state: string | null | undefined): string[] {
  const z = state ? SMS_STATE_ZONES[state.trim().toUpperCase()] : undefined;
  return z ? [z] : ["America/New_York", "America/Los_Angeles"];
}

function localHour(at: Date, zone: string): number {
  const h = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(at),
  );
  return h === 24 ? 0 : h;
}

export type LocalWindow = { startHour: number; endHour: number };

/**
 * Is `at` inside [startHour, endHour) local time in every zone this state
 * needs? `window` defaults to the campaign-text window; the workflow engine
 * passes its own for email.
 */
export function inSmsWindow(
  at: Date,
  state: string | null | undefined,
  window: LocalWindow = SMS_WINDOW,
): boolean {
  return smsZonesForState(state).every((z) => {
    const h = localHour(at, z);
    return h >= window.startHour && h < window.endHour;
  });
}

/**
 * `at` if a text may go out then, else the first quarter-hour after it that
 * is inside the window everywhere it has to be. Walking forward in real time
 * (rather than doing offset arithmetic) is what makes DST come out right.
 */
export function nextSmsSendTime(
  at: Date,
  state: string | null | undefined,
  window: LocalWindow = SMS_WINDOW,
): Date {
  if (inSmsWindow(at, state, window)) return at;
  const step = 15 * 60_000;
  let t = new Date(Math.ceil(at.getTime() / step) * step);
  for (let i = 0; i < 4 * 48; i++) {
    if (inSmsWindow(t, state, window)) return t;
    t = new Date(t.getTime() + step);
  }
  return t; // unreachable for real zones; never loop forever
}

/**
 * Does this consent text cover texts? The same test the audience SQL applies
 * (`campaign_audience_page`): the words SMS, text message(s) or texts. Some
 * brands' forms never asked for text consent at all.
 */
export function consentCoversSms(consentText: string | null | undefined): boolean {
  return /\b(sms|text messages?|texts)\b/i.test(consentText ?? "");
}

// ── Inbound keywords ────────────────────────────────────────────────────────

const list = (s: string) => s.split(",").map((x) => x.trim().toUpperCase());
const STOP_WORDS = list(CAMPAIGN_KEYWORDS.optoutKeywords);
const START_WORDS = list(CAMPAIGN_KEYWORDS.optinKeywords);
const HELP_WORDS = list(CAMPAIGN_KEYWORDS.helpKeywords);

/**
 * What an inbound text asks for. Carriers match the WHOLE message as the
 * keyword ("stop", " STOP. ", "Stop!"), not a word inside a sentence — "don't
 * stop sending me trials" is not an opt-out, and treating it as one is as
 * wrong as ignoring a real STOP.
 */
export function classifyInboundSms(text: string | null | undefined): "stop" | "start" | "help" | null {
  const word = (text ?? "").trim().replace(/[^\p{L}\p{N}]+$/u, "").replace(/^[^\p{L}\p{N}]+/u, "").toUpperCase();
  if (!word || /\s/.test(word)) return null;
  if (STOP_WORDS.includes(word)) return "stop";
  if (START_WORDS.includes(word)) return "start";
  if (HELP_WORDS.includes(word)) return "help";
  return null;
}
