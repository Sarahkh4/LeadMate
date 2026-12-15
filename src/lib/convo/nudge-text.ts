import { finalizeSmsBody } from "@/lib/sms/rules";

const DEFAULTS = {
  nudge_1: "Hi {first_name}, just checking in. Do you still have a minute for a couple of quick questions?",
  nudge_2: "Hi {first_name}, one last check-in from us. Reply any time if you'd still like to continue.",
} as const;

/** FRD 5.4: the nudge as sent, with the brand prefix (FR-C4). Pure: pinned by check:m6-rules. */
export function renderNudge(step: "nudge_1" | "nudge_2", template: string | null, v: { firstName: string; brandName: string; bookingUrl: string | null }): string {
  const text = (template?.trim() || DEFAULTS[step])
    .replace(/\{\s*first_name\s*\}/gi, () => v.firstName.trim())
    .replace(/\{\s*brand\s*\}/gi, () => v.brandName.trim())
    .replace(/\{\s*booking_url\s*\}/gi, () => v.bookingUrl ?? "");
  return finalizeSmsBody(text, v.brandName, { stopLine: false });
}
