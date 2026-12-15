import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { listCampaigns } from "@/lib/campaigns/campaigns.functions";
import { useOrg } from "@/lib/org-context";
import { can } from "@/lib/roles";

export const Route = createFileRoute("/app/campaigns/")({ component: CampaignsPage });

function CampaignsPage() {
  const { org } = useOrg();
  const fetchCampaigns = useServerFn(listCampaigns);
  const campaigns = useQuery({ queryKey: ["campaigns", org.id], queryFn: () => fetchCampaigns({ data: { orgId: org.id } }) });
  return (
    <div className="max-w-5xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Campaigns</h1>
          <p className="mt-1 text-sm text-muted-foreground">Each campaign is one lead source plus the questions, FAQ and texts used for it.</p>
        </div>
        {can(org.role, "manageCampaigns") && (
          <Button asChild>
            <Link to="/app/campaigns/$campaignId" params={{ campaignId: "new" }}><Plus aria-hidden /> New campaign</Link>
          </Button>
        )}
      </div>
      <Card>
        <CardContent className="p-0">
          {campaigns.isPending ? <p className="p-6 text-muted-foreground">Loading…</p> : campaigns.isError ? (
            <p role="alert" className="p-6 text-destructive">{campaigns.error.message}</p>
          ) : campaigns.data.length === 0 ? (
            <p className="p-6 text-muted-foreground">No campaigns yet.</p>
          ) : (
            <table className="w-full text-sm">
              <caption className="sr-only">Campaigns</caption>
              <thead className="border-b text-left text-muted-foreground">
                <tr>
                  <th scope="col" className="px-5 py-3 font-medium">Name</th>
                  <th scope="col" className="px-5 py-3 font-medium">Key</th>
                  <th scope="col" className="px-5 py-3 font-medium">State</th>
                  <th scope="col" className="px-5 py-3 font-medium">Questions</th>
                  <th scope="col" className="px-5 py-3 font-medium">Conversations</th>
                  <th scope="col" className="px-5 py-3 font-medium">Qualified</th>
                </tr>
              </thead>
              <tbody>
                {campaigns.data.map((c) => (
                  <tr key={c.id} className="border-b last:border-0">
                    <td className="px-5 py-3">
                      <Link to="/app/campaigns/$campaignId" params={{ campaignId: c.id }} className="font-medium text-primary underline-offset-4 hover:underline">{c.name}</Link>
                      <div className="text-xs text-muted-foreground">{c.brandName} · version {c.version}</div>
                    </td>
                    <td className="px-5 py-3 font-mono text-xs">{c.key}</td>
                    <td className="px-5 py-3">{c.active ? <span className="font-medium text-emerald-800">On</span> : <span className="text-muted-foreground">Off</span>}</td>
                    <td className="px-5 py-3">{c.questions}</td>
                    <td className="px-5 py-3">{c.conversations}</td>
                    <td className="px-5 py-3">{c.qualified}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
