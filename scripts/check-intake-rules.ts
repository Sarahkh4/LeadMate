/**
 * M3's pure rules: lead validation, time zones, the opening text, the
 * send-time judgement, retries, receipts and the Telnyx signature.
 * Run: bun run check:intake-rules
 */
import { generateKeyPairSync, sign } from "node:crypto";
import {
  decideIntake,
  inWindowForZone,
  leadInputSchema,
  nextDayWindowOpen,
  nextSendTimeForZone,
  renderOpening,
  startOfLocalDay,
  zoneForLead,
  type LeadInput,
} from "../src/lib/leads/intake";
import { allAreaCodeEntries, stateForAreaCode } from "../src/lib/sms/area-codes";
import { isFailedSmsStatus, parseTelnyxReceipt } from "../src/lib/sms/receipts";
import { DAILY_CAP, judgeSend, retryPlan, type SendContext } from "../src/lib/sms/send-rules";
import { verifyTelnyxSignature } from "../src/lib/sms/telnyx-webhook.server";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? "  " + detail : ""}`);
}
const at = (iso: string) => new Date(iso);
const hourIn = (d: Date, zone: string) =>
  Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(d)) % 24;

console.log("=== FR-L1: the webhook body ===");
const good: LeadInput = {
  campaign_key: "knee",
  first_name: "Pat",
  phone: "(512) 555-0142",
  consent_text: "I agree to receive calls and text messages from Acme Research.",
  consent_at: "2026-06-10T18:59:00Z",
};
check("a complete lead passes", leadInputSchema.safeParse(good).success);
for (const field of ["campaign_key", "first_name", "phone", "consent_text", "consent_at"] as const) {
  const { [field]: _gone, ...rest } = good;
  check(`missing ${field} is refused`, !leadInputSchema.safeParse(rest).success);
}
check("a bad consent_at is refused", !leadInputSchema.safeParse({ ...good, consent_at: "yesterday-ish" }).success);
check("a bad email is refused", !leadInputSchema.safeParse({ ...good, email: "not-an-email" }).success);
check("an empty optional field is treated as absent", leadInputSchema.safeParse({ ...good, email: "", zip: " " }).success);
check("custom must be an object", !leadInputSchema.safeParse({ ...good, custom: "x" }).success);

console.log("\n=== FR-L5: the lead's time zone ===");
const codes = allAreaCodeEntries();
const seen = new Map<string, string>();
const dupes = codes.filter(([c, s]) => (seen.has(c) ? true : (seen.set(c, s), false)));
check("no area code is listed twice", dupes.length === 0, JSON.stringify(dupes));
check("every area code is 3 digits, not starting 0/1", codes.every(([c]) => /^[2-9]\d\d$/.test(c)));
check("no toll-free codes", !codes.some(([c]) => ["800", "833", "844", "855", "866", "877", "888"].includes(c)));
check("area codes cover 50 states + DC + PR", new Set(codes.map(([, s]) => s)).size === 52);
check("212 is New York", stateForAreaCode("+12125550100") === "NY");
check("512 is Texas", stateForAreaCode("+15125550100") === "TX");
check("808 is Hawaii", stateForAreaCode("+18085550100") === "HI");
check("an unknown code is null", stateForAreaCode("+18005550100") === null);
const base = { phoneE164: "+12125550100", campaignZone: "America/Denver" };
check("state wins", zoneForLead({ ...base, state: "ca", zip: "10001" }).zone === "America/Los_Angeles");
check("then ZIP", zoneForLead({ ...base, zip: "73301" }).source === "zip");
check("then area code", JSON.stringify(zoneForLead(base)) === JSON.stringify({ zone: "America/New_York", state: "NY", source: "area_code" }));
check("then the campaign default", zoneForLead({ ...base, phoneE164: "+18005550100" }).zone === "America/Denver");
check("a nonsense state falls through", zoneForLead({ ...base, state: "ZZ" }).source === "area_code");

console.log("\n=== Quiet hours by zone ===");
check("2pm Chicago is open", inWindowForZone(at("2026-06-10T19:00:00Z"), "America/Chicago"));
check("8:59am Chicago is closed", !inWindowForZone(at("2026-06-10T13:59:00Z"), "America/Chicago"));
check("8:00pm Chicago is closed", !inWindowForZone(at("2026-06-11T01:00:00Z"), "America/Chicago"));
const held = nextSendTimeForZone(at("2026-06-10T03:30:00Z"), "America/Chicago");
check("10:30pm → 9:00am next morning", held.toISOString() === "2026-06-10T14:00:00.000Z", held.toISOString());
check("DST end still lands on 9am", hourIn(nextSendTimeForZone(at("2026-11-01T11:00:00Z"), "America/New_York"), "America/New_York") === 9);
check("local midnight in Chicago", startOfLocalDay(at("2026-06-10T19:00:00Z"), "America/Chicago").toISOString() === "2026-06-10T05:00:00.000Z");
check("local midnight in Honolulu", startOfLocalDay(at("2026-06-10T19:00:00Z"), "Pacific/Honolulu").toISOString() === "2026-06-10T10:00:00.000Z");
const tomorrow = nextDayWindowOpen(at("2026-06-10T19:00:00Z"), "America/Chicago");
check("daily cap waits for 9am TOMORROW", tomorrow.toISOString() === "2026-06-11T14:00:00.000Z", tomorrow.toISOString());
check("…also across the DST change", hourIn(nextDayWindowOpen(at("2026-03-07T20:00:00Z"), "America/New_York"), "America/New_York") === 9);

console.log("\n=== Opening text (FRD 5.1 step 5) ===");
const opening = renderOpening("Hi {first_name}, thanks for asking about the {brand} knee study.", "Pat", "Acme Research");
check("fills the first name and brand", opening.includes("Hi Pat, thanks for asking about the Acme Research knee study."), opening);
check("starts with the brand", opening.startsWith("Acme Research: "));
check("ends with the STOP line", opening.endsWith("Reply STOP to opt out."));
check("an empty template falls back to the default", renderOpening("", "Pat", "Acme").includes("Hi Pat"));

console.log("\n=== Intake decisions (FRD acceptance 1-3) ===");
const camp = { brandName: "Acme Research", openingText: "Hi {first_name}!", zone: "America/New_York" };
const twoPm = decideIntake({ ...good, state: "TX" }, camp, at("2026-06-10T19:00:00Z"));
check("acceptance 1: 2pm local is sent now", twoPm.ok && twoPm.dueAt.toISOString() === "2026-06-10T19:00:00.000Z");
const late = decideIntake({ ...good, state: "TX" }, camp, at("2026-06-11T03:30:00Z"));
check("acceptance 2: 10:30pm local is queued for 9:00am local", late.ok && late.dueAt.toISOString() === "2026-06-11T14:00:00.000Z" && hourIn(late.dueAt, "America/Chicago") === 9);
const noConsent = decideIntake({ ...good, consent_text: "I agree to be contacted by email." }, camp, at("2026-06-10T19:00:00Z"));
check("acceptance 3: no SMS consent is refused with that reason", !noConsent.ok && noConsent.reason === "no_sms_consent" && noConsent.message === "no SMS consent");
const uk = decideIntake({ ...good, phone: "+44 20 7946 0958" }, camp, at("2026-06-10T19:00:00Z"));
check("a non-US phone is refused clearly (FR-L2)", !uk.ok && uk.reason === "invalid_phone" && /US/.test(uk.message));
check("the phone is stored as E.164", twoPm.ok && twoPm.phoneE164 === "+15125550142");

console.log("\n=== Send-time rules (FR-M4, re-checked at claim) ===");
const noon = at("2026-06-10T17:00:00Z"); // noon Chicago
const ctx = (over: Partial<SendContext> = {}, msg: Partial<SendContext["message"]> = {}, conv: Partial<SendContext["conversation"]> = {}): SendContext => ({
  message: { status: "queued", author: "system", kind: "opening", quietOverride: false, ...msg },
  conversation: { status: "active", aiPaused: false, ...conv },
  suppressed: false,
  zone: "America/Chicago",
  startedToday: 0,
  leadReplied: false,
  live: false,
  hasFromNumber: false,
  ...over,
});
check("a normal opening is sent", judgeSend(ctx(), noon).action === "send");
check("a suppressed number is cancelled", judgeSend(ctx({ suppressed: true }), noon).action === "cancel");
check("…but the STOP confirmation still goes", judgeSend(ctx({ suppressed: true }, { kind: "keyword" }, { status: "opted_out" }), noon).action === "send");
check("an opted-out conversation gets nothing else", judgeSend(ctx({}, { kind: "reply", author: "ai" }, { status: "opted_out" }), noon).action === "cancel");
check("a closed conversation gets no nudge", judgeSend(ctx({}, { kind: "nudge" }, { status: "no_response" }), noon).action === "cancel");
check("a nudge goes to a silent, active lead", judgeSend(ctx({}, { kind: "nudge" }), noon).action === "send");
check("a nudge is cancelled once the lead has replied", judgeSend(ctx({ leadReplied: true }, { kind: "nudge" }), noon).action === "cancel");
check("…or a person has taken over, or it needs a person", judgeSend(ctx({}, { kind: "nudge" }, { aiPaused: true }), noon).action === "cancel" && judgeSend(ctx({}, { kind: "nudge" }, { status: "needs_human" }), noon).action === "cancel");
check("…but the fail message can go after disqualifying", judgeSend(ctx({}, { kind: "result" }, { status: "disqualified" }), noon).action === "send");
check("acceptance 12: AI stays silent after take-over", judgeSend(ctx({}, { author: "ai", kind: "reply" }, { aiPaused: true }), noon).action === "cancel");
check("…an agent's own text still goes", judgeSend(ctx({}, { author: "agent", kind: "agent" }, { aiPaused: true }), noon).action === "send");
const night = at("2026-06-11T04:00:00Z"); // 11pm Chicago
const nightReply = judgeSend(ctx({}, { kind: "reply", author: "ai" }), night);
check("an AI reply at 11pm waits for 9am (FR-C3)", nightReply.action === "hold" && nightReply.until.toISOString() === "2026-06-11T14:00:00.000Z");
check("an agent's quiet-hours override sends", judgeSend(ctx({}, { kind: "agent", author: "agent", quietOverride: true }), night).action === "send");
check("HELP answers go at any hour", judgeSend(ctx({}, { kind: "keyword" }), night).action === "send");
const capped = judgeSend(ctx({ startedToday: DAILY_CAP }), noon);
check("the 4th opening/nudge today waits for tomorrow (FRD 5.4)", capped.action === "hold" && capped.until.toISOString() === "2026-06-11T14:00:00.000Z");
check("replies in a live conversation are not capped", judgeSend(ctx({ startedToday: 9 }, { kind: "reply", author: "ai" }), noon).action === "send");
check("a message no longer queued is not sent", judgeSend(ctx({}, { status: "cancelled" }), noon).action === "cancel");
const noNumber = judgeSend(ctx({ live: true, hasFromNumber: false }), noon);
check("live mode without a number → cancel + needs human", noNumber.action === "cancel" && noNumber.needsHuman === true);
check("simulate mode needs no number", judgeSend(ctx({ live: false, hasFromNumber: false }), noon).action === "send");

console.log("\n=== Retries (FRD 10) ===");
const t0 = at("2026-06-10T17:00:00Z");
const r1 = retryPlan(1, true, t0);
check("1st failure retries in 1 min", "retryAt" in r1 && r1.retryAt.getTime() - t0.getTime() === 60_000);
const r2 = retryPlan(2, true, t0);
check("2nd failure retries in 5 min", "retryAt" in r2 && r2.retryAt.getTime() - t0.getTime() === 300_000);
check("3rd failure gives up (→ needs human)", "giveUp" in retryPlan(3, true, t0));
check("a non-retryable failure gives up at once", "giveUp" in retryPlan(1, false, t0));

console.log("\n=== Delivery receipts (FR-M5, copied receipts.ts) ===");
const receipt = parseTelnyxReceipt({ data: { id: "ev1", event_type: "message.finalized", occurred_at: "2026-06-10T17:00:00Z", payload: { id: "msg1", to: [{ status: "delivered" }] } } });
check("a finalized receipt is read", receipt?.telnyx_event_id === "ev1" && receipt.message_id === "msg1" && receipt.status === "delivered");
check("an inbound text is not a receipt", parseTelnyxReceipt({ data: { id: "ev2", event_type: "message.received", payload: { id: "m" } } }) === null);
check("delivery_failed counts as failed", isFailedSmsStatus("delivery_failed") && !isFailedSmsStatus("delivered"));

console.log("\n=== Telnyx signature (FR-M6) ===");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const body = JSON.stringify({ data: { event_type: "message.received" } });
const nowS = 1_781_100_000;
const sigFor = (ts: string, b: string) => sign(null, Buffer.from(`${ts}|${b}`), privateKey).toString("base64");
check("a genuine signature passes", verifyTelnyxSignature(body, sigFor(String(nowS), body), String(nowS), pubRaw, nowS));
check("a changed body fails", !verifyTelnyxSignature(body + " ", sigFor(String(nowS), body), String(nowS), pubRaw, nowS));
check("a 6-minute-old delivery fails", !verifyTelnyxSignature(body, sigFor(String(nowS - 360), body), String(nowS - 360), pubRaw, nowS));
check("garbage fails without crashing", !verifyTelnyxSignature(body, "nope", "x", "nope", nowS));

console.log(failures ? `\n${failures} failure(s).` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
