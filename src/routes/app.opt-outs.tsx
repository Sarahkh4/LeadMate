import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorText } from "@/lib/error-text";
import { addOptOut, listOptOuts, removeOptOut } from "@/lib/ops.functions";
import { useOrg } from "@/lib/org-context";
import { can } from "@/lib/roles";
import { formatWhen } from "@/lib/status";

export const Route = createFileRoute("/app/opt-outs")({ component: OptOutsPage });

const REASON = { stop: "Texted STOP", manual: "Added by staff", compliance: "Refused by the phone network" };

function OptOutsPage() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const fetchList = useServerFn(listOptOuts);
  const add = useServerFn(addOptOut);
  const remove = useServerFn(removeOptOut);
  const allowed = can(org.role, "manageOptOuts");
  const list = useQuery({ queryKey: ["opt-outs", org.id], queryFn: () => fetchList({ data: { orgId: org.id } }), enabled: allowed });
  const [phone, setPhone] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (!allowed) return <p className="text-muted-foreground">Only owners and managers can see opt-outs.</p>;
  const refresh = () => qc.invalidateQueries({ queryKey: ["opt-outs", org.id] });

  async function onAdd(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await add({ data: { orgId: org.id, phone } });
      setPhone("");
      toast.success("Number opted out");
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  }
  async function onRemove(id: string, number: string) {
    if (!confirm(`Allow texts to ${number} again?`)) return;
    try {
      await remove({ data: { orgId: org.id, id } });
      await refresh();
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  return (
    <div className="max-w-3xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Opt-outs</h1>
        <p className="mt-1 text-sm text-muted-foreground">Numbers that are never texted, on any campaign. Someone who texted STOP can only come back by texting START.</p>
      </div>
      <form className="flex flex-wrap items-end gap-3 rounded-lg border bg-card p-4" onSubmit={onAdd}>
        <div className="space-y-1">
          <Label htmlFor="o-phone">Phone number</Label>
          <Input id="o-phone" required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="(512) 555-0100" />
        </div>
        <Button type="submit">Never text this number</Button>
        <div className="w-full"><FormError message={error} /></div>
      </form>
      <Card>
        <CardContent className="p-0">
          {list.isPending ? (
            <p className="p-6 text-muted-foreground">Loading…</p>
          ) : list.isError ? (
            <p role="alert" className="p-6 text-destructive">{errorText(list.error)}</p>
          ) : list.data.rows.length === 0 ? (
            <p className="p-6 text-muted-foreground">No opt-outs.</p>
          ) : (
            <table className="w-full text-sm">
              <caption className="px-5 pt-4 text-left text-muted-foreground">{list.data.total} in total{list.data.total > 200 && ", newest 200 shown"}</caption>
              <thead className="border-b text-left text-muted-foreground">
                <tr>
                  {["Number", "Why", "Since"].map((h) => <th key={h} scope="col" className="px-5 py-3 font-medium">{h}</th>)}
                  <th scope="col" className="px-5 py-3"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {list.data.rows.map((r) => (
                  <tr key={r.id} className="border-b last:border-0">
                    <td className="px-5 py-3 font-mono">{r.phone}</td>
                    <td className="px-5 py-3">{REASON[r.reason]}</td>
                    <td className="px-5 py-3 text-muted-foreground">{formatWhen(r.at)}</td>
                    <td className="px-5 py-3 text-right">
                      {r.reason === "manual" && <Button variant="ghost" size="sm" aria-label={`Remove ${r.phone}`} onClick={() => onRemove(r.id, r.phone)}>Remove</Button>}
                    </td>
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
