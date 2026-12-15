import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { errorText } from "@/lib/error-text";
import { listAlerts, markAlertsRead, type AlertRow } from "@/lib/ops.functions";
import { useOrg } from "@/lib/org-context";
import { can } from "@/lib/roles";
import { formatWhen } from "@/lib/status";

export const Route = createFileRoute("/app/alerts")({ component: AlertsPage });

const KIND: Record<string, string> = { qualified: "Qualified lead", review: "Please review", needs_human: "Needs a person", escalated: "Needs a person" };

function AlertsPage() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const fetchAlerts = useServerFn(listAlerts);
  const mark = useServerFn(markAlertsRead);
  const allowed = can(org.role, "takeOver");
  // Kept live by the /app layout, which shows the unread count.
  const alerts = useQuery({ queryKey: ["alerts", org.id], queryFn: () => fetchAlerts({ data: { orgId: org.id } }), enabled: allowed });
  if (!allowed) return <p className="text-muted-foreground">Alerts are for people who can take over conversations.</p>;

  const read = (id?: string) =>
    mark({ data: { orgId: org.id, id } })
      .then(() => qc.invalidateQueries({ queryKey: ["alerts", org.id] }))
      .catch((e) => toast.error(errorText(e)));
  const open = (a: AlertRow) => {
    if (!a.read) void read(a.id);
    if (a.conversationId) void navigate({ to: "/app/conversations/$conversationId", params: { conversationId: a.conversationId } });
  };

  return (
    <div className="max-w-3xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Alerts</h1>
          <p className="mt-1 text-sm text-muted-foreground">Leads who qualified or need a person. The 50 most recent.</p>
        </div>
        {!!alerts.data?.unread && <Button variant="outline" size="sm" onClick={() => read()}>Mark all as read</Button>}
      </div>
      <Card>
        <CardContent className="p-0">
          {alerts.isPending ? (
            <p className="p-6 text-muted-foreground">Loading…</p>
          ) : alerts.isError ? (
            <p role="alert" className="p-6 text-destructive">{errorText(alerts.error)}</p>
          ) : alerts.data.rows.length === 0 ? (
            <p className="p-6 text-muted-foreground">No alerts yet.</p>
          ) : (
            <ul aria-label="Alerts" className="divide-y">
              {alerts.data.rows.map((a) => (
                <li key={a.id}>
                  <button type="button" className="block w-full px-5 py-3 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none" onClick={() => open(a)}>
                    <span className="flex items-center justify-between gap-3 text-sm">
                      <span className={a.read ? "" : "font-semibold"}>{!a.read && <span className="sr-only">Unread: </span>}{KIND[a.kind] ?? a.kind}</span>
                      <span className="text-xs text-muted-foreground">{formatWhen(a.at)}</span>
                    </span>
                    <span className="mt-1 block text-sm text-muted-foreground">{a.body}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
