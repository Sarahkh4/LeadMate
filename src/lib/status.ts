/** How conversation statuses look in the staff app (FR-U1). Text colours meet WCAG AA on their backgrounds. */
export const STATUS_LABEL: Record<string, string> = {
  active: "Active",
  needs_human: "Needs a person",
  qualified: "Qualified",
  disqualified: "Not a fit",
  no_response: "No response",
  opted_out: "Opted out",
};

export const STATUS_CLASS: Record<string, string> = {
  active: "bg-blue-50 text-blue-800 border-blue-200",
  needs_human: "bg-amber-50 text-amber-900 border-amber-300",
  qualified: "bg-emerald-50 text-emerald-800 border-emerald-200",
  disqualified: "bg-slate-100 text-slate-700 border-slate-200",
  no_response: "bg-slate-100 text-slate-700 border-slate-200",
  opted_out: "bg-red-50 text-red-800 border-red-200",
};

/** A text's delivery state, as a tick a person can read. */
export const DELIVERY_LABEL: Record<string, string> = {
  queued: "Waiting to send",
  sending: "Sending",
  simulated: "Simulated (not sent)",
  sent: "Sent ✓",
  delivered: "Delivered ✓✓",
  failed: "Failed ✗",
  cancelled: "Cancelled",
  refused: "Refused",
  received: "Received",
};

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
