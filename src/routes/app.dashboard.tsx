import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMemo, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorText } from "@/lib/error-text";
import { getDashboard, type StatsRow } from "@/lib/ops.functions";
import { useOrg } from "@/lib/org-context";
import { can } from "@/lib/roles";

export const Route = createFileRoute("/app/dashboard")({ component: DashboardPage });

const dayString = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const daysAgo = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return dayString(d);
};
const seconds = (s: number | null) => (s == null ? "—" : s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
const rate = (n: number, of: number) => (of === 0 ? "—" : `${Math.round((n / of) * 100)}%`);
const dollars = (cents: number) => (cents > 0 && cents < 1 ? "under $0.01" : `$${(cents / 100).toFixed(2)}`);
const PRESETS = [["7 days", 6], ["30 days", 29], ["90 days", 89]] as const;

function DashboardPage() {
  const { org } = useOrg();
  const fetchStats = useServerFn(getDashboard);
  const [from, setFrom] = useState(() => daysAgo(29));
  const [to, setTo] = useState(() => daysAgo(0));
  // Whole days in the reader's own time zone: "to" includes that day.
  const range = useMemo(() => {
    const a = new Date(`${from}T00:00:00`);
    const b = new Date(`${to}T00:00:00`);
    if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || a > b) return null;
    b.setDate(b.getDate() + 1);
    return { from: a.toISOString(), to: b.toISOString() };
  }, [from, to]);
  const allowed = can(org.role, "viewDashboard");
  const stats = useQuery({
    queryKey: ["dashboard", org.id, range],
    queryFn: () => fetchStats({ data: { orgId: org.id, ...range! } }),
    enabled: allowed && !!range,
    refetchInterval: 60_000,
    placeholderData: (prev) => prev,
  });
  if (!allowed) return <p className="text-muted-foreground">The dashboard is for owners, managers and viewers.</p>;
  const t = stats.data?.total;

  return (
    <div className="max-w-6xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Dashboard</h1>
          <p className="mt-1 text-sm text-muted-foreground">Leads that arrived in these days, and what became of them.</p>
        </div>
        <div className="flex flex-wrap items-end gap-3" role="group" aria-label="Date range">
          <div className="flex gap-1">
            {PRESETS.map(([label, n]) => (
              <button
                key={label}
                type="button"
                className="h-9 rounded-md border px-3 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-pressed:bg-accent aria-pressed:font-medium"
                aria-pressed={from === daysAgo(n) && to === daysAgo(0)}
                onClick={() => { setFrom(daysAgo(n)); setTo(daysAgo(0)); }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="space-y-1"><Label htmlFor="d-from">From</Label><Input id="d-from" type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="space-y-1"><Label htmlFor="d-to">To</Label><Input id="d-to" type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></div>
        </div>
      </div>

      {!range ? (
        <p role="alert" className="text-destructive">Pick a start day that is before the end day.</p>
      ) : stats.isError ? (
        <p role="alert" className="text-destructive">{errorText(stats.error)}</p>
      ) : !t ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : (
        <>
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Tile label="Leads in" value={t.leadsIn.toLocaleString()} note={`${t.refused} refused (consent, duplicate or opted out)`} />
            <Tile label="Time to first text" value={seconds(t.medianS)} note={t.medianS == null ? "no texts in these days. Goal: 60 s" : `half were faster; 90% within ${seconds(t.p90S)}. Goal: 60 s`} />
            <Tile label="Reply rate" value={rate(t.replied, t.texted)} note={`${t.replied} of ${t.texted} texted`} />
            <Tile label="Qualified rate" value={rate(t.qualified, t.texted)} note={`${t.qualified} of ${t.texted} texted`} />
            <Tile label="Handed to a person" value={t.handedOff.toLocaleString()} note="qualified, to review, or escalated" />
            <Tile label="Opted out" value={t.optedOut.toLocaleString()} note={`${rate(t.optedOut, t.texted)} of those texted`} />
            <Tile label="AI cost" value={dollars(t.aiCostCents)} note="at list prices; includes test conversations" />
          </dl>
          <Card>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full text-sm tabular-nums">
                <caption className="px-5 pt-4 text-left text-base font-semibold">By campaign</caption>
                <thead className="border-b text-muted-foreground">
                  <tr>
                    {["Campaign", "Leads in", "First text (median)", "First text (90%)", "Reply rate", "Qualified rate", "Handed off", "Opted out", "AI cost"].map((h, i) => (
                      <th key={h} scope="col" className={`px-4 py-3 font-medium ${i ? "text-right" : "text-left"}`}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {stats.data!.campaigns.map((r: StatsRow) => (
                    <tr key={r.campaignId} className="border-b last:border-0">
                      <th scope="row" className="px-4 py-3 text-left font-medium">
                        <Link to="/app/inbox" search={{ campaign: r.campaignId! }} className="text-primary underline-offset-4 hover:underline">{r.name}</Link>
                      </th>
                      {[r.leadsIn, seconds(r.medianS), seconds(r.p90S), rate(r.replied, r.texted), rate(r.qualified, r.texted), r.handedOff, r.optedOut, dollars(r.aiCostCents)].map((v, i) => (
                        <td key={i} className="px-4 py-3 text-right">{v}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {stats.data!.campaigns.length === 0 && <p className="p-5 text-muted-foreground">No campaigns yet.</p>}
            </CardContent>
          </Card>
          <p className="text-xs text-muted-foreground">
            Time to first text counts from when the lead could first be texted, so a lead who arrives at night is timed from 9am. Replies include STOP and HELP.
          </p>
        </>
      )}
    </div>
  );
}

function Tile({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="mt-1">
        <span className="text-2xl font-semibold">{value}</span>
        <span className="mt-1 block text-xs text-muted-foreground">{note}</span>
      </dd>
    </div>
  );
}
