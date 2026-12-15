import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useRef, useState } from "react";
import { FormError } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { listCampaigns } from "@/lib/campaigns/campaigns.functions";
import { errorText } from "@/lib/error-text";
import { parseCsv, previewLeads, readLeads, type CsvLead, type PreviewRow } from "@/lib/leads/csv";
import { checkImport, importLeads, type ImportResult } from "@/lib/ops.functions";
import { useOrg } from "@/lib/org-context";
import { can } from "@/lib/roles";
import { normalizeUsPhone } from "@/lib/sms/rules";

export const Route = createFileRoute("/app/import")({ component: ImportPage });

const PREVIEW_LABEL = { send: "Will be texted now", hold: "Will be texted at 9am", refused: "Refused", invalid: "Can't be read" } as const;
const RESULT_LABEL = { queued: "Added", duplicate: "Duplicate", refused: "Refused", invalid: "Can't be read", error: "Failed" } as const;
const SAMPLE =
  "first_name,last_name,phone,state,zip,email,consent_text,consent_at\r\nPat,Lee,(512) 555-0101,TX,78701,pat@example.com,I agree to receive text messages from Acme Research,2026-12-01T10:00:00Z\r\n";

function ImportPage() {
  const { org } = useOrg();
  const fetchCampaigns = useServerFn(listCampaigns);
  const check = useServerFn(checkImport);
  const run = useServerFn(importLeads);
  const campaigns = useQuery({ queryKey: ["campaigns", org.id], queryFn: () => fetchCampaigns({ data: { orgId: org.id } }) });
  const fileRef = useRef<HTMLInputElement>(null);
  const [campaignId, setCampaignId] = useState("");
  const [leads, setLeads] = useState<CsvLead[]>([]);
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [results, setResults] = useState<ImportResult[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!can(org.role, "importExport")) return <p className="text-muted-foreground">Only owners and managers can upload leads.</p>;

  const clear = () => {
    setPreview(null);
    setResults(null);
    setError(null);
    setLeads([]);
  };

  async function onPreview(e: React.FormEvent) {
    e.preventDefault();
    clear();
    const file = fileRef.current?.files?.[0];
    if (!file) return setError("Choose a CSV file first.");
    if (file.size > 5_000_000) return setError("That file is too big (5 MB at most).");
    setBusy("Checking the file…");
    try {
      const read = readLeads(parseCsv(await file.text()));
      if (read.problems.length) return setError(read.problems.join(" "));
      const phones = [...new Set(read.leads.map((l) => normalizeUsPhone(l.values.phone)).filter((p): p is string => !!p))];
      const suppressed = new Set<string>();
      const existing = new Set<string>();
      let campaign = null;
      for (let i = 0; i === 0 || i < phones.length; i += 200) {
        const r = await check({ data: { orgId: org.id, campaignId, phones: phones.slice(i, i + 200) } });
        r.suppressed.forEach((p) => suppressed.add(p));
        r.existing.forEach((p) => existing.add(p));
        campaign = r.campaign;
      }
      setLeads(read.leads);
      setPreview(previewLeads(read.leads, campaign!, { suppressed, existing }, new Date()));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  async function onImport() {
    setError(null);
    const all: ImportResult[] = [];
    try {
      for (let i = 0; i < leads.length; i += 50) {
        setBusy(`Adding leads… ${i} of ${leads.length}`);
        all.push(...(await run({ data: { orgId: org.id, campaignId, leads: leads.slice(i, i + 50) } })));
      }
    } catch (err) {
      setError(`Stopped after ${all.length} of ${leads.length} rows: ${errorText(err)} You can upload the same file again: rows already in are skipped.`);
    } finally {
      setResults(all);
      setBusy(null);
    }
  }

  const count = (r: PreviewRow["result"]) => preview?.filter((p) => p.result === r).length ?? 0;
  const texts = count("send") + count("hold");
  const done = (s: ImportResult["status"]) => results?.filter((r) => r.status === s).length ?? 0;
  const byLine = new Map(results?.map((r) => [r.line, r]));

  return (
    <div className="max-w-5xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Upload leads</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          From a spreadsheet saved as CSV. The same rules as your website's leads: consent, opt-outs, duplicates and texting hours.
        </p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">1. Choose a file</CardTitle>
          <CardDescription>
            Needs the columns first_name, phone, consent_text and consent_at. Optional: last_name, email, zip, state, source, consent_url. Other columns are kept with the lead.{" "}
            <a className="font-medium text-primary underline" download="leads-example.csv" href={`data:text/csv;charset=utf-8,${encodeURIComponent(SAMPLE)}`}>Download an example</a>
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form className="grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end" onSubmit={onPreview}>
            <div className="space-y-1">
              <Label htmlFor="i-campaign">Campaign</Label>
              <NativeSelect id="i-campaign" required className="w-full" value={campaignId} onChange={(e) => { setCampaignId(e.target.value); clear(); }}>
                <option value="">Choose…</option>
                {campaigns.data?.map((c) => <option key={c.id} value={c.id}>{c.name}{c.active ? "" : " (off)"}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="i-file">CSV file</Label>
              <Input id="i-file" ref={fileRef} type="file" accept=".csv,text/csv" onChange={clear} />
            </div>
            <Button type="submit" variant="outline" disabled={!!busy}>Preview</Button>
          </form>
          <div className="mt-3" aria-live="polite">
            {busy && <p className="text-sm text-muted-foreground">{busy}</p>}
            <FormError message={error} />
          </div>
        </CardContent>
      </Card>

      {preview && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{results ? "3. Done" : "2. Check, then add"}</CardTitle>
            <CardDescription aria-live="polite">
              {results
                ? `${done("queued")} added, ${done("duplicate")} duplicates, ${done("refused")} refused, ${done("invalid")} couldn't be read${done("error") ? `, ${done("error")} failed` : ""}.`
                : `${texts} will be texted${count("hold") ? ` (${count("hold")} of them at 9am their time)` : ""}, ${count("refused")} refused, ${count("invalid")} can't be read. Nothing has been added yet.`}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {!results && <Button onClick={onImport} disabled={!!busy || texts === 0}>Add {texts} {texts === 1 ? "lead" : "leads"} and text them</Button>}
            {results && <Link to="/app/inbox" search={{ campaign: campaignId }} className="text-sm font-medium text-primary underline">See them in the inbox</Link>}
            <div className="max-h-[480px] overflow-auto rounded-md border">
              <table className="w-full text-sm">
                <caption className="sr-only">Rows in the file</caption>
                <thead className="sticky top-0 border-b bg-card text-left text-muted-foreground">
                  <tr>{["Row", "Name", "Phone", "What happens", "Why"].map((h) => <th key={h} scope="col" className="px-3 py-2 font-medium">{h}</th>)}</tr>
                </thead>
                <tbody>
                  {preview.map((p) => {
                    const r = byLine.get(p.line);
                    const bad = r ? r.status !== "queued" : p.result === "refused" || p.result === "invalid";
                    return (
                      <tr key={p.line} className="border-b last:border-0">
                        <td className="px-3 py-2">{p.line}</td>
                        <td className="px-3 py-2">{p.name || "—"}</td>
                        <td className="px-3 py-2 font-mono text-xs">{p.phone || "—"}</td>
                        <td className={`px-3 py-2 font-medium ${bad ? "text-amber-900" : "text-emerald-800"}`}>{r ? RESULT_LABEL[r.status] : PREVIEW_LABEL[p.result]}</td>
                        <td className="px-3 py-2 text-muted-foreground">{r ? r.reason || p.reason : p.reason}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
