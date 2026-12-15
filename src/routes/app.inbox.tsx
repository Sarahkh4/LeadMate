import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { toast } from "sonner";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { errorText } from "@/lib/error-text";
import { listCampaigns } from "@/lib/campaigns/campaigns.functions";
import { CONVERSATION_STATUSES, listConversations } from "@/lib/inbox.functions";
import { exportConversations } from "@/lib/ops.functions";
import { useOrg } from "@/lib/org-context";
import { can } from "@/lib/roles";
import { formatWhen, STATUS_LABEL } from "@/lib/status";
import { listMembers } from "@/lib/team.functions";
import { useOrgRealtime } from "@/lib/use-realtime";

const searchSchema = z.object({
  campaign: z.string().uuid().optional().catch(undefined),
  status: z.enum(CONVERSATION_STATUSES).optional().catch(undefined),
  agent: z.string().optional().catch(undefined),
  from: z.string().optional().catch(undefined),
  to: z.string().optional().catch(undefined),
});

export const Route = createFileRoute("/app/inbox")({
  validateSearch: searchSchema,
  component: InboxPage,
});

function InboxPage() {
  const { org } = useOrg();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: "/app/inbox" });
  const qc = useQueryClient();
  const fetchInbox = useServerFn(listConversations);
  const fetchCampaigns = useServerFn(listCampaigns);
  const fetchMembers = useServerFn(listMembers);

  const filters = {
    orgId: org.id,
    campaignId: search.campaign,
    status: search.status,
    agent: search.agent === "me" || search.agent === "unassigned" || (search.agent && /^[0-9a-f-]{36}$/.test(search.agent)) ? search.agent : undefined,
    from: search.from,
    to: search.to,
  };
  const inbox = useQuery({ queryKey: ["inbox", filters], queryFn: () => fetchInbox({ data: filters }) });
  const campaigns = useQuery({ queryKey: ["campaigns", org.id], queryFn: () => fetchCampaigns({ data: { orgId: org.id } }) });
  const members = useQuery({ queryKey: ["members", org.id], queryFn: () => fetchMembers({ data: { orgId: org.id } }) });
  useOrgRealtime(org.id, () => qc.invalidateQueries({ queryKey: ["inbox"] }));

  const setFilter = (key: keyof z.infer<typeof searchSchema>, value: string) =>
    navigate({ search: (prev) => ({ ...prev, [key]: value || undefined }), replace: true });
  const exportCsv = useServerFn(exportConversations);
  async function onExport() {
    const day = (d: string, plus: number) => {
      const x = new Date(`${d}T00:00:00`);
      x.setDate(x.getDate() + plus);
      return x.toISOString();
    };
    try {
      const r = await exportCsv({
        data: {
          orgId: org.id, campaignId: search.campaign, status: search.status,
          from: search.from ? day(search.from, 0) : undefined, to: search.to ? day(search.to, 1) : undefined,
        },
      });
      const url = URL.createObjectURL(new Blob(["\uFEFF", r.csv], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "conversations.csv";
      a.click();
      URL.revokeObjectURL(url);
      toast.success(`Exported ${r.rows} ${r.rows === 1 ? "conversation" : "conversations"}`);
    } catch (e) {
      toast.error(errorText(e));
    }
  }
  const agentsOnly = !can(org.role, "seeAllConversations");

  return (
    <div className="max-w-6xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Inbox</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {agentsOnly ? "Conversations assigned to you or to nobody." : "Every conversation with a lead."} Updates live.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {inbox.data && <p className="text-sm text-muted-foreground" aria-live="polite">{inbox.data.rows.length} shown</p>}
          {can(org.role, "importExport") && <Button variant="outline" size="sm" onClick={onExport}>Export CSV</Button>}
        </div>
      </div>

      <form className="grid gap-3 rounded-lg border bg-card p-4 sm:grid-cols-2 lg:grid-cols-5" onSubmit={(e) => e.preventDefault()} aria-label="Filters">
        <div className="space-y-1">
          <Label htmlFor="f-campaign">Campaign</Label>
          <NativeSelect id="f-campaign" className="w-full" value={search.campaign ?? ""} onChange={(e) => setFilter("campaign", e.target.value)}>
            <option value="">All campaigns</option>
            {campaigns.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="f-status">Status</Label>
          <NativeSelect id="f-status" className="w-full" value={search.status ?? ""} onChange={(e) => setFilter("status", e.target.value)}>
            <option value="">Any status</option>
            {CONVERSATION_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="f-agent">Agent</Label>
          <NativeSelect id="f-agent" className="w-full" value={search.agent ?? ""} onChange={(e) => setFilter("agent", e.target.value)}>
            <option value="">Anyone</option>
            <option value="me">Assigned to me</option>
            <option value="unassigned">Unassigned</option>
            {!agentsOnly && members.data?.filter((m) => m.role !== "viewer").map((m) => <option key={m.userId} value={m.userId}>{m.email}</option>)}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="f-from">From</Label>
          <Input id="f-from" type="date" value={search.from ?? ""} onChange={(e) => setFilter("from", e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="f-to">To</Label>
          <Input id="f-to" type="date" value={search.to ?? ""} onChange={(e) => setFilter("to", e.target.value)} />
        </div>
      </form>

      <Card>
        <CardContent className="p-0">
          {inbox.isPending ? (
            <p className="p-6 text-muted-foreground">Loading…</p>
          ) : inbox.isError ? (
            <p role="alert" className="p-6 text-destructive">{inbox.error.message}</p>
          ) : inbox.data.rows.length === 0 ? (
            <p className="p-6 text-muted-foreground">No conversations match. New leads appear here as they arrive.</p>
          ) : (
            <ul aria-label="Conversations" className="divide-y">
              {inbox.data.rows.map((r) => (
                <li key={r.id}>
                  <Link
                    to="/app/conversations/$conversationId"
                    params={{ conversationId: r.id }}
                    className="grid gap-1 px-5 py-3 hover:bg-accent focus-visible:bg-accent focus-visible:outline-none sm:grid-cols-[1fr_auto]"
                    aria-label={`${r.leadName}, ${STATUS_LABEL[r.status]}, ${r.campaignName}`}
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{r.leadName}</span>
                        <span className="font-mono text-xs text-muted-foreground">{r.phone}</span>
                        <StatusBadge status={r.status} />
                        {r.aiPaused && <span className="rounded-full border px-2 py-0.5 text-xs">Taken over</span>}
                      </div>
                      <p className="mt-0.5 truncate text-sm text-muted-foreground">
                        {r.lastDirection === "in" ? "Lead: " : r.lastDirection === "out" ? "Us: " : ""}
                        {r.lastMessage ?? "No messages yet"}
                      </p>
                      {r.status === "needs_human" && r.needsHumanReason && <p className="mt-0.5 text-xs text-amber-900">{r.needsHumanReason}</p>}
                    </div>
                    <div className="text-left text-xs text-muted-foreground sm:text-right">
                      <div>{formatWhen(r.lastActivityAt)}</div>
                      <div>{r.campaignName}</div>
                      <div>{r.assignedEmail ?? "Unassigned"}</div>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
