/**
 * SMS rules: the SMS assertions of Risen's scripts/check-campaign-email.ts
 * (identity, opt-out, phone numbers, keywords, quiet hours, segments), copied
 * unchanged. Its email, brand-readiness and AI-copy checks are left out with
 * the code they test (FRD 12.3). The block at the end adds checks for the
 * parts this app relies on that Risen's file didn't pin.
 *
 * Run: bun run check:sms-rules
 */
import {
  classifyInboundSms,
  consentCoversSms,
  finalizeSmsBody,
  inSmsWindow,
  nextSmsSendTime,
  normalizeUsPhone,
  phoneSuppressionKeys,
  smsBrandName,
  smsOverheadFor,
  smsSegments,
  smsZonesForState,
  tidySmsText,
} from "@/lib/sms/rules";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  " + detail : ""}`);
}

console.log("\n=== SMS: identity, opt-out, quiet hours, keywords, segments ===");
{
  check("brand name for texts drops .com", smsBrandName("MedTrialMatch.com") === "MedTrialMatch");
  const body = finalizeSmsBody("Hi Dana, a new study is enrolling near you.", "MedTrialMatch.com");
  check("every text starts with the brand", body.startsWith("MedTrialMatch: "), body);
  check("every text ends with the STOP line", body.endsWith("Reply STOP to opt out."), body);
  check("finalizing is idempotent (preview, then send)", finalizeSmsBody(body, "MedTrialMatch.com") === body);
  const lines = finalizeSmsBody("Hi Dana,\r\n\r\nA new study  is enrolling near you.  \nSee if you qualify:", "MedTrialMatch.com");
  check(
    "line breaks and blank lines are kept as typed",
    lines === "MedTrialMatch: Hi Dana,\n\nA new study is enrolling near you.\nSee if you qualify: Reply STOP to opt out.",
    JSON.stringify(lines),
  );
  check("a multi-line text finalizes the same twice", finalizeSmsBody(lines, "MedTrialMatch.com") === lines);
  check(
    "\"don't stop\" is not an opt-out line — the STOP line is still added",
    finalizeSmsBody("Don't stop looking for a trial.", "X").endsWith("Reply STOP to opt out."),
  );
  check("an existing brand prefix isn't doubled", finalizeSmsBody("medtrialmatch: hi", "MedTrialMatch.com").split(":").length === 2);
  const bare = finalizeSmsBody("Hi Dana, a new study is enrolling near you.", "MedTrialMatch.com", { stopLine: false });
  check("STOP line off: no STOP line", bare === "MedTrialMatch: Hi Dana, a new study is enrolling near you.", bare);
  check("STOP line off: the brand prefix is still added", bare.startsWith("MedTrialMatch: "), bare);
  check("STOP line off saves 23 characters", body.length - bare.length === 23, `${body.length - bare.length}`);
  check(
    "STOP line explicitly on is the default",
    finalizeSmsBody("hi", "X", { stopLine: true }) === finalizeSmsBody("hi", "X"),
  );
  check(
    "STOP line off keeps a STOP line the operator typed",
    finalizeSmsBody("hi. Reply STOP to end", "X", { stopLine: false }) === "X: hi. Reply STOP to end",
  );

  check("E.164 from a formatted number", normalizeUsPhone("(614) 555-0142") === "+16145550142");
  check("E.164 from 1+10 digits", normalizeUsPhone("16145550142") === "+16145550142");
  check("not a number → null", normalizeUsPhone("555-0142") === null && normalizeUsPhone("0145550142") === null);
  const keys = phoneSuppressionKeys("+16145550142");
  check(
    "suppression lookup covers every spelling the list has held",
    ["+16145550142", "16145550142", "6145550142", "(614) 555-0142", "614-555-0142"].every((k) => keys.includes(k)),
  );

  check("STOP is an opt-out", classifyInboundSms("STOP") === "stop");
  check("…any case, trailing punctuation", classifyInboundSms("  stop. ") === "stop" && classifyInboundSms("Unsubscribe!") === "stop");
  check("a sentence containing stop is NOT an opt-out", classifyInboundSms("please don't stop") === null);
  check("START re-subscribes, HELP is help", classifyInboundSms("start") === "start" && classifyInboundSms("HELP") === "help");

  // Quiet hours: 9:00-20:00 in the recipient's zone (conservative inside TCPA's 8-21).
  const at = (iso: string) => new Date(iso);
  check("1pm ET in Ohio is inside the window", inSmsWindow(at("2026-10-01T17:00:00Z"), "OH"));
  check("8:30am ET in Ohio is outside (margin before 9)", !inSmsWindow(at("2026-10-01T12:30:00Z"), "OH"));
  check("8:30pm ET is outside (margin after 8pm)", !inSmsWindow(at("2026-10-02T00:30:00Z"), "OH"));
  check("unknown state must be inside BOTH coasts", smsZonesForState(null).length === 2 && !inSmsWindow(at("2026-10-01T14:30:00Z"), null));
  const held = nextSmsSendTime(at("2026-10-02T03:00:00Z"), "CA"); // 8pm PT
  check("a late text is HELD to the next morning, not dropped", inSmsWindow(held, "CA") && held > at("2026-10-02T03:00:00Z"), held.toISOString());
  const dst = nextSmsSendTime(at("2026-11-01T11:00:00Z"), "NY"); // DST ends Nov 1
  check("DST day still lands at 9am local", Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(dst)) === 9, dst.toISOString());

  check("GSM text of 160 is one segment", smsSegments("a".repeat(160)).segments === 1 && smsSegments("a".repeat(161)).segments === 2);
}

