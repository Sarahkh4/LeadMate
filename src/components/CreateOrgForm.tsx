import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { FormError } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";
import { errorText } from "@/lib/error-text";
import { createOrg } from "@/lib/org.functions";

/** First run: a signed-in user with no organisation makes one and becomes its owner. */
export function CreateOrgForm({ onCreated }: { onCreated: (id: string) => void | Promise<void> }) {
  const create = useServerFn(createOrg);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { id } = await create({ data: { name } });
      await onCreated(id);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle className="text-xl">Name your organisation</CardTitle>
        <CardDescription>
          You'll be its owner. If a colleague already set one up, ask them to add you instead and sign out for now.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="org-name">Organisation name</Label>
            <Input id="org-name" required minLength={2} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Northside Family Clinic" />
          </div>
          <FormError message={error} />
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>{busy ? "Creating…" : "Create organisation"}</Button>
            <Button type="button" variant="ghost" onClick={() => supabase.auth.signOut()}>Sign out</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
