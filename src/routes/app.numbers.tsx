import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorText } from "@/lib/error-text";
import { addNumber, listNumbers, setNumberActive } from "@/lib/campaigns/campaigns.functions";
import { useOrg } from "@/lib/org-context";
import { can } from "@/lib/roles";

export const Route = createFileRoute("/app/numbers")({ component: NumbersPage });

function NumbersPage() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const fnList = useServerFn(listNumbers);
  const fnAdd = useServerFn(addNumber);
  const fnActive = useServerFn(setNumberActive);
  const numbers = useQuery({ queryKey: ["numbers", org.id], queryFn: () => fnList({ data: { orgId: org.id } }) });
  const [phone, setPhone] = useState("");
  const [profile, setProfile] = useState("");
  const [error, setError] = useState<string | null>(null);
  const owner = can(org.role, "manageNumbers");
  const refresh = () => qc.invalidateQueries({ queryKey: ["numbers", org.id] });
  const add = useMutation({
    mutationFn: () => fnAdd({ data: { orgId: org.id, phone, messagingProfileId: profile || undefined } }),
    onSuccess: () => { setPhone(""); setProfile(""); setError(null); toast.success("Number added"); refresh(); },
    onError: (e) => setError(errorText(e)),
  });
  return (
    <div className="max-w-3xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Sending numbers</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          The phone numbers texts are sent from. While texting is in simulate mode a number is only a label; nothing is sent from it.
        </p>
      </div>
      <Card>
        <CardContent className="p-0">
          {numbers.isPending ? <p className="p-6 text-muted-foreground">Loading…</p> : (numbers.data ?? []).length === 0 ? (
            <p className="p-6 text-muted-foreground">No numbers yet.</p>
          ) : (
            <table className="w-full text-sm">
              <caption className="sr-only">Sending numbers</caption>
              <thead className="border-b text-left text-muted-foreground">
                <tr>
                  <th scope="col" className="px-5 py-3 font-medium">Number</th>
                  <th scope="col" className="px-5 py-3 font-medium">Telnyx messaging profile</th>
                  <th scope="col" className="px-5 py-3 font-medium">State</th>
                  <th scope="col" className="px-5 py-3 font-medium"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {numbers.data!.map((n) => (
                  <tr key={n.id} className="border-b last:border-0">
                    <td className="px-5 py-3 font-mono">{n.e164}</td>
                    <td className="px-5 py-3 text-muted-foreground">{n.telnyx_messaging_profile_id ?? "—"}</td>
                    <td className="px-5 py-3">{n.active ? "In use" : "Switched off"}</td>
                    <td className="px-5 py-3 text-right">
                      {owner && (
                        <Button variant="ghost" size="sm" onClick={() => fnActive({ data: { orgId: org.id, numberId: n.id, active: !n.active } }).then(refresh).catch((e: Error) => toast.error(errorText(e)))}>
                          {n.active ? "Switch off" : "Switch on"}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>
      {owner && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Add a number</CardTitle>
            <CardDescription>A number you already own in Telnyx. Adding it here costs nothing.</CardDescription>
          </CardHeader>
          <CardContent>
            <form className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
              <div className="space-y-1">
                <Label htmlFor="n-phone">US phone number</Label>
                <Input id="n-phone" required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="(512) 555-0100" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="n-profile">Messaging profile id (optional)</Label>
                <Input id="n-profile" value={profile} onChange={(e) => setProfile(e.target.value)} />
              </div>
              <Button type="submit" disabled={add.isPending}>Add</Button>
            </form>
            <div className="mt-3"><FormError message={error} /></div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
