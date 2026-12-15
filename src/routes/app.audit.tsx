import { useInfiniteQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { errorText } from "@/lib/error-text";
import { listAudit } from "@/lib/ops.functions";
import { useOrg } from "@/lib/org-context";
import { can } from "@/lib/roles";

export const Route = createFileRoute("/app/audit")({ component: AuditPage });

/** The first part of an action ("campaign.update") → what to call it. */
const GROUPS: Record<string, string> = {
  lead: "Leads", leads: "Uploads and exports", sms: "Texts", ai: "AI replies", convo: "Conversations", campaign: "Campaigns",
  settings: "Settings", member: "Team", api_key: "API keys", number: "Numbers", optout: "Opt-outs",
};

function AuditPage() {
  const { org } = useOrg();
  const fetchAudit = useServerFn(listAudit);
  const [group, setGroup] = useState("");
  const [peopleOnly, setPeopleOnly] = useState(false);
  const allowed = can(org.role, "viewAudit");
  const audit = useInfiniteQuery({
    queryKey: ["audit", org.id, group, peopleOnly],
    queryFn: ({ pageParam }) => fetchAudit({ data: { orgId: org.id, group: group || undefined, peopleOnly, before: pageParam } }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => (last.length === 100 ? last[last.length - 1].at : undefined),
    enabled: allowed,
  });
  if (!allowed) return <p className="text-muted-foreground">Only owners and managers can see the audit log.</p>;
  const rows = audit.data?.pages.flat() ?? [];

  return (
    <div className="max-w-6xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Audit log</h1>
        <p className="mt-1 text-sm text-muted-foreground">Who did what, and when. Nobody can change or delete these entries in the app.</p>
      </div>
      <div className="flex flex-wrap items-end gap-4 rounded-lg border bg-card p-4">
        <div className="space-y-1">
          <Label htmlFor="a-group">Show</Label>
          <NativeSelect id="a-group" value={group} onChange={(e) => setGroup(e.target.value)}>
            <option value="">Everything</option>
            {Object.entries(GROUPS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </NativeSelect>
        </div>
        <label className="flex h-9 items-center gap-2 text-sm">
          <input type="checkbox" className="size-4" checked={peopleOnly} onChange={(e) => setPeopleOnly(e.target.checked)} />
          Only what people did
        </label>
      </div>
      <Card>
        <CardContent className="overflow-x-auto p-0">
          {audit.isPending ? (
            <p className="p-6 text-muted-foreground">Loading…</p>
          ) : audit.isError ? (
            <p role="alert" className="p-6 text-destructive">{errorText(audit.error)}</p>
          ) : rows.length === 0 ? (
            <p className="p-6 text-muted-foreground">Nothing recorded.</p>
          ) : (
            <table className="w-full text-sm">
              <caption className="sr-only">Audit log entries, newest first</caption>
              <thead className="border-b text-left text-muted-foreground">
                <tr>{["When", "Who", "What", "Before", "After"].map((h) => <th key={h} scope="col" className="px-4 py-3 font-medium">{h}</th>)}</tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b align-top last:border-0">
                    <td className="whitespace-nowrap px-4 py-2">{new Date(r.at).toLocaleString()}</td>
                    <td className="px-4 py-2">{r.who}</td>
                    <td className="px-4 py-2 font-mono text-xs">{r.action}</td>
                    <td className="max-w-xs break-words px-4 py-2 font-mono text-xs text-muted-foreground">{r.before ?? "—"}</td>
                    <td className="max-w-xs break-words px-4 py-2 font-mono text-xs text-muted-foreground">{r.after ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>
      {audit.hasNextPage && (
        <Button variant="outline" disabled={audit.isFetchingNextPage} onClick={() => audit.fetchNextPage()}>{audit.isFetchingNextPage ? "Loading…" : "Show older"}</Button>
      )}
    </div>
  );
}
