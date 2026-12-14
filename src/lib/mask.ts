/** FR-C6 / FRD 3: Viewers see phone numbers masked, e.g. `(•••) •••-1234`. */
export function maskPhone(e164: string | null | undefined): string {
  const digits = (e164 ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? `(•••) •••-${digits.slice(-4)}` : "(•••) •••-••••";
}

/** FRD 10 Privacy: what may appear in a log line for a phone. */
export function phoneForLog(e164: string | null | undefined): string {
  const digits = (e164 ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? `…${digits.slice(-4)}` : "…";
}
