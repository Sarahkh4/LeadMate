import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { ArrowDown, ArrowLeft, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { errorText } from "@/lib/error-text";
import { getCampaignEditor, saveCampaign, testTurn, type CampaignForm, type TestTurnResult } from "@/lib/campaigns/campaigns.functions";
import { blankQuestion, EDITOR_TYPES, editorProblems, suggestId, TYPE_LABEL, type EditorQuestion, type EditorType } from "@/lib/campaigns/question-editor";
import { renderOpening } from "@/lib/leads/intake";
import { useOrg } from "@/lib/org-context";
import type { ScreeningAnswers } from "@/lib/screening/core";
import { finalizeSmsBody } from "@/lib/sms/rules";
import { STATUS_LABEL } from "@/lib/status";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/app/campaigns/$campaignId")({ component: CampaignEditorPage });

function CampaignEditorPage() {
  const { org } = useOrg();
  const { campaignId } = Route.useParams();
  const isNew = campaignId === "new";
  const fetchEditor = useServerFn(getCampaignEditor);
  const editor = useQuery({
    queryKey: ["campaign-editor", org.id, campaignId],
    queryFn: () => fetchEditor({ data: { orgId: org.id, campaignId: isNew ? null : campaignId } }),
  });
  if (editor.isPending) return <p className="text-muted-foreground">Loading…</p>;
  if (editor.isError) return <p role="alert" className="text-destructive">{editor.error.message}</p>;
  return <Editor key={`${campaignId}-${editor.dataUpdatedAt}`} initial={editor.data} isNew={isNew} />;
}

type EditorData = Awaited<ReturnType<typeof getCampaignEditor>>;

function Editor({ initial, isNew }: { initial: EditorData; isNew: boolean }) {
  const { org } = useOrg();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const save = useServerFn(saveCampaign);
  const [form, setForm] = useState<CampaignForm>(initial.campaign);
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const ro = !initial.canEdit;

  const set = <K extends keyof CampaignForm>(k: K, v: CampaignForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setDirty(true);
  };
  const setQuestion = (i: number, q: EditorQuestion) => set("questions", form.questions.map((x, j) => (j === i ? q : x)));
  const moveQuestion = (i: number, by: number) => {
    const qs = [...form.questions];
    const [q] = qs.splice(i, 1);
    qs.splice(i + by, 0, q);
    set("questions", qs);
  };

  async function onSave() {
    setSaving(true);
    setProblems([]);
    try {
      const r = await save({ data: { orgId: org.id, campaign: form } });
      if (!r.ok) {
        setProblems(r.problems);
        return;
      }
      setDirty(false);
      toast.success(r.newVersion ? `Saved as version ${r.version}. Conversations already running keep their version.` : "Campaign saved");
      await qc.invalidateQueries({ queryKey: ["campaigns", org.id] });
      if (isNew) navigate({ to: "/app/campaigns/$campaignId", params: { campaignId: r.id } });
      else await qc.invalidateQueries({ queryKey: ["campaign-editor", org.id, r.id] });
    } catch (e) {
      setProblems([errorText(e)]);
    } finally {
      setSaving(false);
    }
  }

  const liveProblems = useMemo(() => editorProblems(form.questions), [form.questions]);

  return (
    <div className="max-w-7xl space-y-5">
      <div>
        <Link to="/app/campaigns" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-4" aria-hidden /> Campaigns
        </Link>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">{isNew ? "New campaign" : form.name || "Campaign"}</h1>
            {!isNew && (
              <p className="mt-1 text-sm text-muted-foreground">
                Script version {initial.version}
                {initial.conversationsOnVersion > 0 && ` · ${initial.conversationsOnVersion} conversation(s) use it, so changing the questions or FAQ saves a new version`}
              </p>
            )}
          </div>
          {!ro && (
            <div className="flex items-center gap-3">
              {dirty && <span className="text-sm text-muted-foreground">Unsaved changes</span>}
              <Button onClick={onSave} disabled={saving}>{saving ? "Saving…" : "Save campaign"}</Button>
            </div>
          )}
        </div>
        {ro && <p className="mt-2 text-sm text-muted-foreground">Read only: only owners and managers can change campaigns.</p>}
      </div>

      {problems.length > 0 && (
        <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
          <p className="font-medium">Not saved. Please fix:</p>
          <ul className="mt-1 list-disc pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}

      <div className="grid gap-5 xl:grid-cols-[1fr_380px]">
        <fieldset disabled={ro} className="min-w-0 space-y-5">
          <Card>
            <CardHeader><CardTitle className="text-base">Basics</CardTitle></CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              <Field id="c-name" label="Campaign name">
                <Input id="c-name" value={form.name} onChange={(e) => { set("name", e.target.value); if (isNew && !dirtyKey(form)) set("key", slug(e.target.value)); }} placeholder="New patient enquiries – website form" />
              </Field>
              <Field id="c-key" label="Key (used by your form or website)" help="Lower-case letters, numbers, - or _. Your lead form sends this as campaign_key.">
                <Input id="c-key" value={form.key} onChange={(e) => set("key", e.target.value)} className="font-mono" />
              </Field>
              <Field id="c-brand" label="Brand name" help={`Every text starts with it, e.g. "${form.brandName || "Acme"}: Hi…"`}>
                <Input id="c-brand" value={form.brandName} onChange={(e) => set("brandName", e.target.value)} />
              </Field>
              <Field id="c-number" label="Sends from">
                <NativeSelect id="c-number" className="w-full" value={form.phoneNumberId ?? ""} onChange={(e) => set("phoneNumberId", e.target.value || null)}>
                  <option value="">No number yet</option>
                  {initial.numbers.map((n) => <option key={n.id} value={n.id} disabled={!n.active}>{n.e164}{n.active ? "" : " (off)"}</option>)}
                </NativeSelect>
              </Field>
              <Field id="c-tone" label="Tone">
                <NativeSelect id="c-tone" className="w-full" value={form.tone} onChange={(e) => set("tone", e.target.value as "friendly" | "professional")}>
                  <option value="friendly">Friendly</option>
                  <option value="professional">Professional</option>
                </NativeSelect>
              </Field>
              <Field id="c-tz" label="Default time zone (optional)" help="Used only when a lead's state, ZIP and area code are all unknown. e.g. America/Chicago">
                <Input id="c-tz" value={form.timezoneDefault} onChange={(e) => set("timezoneDefault", e.target.value)} placeholder="America/New_York" />
              </Field>
              <Field id="c-booking" label="Booking link (optional)" help="Sent to leads who qualify. Calendly, Cal.com or your own page. Leave empty to say a person will call.">
                <Input id="c-booking" value={form.bookingUrl} onChange={(e) => set("bookingUrl", e.target.value)} placeholder="https://" />
              </Field>
              <div className="flex items-end">
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input type="checkbox" checked={form.active} onChange={(e) => set("active", e.target.checked)} className="size-4" />
                  Campaign is on (new leads get texted)
                </label>
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input type="checkbox" checked={form.formEnabled} onChange={(e) => set("formEnabled", e.target.checked)} className="size-4" />
                  Public lead form page (anyone with the link can send a lead)
                </label>
                {form.formEnabled && form.key && (
                  <p className="text-xs text-muted-foreground">
                    {initial.campaign.formEnabled && initial.campaign.key === form.key ? "Link: " : "After saving, the link will be: "}
                    <a className="font-mono text-primary underline-offset-4 hover:underline" href={`/f/${form.key}`} target="_blank" rel="noreferrer">
                      /f/{form.key}
                    </a>
                  </p>
                )}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Questions</CardTitle>
              <CardDescription>Asked one at a time, in this order. Code, not the AI, decides who qualifies from the answers.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {form.questions.length === 0 && <p className="text-sm text-muted-foreground">No questions yet.</p>}
              {form.questions.map((q, i) => (
                <QuestionCard
                  key={i}
                  index={i}
                  q={q}
                  total={form.questions.length}
                  taken={form.questions.filter((_, j) => j !== i).map((x) => x.id)}
                  onChange={(nq) => setQuestion(i, nq)}
                  onMove={(by) => moveQuestion(i, by)}
                  onRemove={() => set("questions", form.questions.filter((_, j) => j !== i))}
                />
              ))}
              {liveProblems.length > 0 && <ul className="list-disc pl-5 text-sm text-amber-900">{liveProblems.map((p) => <li key={p}>{p}</li>)}</ul>}
              {!ro && (
                <div className="flex flex-wrap gap-2">
                  {EDITOR_TYPES.map((t) => (
                    <Button key={t} type="button" variant="outline" size="sm" onClick={() => set("questions", [...form.questions, blankQuestion(t, form.questions.map((x) => x.id))])}>
                      <Plus aria-hidden /> {TYPE_LABEL[t]}
                    </Button>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">FAQ</CardTitle>
              <CardDescription>The only facts the AI may tell a lead. Anything else (pay, medical questions) goes to a person.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {form.faq.map((f, i) => (
                <div key={i} className="grid gap-2 rounded-md border p-3 sm:grid-cols-[1fr_1.5fr_auto]">
                  <Field id={`faq-q-${i}`} label={`Question ${i + 1}`}>
                    <Input id={`faq-q-${i}`} value={f.q} onChange={(e) => set("faq", form.faq.map((x, j) => (j === i ? { ...x, q: e.target.value } : x)))} />
                  </Field>
                  <Field id={`faq-a-${i}`} label="Answer">
                    <Textarea id={`faq-a-${i}`} rows={2} value={f.a} onChange={(e) => set("faq", form.faq.map((x, j) => (j === i ? { ...x, a: e.target.value } : x)))} />
                  </Field>
                  {!ro && (
                    <Button type="button" variant="ghost" size="icon" className="self-end" aria-label={`Remove FAQ ${i + 1}`} onClick={() => set("faq", form.faq.filter((_, j) => j !== i))}>
                      <Trash2 aria-hidden />
                    </Button>
                  )}
                </div>
              ))}
              {!ro && <Button type="button" variant="outline" size="sm" onClick={() => set("faq", [...form.faq, { q: "", a: "" }])}><Plus aria-hidden /> Add FAQ</Button>}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Texts</CardTitle>
              <CardDescription>
                Use {"{first_name}"} and {"{booking_url}"}. The brand name is added at the start, and "Reply STOP to opt out." to the opening text. 320 characters at most once sent.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <TextField id="t-open" label="Opening text (sent within a minute of a new lead)" value={form.openingText} onChange={(v) => set("openingText", v)} brand={form.brandName} booking={form.bookingUrl} stopLine />
              <TextField id="t-pass" label="Qualified text" value={form.passText} onChange={(v) => set("passText", v)} brand={form.brandName} booking={form.bookingUrl} />
              <TextField id="t-fail" label="Not-a-fit text" value={form.failText} onChange={(v) => set("failText", v)} brand={form.brandName} booking={form.bookingUrl} />
              <TextField id="t-n1" label="Nudge after 2 hours without a reply" value={form.nudge1Text} onChange={(v) => set("nudge1Text", v)} brand={form.brandName} booking={form.bookingUrl} />
              <TextField id="t-n2" label="Last nudge after 24 hours" value={form.nudge2Text} onChange={(v) => set("nudge2Text", v)} brand={form.brandName} booking={form.bookingUrl} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Hand-off</CardTitle>
              <CardDescription>Who is notified when a lead qualifies or needs a person. Nobody ticked = everyone who can take over.</CardDescription>
            </CardHeader>
            <CardContent>
              <fieldset className="grid gap-2 sm:grid-cols-2">
                <legend className="sr-only">Hand-off people</legend>
                {initial.members.map((m) => (
                  <label key={m.userId} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="size-4"
                      checked={form.handoffAgentIds.includes(m.userId)}
                      onChange={(e) => set("handoffAgentIds", e.target.checked ? [...form.handoffAgentIds, m.userId] : form.handoffAgentIds.filter((x) => x !== m.userId))}
                    />
                    {m.email} <span className="text-muted-foreground">({m.role})</span>
                  </label>
                ))}
              </fieldset>
            </CardContent>
          </Card>
        </fieldset>

        <div className="xl:sticky xl:top-4 xl:self-start">
          {initial.canEdit ? <TestPanel form={form} /> : null}
        </div>
      </div>
    </div>
  );
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
const dirtyKey = (f: CampaignForm) => f.key !== "" && f.key !== slug(f.name);

function Field({ id, label, help, children }: { id: string; label: string; help?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
    </div>
  );
}

function TextField(props: { id: string; label: string; value: string; onChange: (v: string) => void; brand: string; booking: string; stopLine?: boolean }) {
  const sample = props.value.replace(/\{\s*first_name\s*\}/gi, "Alexandra").replace(/\{\s*booking_url\s*\}/gi, props.booking || "");
  const n = props.value ? finalizeSmsBody(sample, props.brand || "Brand", { stopLine: !!props.stopLine }).length : 0;
  return (
    <div className="space-y-1">
      <Label htmlFor={props.id}>{props.label}</Label>
      <Textarea id={props.id} rows={2} value={props.value} onChange={(e) => props.onChange(e.target.value)} aria-describedby={`${props.id}-n`} />
      <p id={`${props.id}-n`} className={cn("text-xs", n > 320 ? "text-destructive" : "text-muted-foreground")}>{n}/320 characters once sent</p>
    </div>
  );
}

function QuestionCard(props: {
  index: number;
  q: EditorQuestion;
  total: number;
  taken: string[];
  onChange: (q: EditorQuestion) => void;
  onMove: (by: number) => void;
  onRemove: () => void;
}) {
  const { q, index: i } = props;
  const p = `q${i}`;
  const up = (patch: Partial<EditorQuestion>) => props.onChange({ ...q, ...patch });
  return (
    <div className="space-y-3 rounded-lg border p-4" role="group" aria-label={`Question ${i + 1}`}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">Question {i + 1} · {TYPE_LABEL[q.type]}</p>
        <div className="flex gap-1">
          <Button type="button" variant="ghost" size="icon" aria-label={`Move question ${i + 1} up`} disabled={i === 0} onClick={() => props.onMove(-1)}><ArrowUp aria-hidden /></Button>
          <Button type="button" variant="ghost" size="icon" aria-label={`Move question ${i + 1} down`} disabled={i === props.total - 1} onClick={() => props.onMove(1)}><ArrowDown aria-hidden /></Button>
          <Button type="button" variant="ghost" size="icon" aria-label={`Remove question ${i + 1}`} onClick={props.onRemove}><Trash2 aria-hidden /></Button>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
        <Field id={`${p}-prompt`} label="Wording">
          <Input
            id={`${p}-prompt`}
            value={q.prompt}
            onChange={(e) => up({ prompt: e.target.value })}
            onBlur={() => { if (/^question_\d+(_\d+)?$/.test(q.id) && q.prompt.trim()) up({ id: suggestId(q.prompt, props.taken) }); }}
            placeholder="Are you a new or an existing customer?"
          />
        </Field>
        <Field id={`${p}-type`} label="Type">
          <NativeSelect id={`${p}-type`} className="w-full" value={q.type} onChange={(e) => up({ ...blankQuestion(e.target.value as EditorType, props.taken), id: q.id, prompt: q.prompt })}>
            {EDITOR_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
          </NativeSelect>
        </Field>
      </div>
      <Field id={`${p}-id`} label="Answer id" help="How the answer is stored. Fixed once leads have answered.">
        <Input id={`${p}-id`} value={q.id} onChange={(e) => up({ id: e.target.value })} className="max-w-xs font-mono" />
      </Field>
      {q.type === "yes_no" && (
        <Field id={`${p}-dq`} label="Not a fit if they answer">
          <NativeSelect id={`${p}-dq`} className="w-48" value={q.disqualifyOn ?? ""} onChange={(e) => up({ disqualifyOn: (e.target.value || null) as "yes" | "no" | null })}>
            <option value="">Either answer is fine</option>
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </NativeSelect>
        </Field>
      )}
      {(q.type === "choice" || q.type === "multi_choice") && (
        <div className="space-y-2">
          <p className="text-sm font-medium">Choices</p>
          {q.options.map((o, j) => (
            <div key={j} className="flex flex-wrap items-center gap-2">
              <Input aria-label={`Choice ${j + 1} wording`} className="w-48" value={o.label} onChange={(e) => up({ options: q.options.map((x, k) => (k === j ? { ...x, label: e.target.value, value: x.value || slug(e.target.value).replace(/-/g, "_") } : x)) })} />
              <Input aria-label={`Choice ${j + 1} value`} className="w-32 font-mono" value={o.value} onChange={(e) => up({ options: q.options.map((x, k) => (k === j ? { ...x, value: e.target.value } : x)) })} />
              <label className="flex items-center gap-1 text-sm">
                <input type="checkbox" className="size-4" checked={o.disqualifies} onChange={(e) => up({ options: q.options.map((x, k) => (k === j ? { ...x, disqualifies: e.target.checked } : x)) })} />
                Not a fit
              </label>
              <Button type="button" variant="ghost" size="icon" aria-label={`Remove choice ${j + 1}`} onClick={() => up({ options: q.options.filter((_, k) => k !== j) })}><Trash2 aria-hidden /></Button>
            </div>
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => up({ options: [...q.options, { value: `option_${q.options.length + 1}`, label: "", disqualifies: false }] })}><Plus aria-hidden /> Add choice</Button>
        </div>
      )}
      {q.type === "number" && (
        <div className="flex flex-wrap gap-3">
          <Field id={`${p}-min`} label="Lowest allowed">
            <Input id={`${p}-min`} type="number" className="w-28" value={q.min ?? ""} onChange={(e) => up({ min: e.target.value === "" ? null : Number(e.target.value) })} />
          </Field>
          <Field id={`${p}-max`} label="Highest allowed">
            <Input id={`${p}-max`} type="number" className="w-28" value={q.max ?? ""} onChange={(e) => up({ max: e.target.value === "" ? null : Number(e.target.value) })} />
          </Field>
          <Field id={`${p}-unit`} label="Unit (optional)">
            <Input id={`${p}-unit`} className="w-28" value={q.unit ?? ""} onChange={(e) => up({ unit: e.target.value || null })} placeholder="years" />
          </Field>
        </div>
      )}
    </div>
  );
}

// ── Test conversation (FR-S3) ───────────────────────────────────────────────

type Bubble = { direction: "in" | "out"; body: string; note?: string };

function TestPanel({ form }: { form: CampaignForm }) {
  const { org } = useOrg();
  const run = useServerFn(testTurn);
  const opening = renderOpening(form.openingText, "Alex", form.brandName || "Your brand");
  const [bubbles, setBubbles] = useState<Bubble[]>([{ direction: "out", body: opening }]);
  const [answers, setAnswers] = useState<ScreeningAnswers>({});
  const [status, setStatus] = useState<string>("active");
  const [last, setLast] = useState<TestTurnResult | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  // A changed opening text restarts the test.
  useEffect(() => {
    setBubbles([{ direction: "out", body: opening }]);
    setAnswers({});
    setStatus("active");
    setLast(null);
  }, [opening]);

  const reset = () => { setBubbles([{ direction: "out", body: opening }]); setAnswers({}); setStatus("active"); setLast(null); };

  async function send() {
    const said = text.trim();
    if (!said) return;
    const history = [...bubbles.map((b) => ({ direction: b.direction, body: b.body })), { direction: "in" as const, body: said }];
    setBubbles((b) => [...b, { direction: "in", body: said }]);
    setText("");
    setBusy(true);
    try {
      const r = await run({ data: { orgId: org.id, campaign: form, answers, history } });
      setLast(r);
      if (r.kind === "needs_human") {
        setStatus("needs_human");
        setBubbles((b) => [...b, { direction: "out", body: "(nothing sent)", note: `Goes to a person: ${r.why}` }]);
        return;
      }
      setAnswers(r.answers);
      setStatus(r.status);
      if (r.texts.length === 0) setBubbles((b) => [...b, { direction: "out", body: "(nothing sent)", note: r.rejected ? `AI reply dropped: ${r.rejected}` : undefined }]);
      else setBubbles((b) => [...b, ...r.texts.map((t) => ({ direction: "out" as const, body: t }))]);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const closed = status !== "active";
  return (
    <Card aria-labelledby="test-title">
      <CardHeader className="pb-3">
        <CardTitle id="test-title" className="text-base">Test conversation</CardTitle>
        <CardDescription>Type as the lead. Uses the questions and texts on screen, saved or not. Nothing is sent or stored; the AI call is real.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="mx-auto w-full max-w-[320px] rounded-[2rem] border-4 border-foreground/80 bg-background p-3 shadow-sm">
          <ol aria-label="Test thread" aria-live="polite" className="h-[360px] space-y-2 overflow-y-auto pr-1">
            {bubbles.map((b, i) => (
              <li key={i} className={cn("flex flex-col", b.direction === "in" ? "items-end" : "items-start")}>
                <div className={cn("max-w-[90%] whitespace-pre-wrap rounded-2xl px-3 py-1.5 text-sm", b.direction === "in" ? "bg-primary text-primary-foreground" : "bg-muted")}>{b.body}</div>
                {b.note && <p className="mt-0.5 max-w-[90%] text-xs text-amber-900">{b.note}</p>}
              </li>
            ))}
            {busy && <li className="text-xs text-muted-foreground">AI is thinking…</li>}
          </ol>
          <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); void send(); }}>
            <Input aria-label="Your reply as the lead" value={text} onChange={(e) => setText(e.target.value)} disabled={busy || closed} placeholder={closed ? "Conversation finished" : "Reply as the lead"} />
            <Button type="submit" size="sm" disabled={busy || closed || !text.trim()}>Send</Button>
          </form>
        </div>
        <div className="space-y-1 text-sm" aria-live="polite">
          <p>Status: <strong>{STATUS_LABEL[status] ?? status}</strong>{last?.kind === "planned" && last.verdict ? ` · result ${last.verdict}` : ""}</p>
          {last?.kind === "planned" && last.nextQuestion && !closed && <p className="text-muted-foreground">Next question: {last.nextQuestion}</p>}
          <div>
            <p className="font-medium">Answers recorded</p>
            {Object.keys(answers).length === 0 ? <p className="text-muted-foreground">None yet</p> : (
              <ul className="font-mono text-xs">{Object.entries(answers).map(([k, v]) => <li key={k}>{k}: {JSON.stringify(v)}</li>)}</ul>
            )}
            {last?.kind === "planned" && last.dropped.length > 0 && <p className="text-xs text-amber-900">Dropped (didn't fit the question): {last.dropped.join(", ")}</p>}
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={reset}>Start over</Button>
      </CardContent>
    </Card>
  );
}
