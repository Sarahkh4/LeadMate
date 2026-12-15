import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { errorText } from "@/lib/error-text";
import { MAX_SMS_CHARS } from "@/lib/convo/reply-contract";
import { addNote, assignConversation, getConversation, handBack, markOutcome, OUTCOMES, sendAgentText, takeOver, type ConversationView } from "@/lib/inbox.functions";
import { useOrg } from "@/lib/org-context";
import { DELIVERY_LABEL, formatWhen, STATUS_LABEL } from "@/lib/status";
import { finalizeSmsBody } from "@/lib/sms/rules";
import { useOrgRealtime } from "@/lib/use-realtime";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/app/conversations/$conversationId")({ component: ConversationPage });

function ConversationPage() {
  const { org } = useOrg();
  const { conversationId } = Route.useParams();
  const qc = useQueryClient();
  const fetchConv = useServerFn(getConversation);
  const key = ["conversation", conversationId];
  const conv = useQuery({ queryKey: key, queryFn: () => fetchConv({ data: { orgId: org.id, conversationId } }) });
  useOrgRealtime(org.id, () => qc.invalidateQueries({ queryKey: key }));

  if (conv.isPending) return <p className="text-muted-foreground">Loading…</p>;
  if (conv.isError) return <p role="alert" className="text-destructive">{conv.error.message}</p>;
  const c = conv.data;
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  return (
    <div className="max-w-6xl space-y-5">
      <div>
        <Link to="/app/inbox" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-4" aria-hidden /> Inbox
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold">{c.lead.name}</h1>
          <span className="font-mono text-sm text-muted-foreground" aria-label="Phone">{c.lead.phone}</span>
          <StatusBadge status={c.status} />
          {c.aiPaused && <span className="rounded-full border px-2 py-0.5 text-xs">Taken over by {c.assignedEmail ?? "a person"}</span>}
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {c.campaign.name} · script version {c.campaignVersion} · started {formatWhen(c.createdAt)}
        </p>
      </div>

      {c.status === "needs_human" && c.needsHumanReason && (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <strong>Needs a person:</strong> {c.needsHumanReason}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[1fr_340px]">
        <div className="space-y-5">
          <Thread c={c} />
          {c.canAct && <Composer c={c} onSent={refresh} />}
        </div>
        <div className="space-y-5">
          {c.canAct && <Actions c={c} onDone={refresh} />}
          <Answers c={c} />
          {c.summary && (
            <Card>
              <CardHeader className="pb-2"><CardTitle className="text-base">AI summary</CardTitle></CardHeader>
              <CardContent className="text-sm">{c.summary}</CardContent>
            </Card>
          )}
          <Consent c={c} />
          <Notes c={c} onAdded={refresh} />
        </div>
      </div>
    </div>
  );
}

function Thread({ c }: { c: ConversationView }) {
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-base">Texts</CardTitle></CardHeader>
      <CardContent>
        <ol aria-label="Text thread" className="space-y-3">
          {c.messages.map((m) => {
            const mine = m.direction === "out";
            const who = !mine ? "Lead" : m.author === "agent" ? (m.authorEmail ?? "Agent") : m.author === "ai" ? "AI" : "Automatic";
            return (
              <li key={m.id} className={cn("flex flex-col", mine ? "items-end" : "items-start")}>
                <div className={cn("max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-sm", mine ? "bg-primary text-primary-foreground" : "bg-muted text-foreground")}>{m.body}</div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {who} · {formatWhen(m.sentAt ?? m.createdAt)}
                  {mine && <> · <span>{DELIVERY_LABEL[m.status] ?? m.status}</span></>}
                </div>
              </li>
            );
          })}
        </ol>
      </CardContent>
    </Card>
  );
}

function Composer({ c, onSent }: { c: ConversationView; onSent: () => void }) {
  const { org } = useOrg();
  const send = useServerFn(sendAgentText);
  const [text, setText] = useState("");
  const [override, setOverride] = useState(false);
  const mutation = useMutation({
    mutationFn: () => send({ data: { orgId: org.id, conversationId: c.id, body: text, quietOverride: override } }),
    onSuccess: () => { setText(""); setOverride(false); toast.success(c.leadInWindowNow || override ? "Text queued to send" : "Queued: it goes at 9am the lead's time"); onSent(); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (c.status === "opted_out") return <p className="text-sm text-muted-foreground">This lead opted out. No more texts can be sent.</p>;
  if (!c.aiPaused) return <p className="text-sm text-muted-foreground">Take over the conversation to text the lead yourself. The AI stops replying until you hand it back.</p>;
  const finished = finalizeSmsBody(text || " ", c.campaign.brandName, { stopLine: !c.agentHasTexted });
  const length = text ? finished.length : 0;
  return (
    <Card>
      <CardContent className="space-y-3 pt-6">
        <Label htmlFor="reply">Your text to {c.lead.name}</Label>
        <Textarea id="reply" value={text} onChange={(e) => setText(e.target.value)} rows={3} aria-describedby="reply-help" />
        <p id="reply-help" className={cn("text-xs", length > MAX_SMS_CHARS ? "text-destructive" : "text-muted-foreground")}>
          {length}/{MAX_SMS_CHARS} characters as sent. "{c.campaign.brandName}:" is added at the start{!c.agentHasTexted ? ", and \"Reply STOP to opt out.\" on your first text" : ""}.
        </p>
        {!c.leadInWindowNow && (
          <div role="note" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            It's outside 9am-8pm for this lead, so your text waits until 9am their time.
            {c.canOverrideQuietHours && (
              <label className="mt-2 flex items-start gap-2">
                <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} className="mt-0.5" />
                <span>Send now anyway. Only do this if the lead asked you to text at this hour.</span>
              </label>
            )}
          </div>
        )}
        <Button onClick={() => mutation.mutate()} disabled={!text.trim() || length > MAX_SMS_CHARS || mutation.isPending}>
          {mutation.isPending ? "Sending…" : "Send text"}
        </Button>
      </CardContent>
    </Card>
  );
}

function Actions({ c, onDone }: { c: ConversationView; onDone: () => void }) {
  const { org } = useOrg();
  const fnTake = useServerFn(takeOver);
  const fnBack = useServerFn(handBack);
  const fnAssign = useServerFn(assignConversation);
  const fnOutcome = useServerFn(markOutcome);
  const [outcome, setOutcome] = useState<(typeof OUTCOMES)[number]>("qualified");
  const run = (fn: () => Promise<unknown>, done: string) =>
    fn().then(() => { toast.success(done); onDone(); }).catch((e: Error) => toast.error(errorText(e)));
  const base = { orgId: org.id, conversationId: c.id };
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-base">Actions</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {c.aiPaused ? (
          <Button variant="outline" className="w-full" onClick={() => run(() => fnBack({ data: base }), "Handed back to the AI")}>Hand back to AI</Button>
        ) : (
          <Button className="w-full" disabled={c.status === "opted_out"} onClick={() => run(() => fnTake({ data: base }), "You've taken over. The AI is paused.")}>Take over</Button>
        )}
        <div className="space-y-1">
          <Label htmlFor="assign">Assigned to</Label>
          <NativeSelect id="assign" className="w-full" value={c.assignedTo ?? ""} onChange={(e) => run(() => fnAssign({ data: { ...base, assignTo: e.target.value || null } }), "Assignment updated")}>
            <option value="">Nobody</option>
            {c.members.map((m) => <option key={m.userId} value={m.userId}>{m.userId === c.me.userId ? `${m.email} (me)` : m.email}</option>)}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="outcome">Mark outcome</Label>
          <div className="flex gap-2">
            <NativeSelect id="outcome" className="flex-1" value={outcome} onChange={(e) => setOutcome(e.target.value as (typeof OUTCOMES)[number])} disabled={c.status === "opted_out"}>
              {OUTCOMES.map((o) => <option key={o} value={o}>{STATUS_LABEL[o]}</option>)}
            </NativeSelect>
            <Button variant="outline" disabled={c.status === "opted_out"} onClick={() => run(() => fnOutcome({ data: { ...base, outcome } }), "Outcome saved")}>Save</Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function Answers({ c }: { c: ConversationView }) {
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-base">Answers</CardTitle></CardHeader>
      <CardContent>
        {c.questions.length === 0 ? (
          <p className="text-sm text-muted-foreground">This campaign has no questions.</p>
        ) : (
          <dl className="space-y-2 text-sm">
            {c.questions.map((q) => {
              const a = c.answers[q.id];
              const shown = a === undefined || a === null ? "—" : a === true ? "Yes" : a === false ? "No" : Array.isArray(a) ? a.join(", ") : String(a);
              return (
                <div key={q.id}>
                  <dt className="text-muted-foreground">{q.prompt}</dt>
                  <dd className="font-medium">{shown}</dd>
                </div>
              );
            })}
          </dl>
        )}
        {c.verdict && <p className="mt-3 text-sm">Result: <strong>{c.verdict === "pass" ? "Qualified" : c.verdict === "fail" ? "Not a fit" : "Needs review"}</strong></p>}
      </CardContent>
    </Card>
  );
}

function Consent({ c }: { c: ConversationView }) {
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-base">Consent record</CardTitle></CardHeader>
      <CardContent className="space-y-1 text-sm">
        <p className="rounded bg-muted p-2 text-xs">"{c.lead.consentText}"</p>
        <p className="text-muted-foreground">Given {new Date(c.lead.consentAt).toLocaleString()}</p>
        {c.lead.consentUrl && <p className="break-all text-muted-foreground">On {c.lead.consentUrl}</p>}
        <p className="text-muted-foreground">
          {[c.lead.state, c.lead.zip, c.lead.tz].filter(Boolean).join(" · ")}
          {c.lead.source ? ` · from ${c.lead.source}` : ""}
        </p>
      </CardContent>
    </Card>
  );
}

