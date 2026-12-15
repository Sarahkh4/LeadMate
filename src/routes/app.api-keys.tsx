import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Copy } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorText } from "@/lib/error-text";
import { createApiKey, listApiKeys, revokeApiKey } from "@/lib/api-keys.functions";
import { useOrg } from "@/lib/org-context";
import { can } from "@/lib/roles";

export const Route = createFileRoute("/app/api-keys")({ component: ApiKeysPage });

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "Never");

function ApiKeysPage() {
  const { org } = useOrg();
  if (!can(org.role, "manageApiKeys")) {
    return <p className="text-muted-foreground">Only the organisation's owner can manage API keys.</p>;
  }
  return <ApiKeys orgId={org.id} />;
}

function ApiKeys({ orgId }: { orgId: string }) {
  const qc = useQueryClient();
  const fetchKeys = useServerFn(listApiKeys);
  const doCreate = useServerFn(createApiKey);
  const doRevoke = useServerFn(revokeApiKey);
  const keys = useQuery({ queryKey: ["api-keys", orgId], queryFn: () => fetchKeys({ data: { orgId } }) });
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["api-keys", orgId] });

  const create = useMutation({
    mutationFn: () => doCreate({ data: { orgId, name } }),
    onSuccess: (r) => { setNewKey(r.key); setName(""); setError(null); refresh(); },
    onError: (e) => setError(errorText(e)),
  });
  const revoke = useMutation({
    mutationFn: (keyId: string) => doRevoke({ data: { orgId, keyId } }),
    onSuccess: () => { toast.success("Key revoked. It stops working right away."); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });

  return (
    <div className="max-w-4xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">API keys</h1>
        <p className="mt-1 text-muted-foreground">
          A website or form tool sends new leads to this app with one of these keys, in the <code>x-api-key</code> header.
        </p>
      </div>

      {newKey && (
        <Card className="border-warning">
          <CardHeader>
            <CardTitle className="text-base">Copy your new key now</CardTitle>
            <CardDescription>This is the only time it is shown. We store a scrambled version (a hash) only.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex gap-2">
              <Input readOnly value={newKey} aria-label="New API key" className="font-mono" onFocus={(e) => e.target.select()} />
              <Button
                variant="outline"
                onClick={async () => {
                  await navigator.clipboard.writeText(newKey);
                  toast.success("Copied");
                }}
              >
                <Copy aria-hidden /> Copy
              </Button>
            </div>
            <Button variant="ghost" size="sm" onClick={() => setNewKey(null)}>I've saved it</Button>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle className="text-base">Create a key</CardTitle></CardHeader>
        <CardContent>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => { e.preventDefault(); create.mutate(); }}
          >
            <div className="min-w-64 flex-1 space-y-2">
              <Label htmlFor="key-name">Name (where it's used)</Label>
              <Input id="key-name" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Knee study landing page" />
            </div>
            <Button type="submit" disabled={create.isPending}>{create.isPending ? "Creating…" : "Create key"}</Button>
          </form>
          <div className="mt-3"><FormError message={error} /></div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          {keys.isPending ? (
            <p className="p-6 text-muted-foreground">Loading…</p>
          ) : keys.isError ? (
            <p role="alert" className="p-6 text-destructive">{keys.error.message}</p>
          ) : keys.data.length === 0 ? (
            <p className="p-6 text-muted-foreground">No keys yet.</p>
          ) : (
            <table className="w-full text-sm">
              <caption className="sr-only">API keys</caption>
              <thead className="border-b text-left text-muted-foreground">
                <tr>
                  <th scope="col" className="px-6 py-3 font-medium">Name</th>
                  <th scope="col" className="px-6 py-3 font-medium">Key</th>
                  <th scope="col" className="px-6 py-3 font-medium">Created</th>
                  <th scope="col" className="px-6 py-3 font-medium">Last used</th>
                  <th scope="col" className="px-6 py-3 font-medium"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {keys.data.map((k) => (
                  <tr key={k.id} className="border-b last:border-0">
                    <td className="px-6 py-3">{k.name}</td>
                    <td className="px-6 py-3 font-mono text-muted-foreground">{k.prefix}…</td>
                    <td className="px-6 py-3">{fmt(k.createdAt)}</td>
                    <td className="px-6 py-3">{fmt(k.lastUsedAt)}</td>
                    <td className="px-6 py-3 text-right">
                      {k.revokedAt ? (
                        <span className="text-muted-foreground">Revoked</span>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={revoke.isPending}
                          onClick={() => { if (confirm(`Revoke "${k.name}"? Anything using it stops working.`)) revoke.mutate(k.id); }}
                        >
                          Revoke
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
    </div>
  );
}
