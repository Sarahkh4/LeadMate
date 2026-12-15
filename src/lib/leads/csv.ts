/**
 * CSV in and out (FR-L4, and the Manager's export, FRD 3). Pure: pinned by
 * scripts/check-m6-rules.ts. Rows go through the same schema and decisions as
 * the lead webhook (intake.ts), so a file cannot get around a rule.
 */
import { decideIntake, describeIssues, leadInputSchema, type LeadInput } from "./intake";

export const MAX_CSV_ROWS = 2000;

/** RFC 4180: quoted fields, doubled quotes, newlines inside quotes; comma, semicolon or tab. */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, "");
  const firstLine = text.slice(0, (text.search(/\r?\n/) + 1 || text.length + 1) - 1);
  const sep = [",", ";", "\t"].map((c) => [c, firstLine.split(c).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const endRow = () => {
    row.push(field);
    if (row.some((f) => f.trim() !== "")) rows.push(row);
    row = [];
    field = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && field.trim() === "") { quoted = true; field = ""; }
    else if (ch === sep) { row.push(field); field = ""; }
    else if (ch === "\n") endRow();
    else if (ch !== "\r") field += ch;
  }
  if (quoted) throw new Error("The file has a quote mark that is never closed.");
  if (field !== "" || row.length) endRow();
  return rows;
}

const ALIASES: Record<string, string> = {
  firstname: "first_name", first: "first_name", lastname: "last_name", last: "last_name", surname: "last_name",
  phone: "phone", phonenumber: "phone", mobile: "phone", cell: "phone", mobilephone: "phone",
  email: "email", emailaddress: "email", zip: "zip", zipcode: "zip", postalcode: "zip", state: "state", source: "source",
  consenttext: "consent_text", consent: "consent_text", consentat: "consent_at", consentdate: "consent_at", consenttime: "consent_at",
  consenturl: "consent_url", pageurl: "consent_url",
};
export const REQUIRED_COLUMNS = ["first_name", "phone", "consent_text", "consent_at"] as const;

export type CsvLead = { line: number; values: Record<string, string> };

/** Header → known columns. Unknown columns are kept with the lead as `custom`. */
export function readLeads(rows: string[][]): { leads: CsvLead[]; problems: string[] } {
  if (rows.length < 2) return { leads: [], problems: ["The file has no leads: it needs a header row and at least one row below it."] };
  const header = rows[0].map((h) => ALIASES[h.toLowerCase().replace(/[^a-z0-9]/g, "")] ?? `custom:${h.trim()}`);
  const problems: string[] = REQUIRED_COLUMNS.filter((c) => !header.includes(c)).map((c) => `Missing column: ${c}`);
  const twice = header.find((h, i) => !h.startsWith("custom:") && header.indexOf(h) !== i);
  if (twice) problems.push(`Two columns both look like ${twice}.`);
  if (rows.length - 1 > MAX_CSV_ROWS) problems.push(`Too many rows: ${rows.length - 1} (at most ${MAX_CSV_ROWS} at a time).`);
  if (problems.length) return { leads: [], problems };
  return {
    leads: rows.slice(1).map((r, i) => ({ line: i + 2, values: Object.fromEntries(header.map((h, j) => [h, (r[j] ?? "").trim()]).filter(([, v]) => v !== "")) })),
    problems: [],
  };
}

export function toLeadInput(lead: CsvLead, campaignKey: string): { ok: true; input: LeadInput } | { ok: false; reason: string } {
  const body: Record<string, unknown> = { campaign_key: campaignKey, source: "csv" };
  const custom: Record<string, string> = {};
  for (const [k, v] of Object.entries(lead.values)) {
    if (k.startsWith("custom:")) { if (k.length > 7) custom[k.slice(7)] = v; }
    else body[k] = v;
  }
  if (Object.keys(custom).length) body.custom = custom;
  const p = leadInputSchema.safeParse(body);
  return p.success ? { ok: true, input: p.data } : { ok: false, reason: describeIssues(p.error).join("; ") };
}

export type PreviewRow = { line: number; name: string; phone: string; result: "send" | "hold" | "refused" | "invalid"; reason: string };

/** What will happen to each row, and why (FR-L4). `suppressed` / `existing` hold E.164 numbers from the database. */
export function previewLeads(
  leads: CsvLead[],
  campaign: { key: string; brandName: string; openingText: string | null; zone: string; active: boolean },
  known: { suppressed: ReadonlySet<string>; existing: ReadonlySet<string> },
  now: Date,
): PreviewRow[] {
  const seen = new Set<string>();
  return leads.map((lead) => {
    const base = { line: lead.line, name: [lead.values.first_name, lead.values.last_name].filter(Boolean).join(" "), phone: lead.values.phone ?? "" };
    const parsed = toLeadInput(lead, campaign.key);
    if (!parsed.ok) return { ...base, result: "invalid", reason: parsed.reason };
    const d = decideIntake(parsed.input, campaign, now);
    if (!d.ok) return d.reason === "invalid_phone" ? { ...base, result: "invalid", reason: d.message } : { ...base, result: "refused", reason: d.message };
    if (!campaign.active) return { ...base, result: "refused", reason: "campaign is off" };
    if (known.suppressed.has(d.phoneE164)) return { ...base, result: "refused", reason: "number is opted out" };
    if (known.existing.has(d.phoneE164)) return { ...base, result: "refused", reason: "duplicate: already has a conversation on this campaign in the last 30 days" };
    if (seen.has(d.phoneE164)) return { ...base, result: "refused", reason: "duplicate: same phone earlier in this file" };
    seen.add(d.phoneE164);
    return d.dueAt.getTime() > now.getTime()
      ? { ...base, result: "hold", reason: "night-time for them: goes at 9am their time" }
      : { ...base, result: "send", reason: "" };
  });
}

/**
 * Rows → CSV text. A cell that a spreadsheet would run as a formula (=, +, -,
 * @ at the start) gets a leading apostrophe: lead texts are written by strangers.
 */
export function toCsv(rows: ReadonlyArray<ReadonlyArray<unknown>>): string {
  const cell = (v: unknown) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^\+?\d+$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
