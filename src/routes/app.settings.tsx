import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { errorText } from "@/lib/error-text";
import { getSettings, saveSettings, type Settings } from "@/lib/ops.functions";
import { useOrg } from "@/lib/org-context";
import { can, ROLE_LABEL } from "@/lib/roles";

export const Route = createFileRoute("/app/settings")({ component: SettingsPage });

function SettingsPage() {
  const { org } = useOrg();
  const fetchSettings = useServerFn(getSettings);
  const allowed = can(org.role, "manageSettings");
  const q = useQuery({
    queryKey: ["settings", org.id],
    queryFn: () => fetchSettings({ data: { orgId: org.id } }),
    enabled: allowed,
    refetchOnWindowFocus: false, // a refresh would throw away what is being typed
    refetchOnReconnect: false,
  });
  if (!allowed) return <p className="text-muted-foreground">Only the organisation's owner can change settings.</p>;
  if (q.isPending) return <p className="text-muted-foreground">Loading…</p>;
  if (q.isError) return <p role="alert" className="text-destructive">{errorText(q.error)}</p>;
  return <SettingsForm key={q.dataUpdatedAt} data={q.data} />;
}

const JOB: Record<string, { label: string; lateAfterMin: number }> = {
  "send-queue": { label: "Sending waiting texts (every minute)", lateAfterMin: 5 },
  nudges: { label: "Nudges (every 10 minutes)", lateAfterMin: 30 },
  retention: { label: "Deleting old data (daily)", lateAfterMin: 48 * 60 },
};

function jobState(j: { job: string; at: string | null; ok: boolean | null }) {
  if (!j.at) return { text: "Never run", bad: true };
  const when = new Date(j.at).toLocaleString();
  if (j.ok === false) return { text: `Failed ${when}`, bad: true };
  const late = Date.now() - Date.parse(j.at) > JOB[j.job].lateAfterMin * 60_000;
  return { text: `${late ? "Late: last ran" : "OK, last ran"} ${when}`, bad: late };
}

function SettingsForm({ data }: { data: Awaited<ReturnType<typeof getSettings>> }) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const save = useServerFn(saveSettings);
  const [s, setS] = useState<Settings>(data.settings);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS((x) => ({ ...x, [k]: v }));
  const cap = data.settings.aiMonthlyCapDollars;
  const overCap = data.spentCents != null && data.spentCents >= cap * 100;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (
      s.retentionDays < data.settings.retentionDays &&
      !confirm(`Leads with no activity for ${s.retentionDays} days will be deleted for good, with their conversations. Continue?`)
    ) return;
    setBusy(true);
    setError(null);
    try {
      await save({ data: { orgId: org.id, settings: s } });
      toast.success("Settings saved");
      await Promise.all([qc.invalidateQueries({ queryKey: ["settings", org.id] }), qc.invalidateQueries({ queryKey: ["me"] })]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="max-w-3xl space-y-5" onSubmit={onSubmit}>
      <div>
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Texting is in <strong className="text-foreground">{data.live ? "live" : "simulate"}</strong> mode
          {data.live ? ": texts reach real phones." : ": nothing is sent to a real phone."}
        </p>
      </div>

      <Card>
        <CardHeader><CardTitle className="text-base">Organisation</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <Field id="s-name" label="Name"><Input id="s-name" value={s.name} onChange={(e) => set("name", e.target.value)} /></Field>
          <Field id="s-help" label="Help message" help="Sent to a lead who texts HELP. Say how to reach a person. The brand name is added at the start.">
            <Textarea id="s-help" rows={2} value={s.helpMessage} onChange={(e) => set("helpMessage", e.target.value)} />
          </Field>
          <Field id="s-tz" label="Default time zone" help="Used only when a lead's own can't be worked out. e.g. America/New_York">
            <Input id="s-tz" value={s.timezoneDefault} onChange={(e) => set("timezoneDefault", e.target.value)} />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">AI</CardTitle>
          <CardDescription>Over the monthly cap, the AI stops and new replies go to your team.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className={`rounded-md border px-3 py-2 text-sm ${overCap ? "border-amber-300 bg-amber-50 text-amber-900" : ""}`}>
            This month: <strong>{data.spentCents == null ? "could not be checked" : `$${(data.spentCents / 100).toFixed(2)}`}</strong> of ${cap.toFixed(2)}
            {overCap && ". Cap reached: the AI is paused until next month or a higher cap."}
          </p>
          <Field id="s-cap" label="Monthly spend cap (US dollars)">
            <Input id="s-cap" type="number" min={0} max={1000} step="0.01" className="w-40" value={s.aiMonthlyCapDollars} onChange={(e) => set("aiMonthlyCapDollars", Number(e.target.value))} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="s-model" label="AI model (optional)" help={`Empty = ${data.defaultModel || "the app's default"}`}>
              <Input id="s-model" value={s.aiModel} onChange={(e) => set("aiModel", e.target.value)} />
            </Field>
            <Field id="s-fallback" label="Backup AI model (optional)" help="Used when the first one fails.">
              <Input id="s-fallback" value={s.aiFallbackModel} onChange={(e) => set("aiFallbackModel", e.target.value)} />
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">Privacy and texting hours</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <Field id="s-ret" label="Keep lead data for (days)" help="Leads with no activity for this long are deleted with their conversations. Opt-outs are always kept.">
            <Input id="s-ret" type="number" min={30} max={3650} className="w-40" value={s.retentionDays} onChange={(e) => set("retentionDays", Number(e.target.value))} />
          </Field>
          <fieldset>
            <legend className="text-sm font-medium">Who may text outside 9am-8pm, with a warning</legend>
            <div className="mt-2 flex flex-wrap gap-4">
              {(["owner", "manager", "agent"] as const).map((r) => (
                <label key={r} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4"
                    checked={s.quietOverrideRoles.includes(r)}
                    onChange={(e) => set("quietOverrideRoles", e.target.checked ? [...s.quietOverrideRoles, r] : s.quietOverrideRoles.filter((x) => x !== r))}
                  />
                  {ROLE_LABEL[r]}
                </label>
              ))}
            </div>
          </fieldset>
        </CardContent>
      </Card>

      <FormError message={error} />
      <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save settings"}</Button>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Automatic jobs</CardTitle>
          <CardDescription>If one stops running, waiting texts and nudges stop too.</CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="space-y-2 text-sm">
            {data.jobs.map((j) => {
              const state = jobState(j);
              return (
                <li key={j.job} className="flex flex-wrap justify-between gap-2">
                  <span>{JOB[j.job].label}</span>
                  <span className={state.bad ? "font-medium text-amber-900" : "text-muted-foreground"}>{state.text}</span>
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>
    </form>
  );
}

function Field({ id, label, help, children }: { id: string; label: string; help?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
    </div>
  );
}