function Notes({ c, onAdded }: { c: ConversationView; onAdded: () => void }) {
  const { org } = useOrg();
  const fnNote = useServerFn(addNote);
  const [text, setText] = useState("");
  const mutation = useMutation({
    mutationFn: () => fnNote({ data: { orgId: org.id, conversationId: c.id, body: text } }),
    onSuccess: () => { setText(""); toast.success("Note added"); onAdded(); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-base">Notes (staff only)</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        {c.notes.length === 0 ? <p className="text-sm text-muted-foreground">No notes yet.</p> : (
          <ul className="space-y-2 text-sm" aria-label="Notes">
            {c.notes.map((n) => (
              <li key={n.id} className="rounded border p-2">
                <p className="whitespace-pre-wrap">{n.body}</p>
                <p className="mt-1 text-xs text-muted-foreground">{n.authorEmail ?? "?"} · {formatWhen(n.createdAt)}</p>
              </li>
            ))}
          </ul>
        )}
        {c.canAct && (
          <div className="space-y-2">
            <Label htmlFor="note">Add a note</Label>
            <Textarea id="note" rows={2} value={text} onChange={(e) => setText(e.target.value)} />
            <Button size="sm" variant="outline" disabled={!text.trim() || mutation.isPending} onClick={() => mutation.mutate()}>Add note</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
