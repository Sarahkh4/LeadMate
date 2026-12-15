/**
 * FR-M4: the worker re-checks EVERY rule at send time, on a claimed row,
 * whatever was true when the text was queued. This is that judgement, pure:
 * pinned by scripts/check-intake-rules.ts.
 *
 * The ORDER is the contract (as in Risen's claim_sms_jobs): the first rule
 * that fails is the reason written on the row.
 */
import { inWindowForZone, nextDayWindowOpen, nextSendTimeForZone } from "@/lib/leads/intake";

/** FRD 5.4: at most 3 texts we START (openings, nudges) to one phone per local day. */
export const DAILY_CAP = 3;
/** FRD 10: a failed send retries 3 times with backoff, then goes to "needs human". */
export const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];

export type MessageKind = "opening" | "reply" | "nudge" | "keyword" | "result" | "agent";

export type SendContext = {
  message: { status: string; author: string; kind: MessageKind | null; quietOverride: boolean };
  conversation: { status: string; aiPaused: boolean };
  /** The number is on the org's suppression list. */
  suppressed: boolean;
  /** The lead's IANA zone (leads.tz). */
  zone: string;
  /** Openings + nudges already sent to this phone since local midnight, all campaigns. */
  startedToday: number;
  /** Nudges: the lead has texted since this nudge was queued. */
  leadReplied: boolean;
  live: boolean;
  hasFromNumber: boolean;
};

export type SendDecision =
  | { action: "send" }
  | { action: "hold"; until: Date; reason: string }
  | { action: "cancel"; reason: string; needsHuman?: boolean };

const CLOSED = new Set(["disqualified", "no_response", "opted_out"]);

export function judgeSend(c: SendContext, now: Date): SendDecision {
  const kind = c.message.kind ?? "reply";
  // Carrier-required keyword answers (the STOP confirmation, HELP) go to a
  // suppressed number, at any hour; nothing else does.
  const keyword = kind === "keyword";

  if (c.message.status !== "queued") return { action: "cancel", reason: `message is ${c.message.status}, not queued` };
  if (c.suppressed && !keyword) return { action: "cancel", reason: "recipient opted out of texts" };
  if (c.conversation.status === "opted_out" && !keyword) return { action: "cancel", reason: "conversation is opted out" };
  if (CLOSED.has(c.conversation.status) && (kind === "nudge" || kind === "reply" || kind === "opening")) {
    return { action: "cancel", reason: `conversation is closed (${c.conversation.status})` };
  }
  if (c.message.author === "ai" && c.conversation.aiPaused) {
    return { action: "cancel", reason: "a person has taken over this conversation" };
  }
  // A nudge can wait overnight (quiet hours, daily cap). By then the lead may
  // have answered, or a person may have stepped in: "are you there?" is wrong.
  if (kind === "nudge" && (c.leadReplied || c.conversation.aiPaused || c.conversation.status !== "active")) {
    return { action: "cancel", reason: c.leadReplied ? "the lead has replied" : "no nudge needed any more" };
  }
  if (!keyword && !c.message.quietOverride && !inWindowForZone(now, c.zone)) {
    return { action: "hold", until: nextSendTimeForZone(now, c.zone), reason: "quiet hours" };
  }
  if ((kind === "opening" || kind === "nudge") && c.startedToday >= DAILY_CAP) {
    return { action: "hold", until: nextDayWindowOpen(now, c.zone), reason: "daily cap reached" };
  }
  if (c.live && !c.hasFromNumber) {
    return { action: "cancel", reason: "campaign has no sending number", needsHuman: true };
  }
  return { action: "send" };
}

/** After a failed attempt: try again later, or give up and hand to a person. */
export function retryPlan(attemptsSoFar: number, retryable: boolean, now: Date): { retryAt: Date } | { giveUp: true } {
  if (!retryable || attemptsSoFar >= MAX_ATTEMPTS) return { giveUp: true };
  return { retryAt: new Date(now.getTime() + BACKOFF_MS[Math.min(attemptsSoFar - 1, BACKOFF_MS.length - 1)]) };
}