console.log("\n=== Lead Concierge additions ===");
{
  // FR-C1: consent must cover texting.
  check("consent naming SMS covers texts", consentCoversSms("I agree to receive SMS from Acme."));
  check("consent naming text messages covers texts", consentCoversSms("You may contact me by phone or text message."));
  check("consent naming texts covers texts", consentCoversSms("I agree to calls and texts."));
  check("email-only consent does NOT cover texts", !consentCoversSms("I agree to be contacted by email."));
  check("'context' is not 'text'", !consentCoversSms("Please contact me in context of the study."));
  check("no consent → no texts", !consentCoversSms(null) && !consentCoversSms(""));

  // FR-C2: every keyword in the FRD list, whole-message only.
  for (const w of ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]) check(`${w} is an opt-out`, classifyInboundSms(w.toLowerCase()) === "stop");
  for (const w of ["START", "SUBSCRIBE", "UNSTOP"]) check(`${w} is an opt-in`, classifyInboundSms(w) === "start");
  for (const w of ["HELP", "INFO"]) check(`${w} is help`, classifyInboundSms(w) === "help");
  check("an ordinary answer is not a keyword", classifyInboundSms("yes I have knee pain") === null && classifyInboundSms("") === null);

  // FRD acceptance 1: starts with the brand, ends with the STOP line.
  const opening = finalizeSmsBody("Hi Pat, thanks for asking about the knee pain study.", "Acme Research");
  check("opening text starts with the brand", opening.startsWith("Acme Research: "), opening);
  check("opening text ends with 'Reply STOP to opt out.'", opening.endsWith("Reply STOP to opt out."));
  check("overhead counts prefix + footer", smsOverheadFor("hi", "Acme") === "Acme: ".length + " Reply STOP to opt out.".length);
  check("tidy keeps line breaks", tidySmsText("a  b \n\n c") === "a b\n\nc");

  // FRD acceptance 2: 10:30pm local → queued for 9:00am local.
  const late = new Date("2026-06-10T03:30:00Z"); // 10:30pm CDT on June 9 in Texas
  check("10:30pm in Texas is outside the window", !inSmsWindow(late, "TX"));
  const next = nextSmsSendTime(late, "TX");
  check("…and is held to 9:00am Texas time", next.toISOString() === "2026-06-10T14:00:00.000Z", next.toISOString());
  check("2pm local is sent now (no hold)", nextSmsSendTime(new Date("2026-06-10T19:00:00Z"), "TX").getTime() === new Date("2026-06-10T19:00:00Z").getTime());
  check("every US state has a zone", Object.keys({ ...Object.fromEntries(["AL","AK","AZ","AR","CA","CO","CT","DE","DC","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD","MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA","WV","WI","WY"].map((s) => [s, smsZonesForState(s)])) }).every((s) => smsZonesForState(s).length === 1));

  // FR-L2: US only in phase 1.
  check("a UK number is refused", normalizeUsPhone("+44 20 7946 0958") === null);
  check("an area code starting with 1 is refused", normalizeUsPhone("(155) 555-0142") === null);
  check("suppression keys start with E.164", phoneSuppressionKeys("+16145550142")[0] === "+16145550142");

  // FR-M3: 320 characters = 2 segments; an emoji switches to UCS-2.
  check("320 GSM characters is 3 segments, 306 is 2", smsSegments("a".repeat(306)).segments === 2 && smsSegments("a".repeat(320)).segments === 3);
  check("an emoji makes the text UCS-2", smsSegments("hi 👋").encoding === "UCS-2");
  check("a brace costs two characters", smsSegments("{").characters === 2);
  check("brand name keeps a non-domain name", smsBrandName("Acme Research") === "Acme Research");
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
