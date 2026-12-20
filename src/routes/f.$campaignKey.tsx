import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { CheckCircle2, Info } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import type { FormFields, FormResult } from "@/lib/leads/form";
import { getPublicForm, submitLeadForm, type PublicForm } from "@/lib/leads/form.functions";

/** The public lead form a clinic links to or embeds: /f/<campaign key>. No sign-in. */
export const Route = createFileRoute("/f/$campaignKey")({
  loader: ({ params }) => getPublicForm({ data: { key: params.campaignKey } }),
  head: ({ loaderData }) => ({
    meta: [
      { title: loaderData?.found ? `Contact ${loaderData.brandName}` : "Form not found" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: FormPage,
});

function Shell({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-screen items-start justify-center bg-muted/30 px-4 py-8 sm:items-center">
      <div className="w-full max-w-md">{children}</div>
    </main>
  );
}

function FormPage() {
  const form = Route.useLoaderData() as PublicForm;
  if (!form.found) {
    return (
      <Shell>
        <Card>
          <CardHeader>
            <CardTitle role="heading" aria-level={1}>Form not found</CardTitle>
            <CardDescription>This link may be out of date. Please check it with the business that sent it.</CardDescription>
          </CardHeader>
        </Card>
      </Shell>
    );
  }
  return (
    <Shell>
      <LeadForm form={form} />
    </Shell>
  );
}

const EMPTY = { firstName: "", lastName: "", phone: "", email: "", zip: "", service: "", website: "" };

function LeadForm({ form }: { form: Extract<PublicForm, { found: true }> }) {
  const submit = useServerFn(submitLeadForm);
  const [values, setValues] = useState(EMPTY);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<FormResult | null>(null);
  const set = (k: keyof typeof EMPTY) => (e: { target: { value: string } }) => setValues((v) => ({ ...v, [k]: e.target.value }));
  const fieldErrors: Partial<Record<FormFields, string>> = result?.kind === "invalid" ? result.fields : {};

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      setResult(await submit({ data: { key: form.key, ...values, consent } }));
    } catch {
      setResult({ kind: "error", message: "We couldn't reach the server. Please check your connection and try again." });
    } finally {
      setBusy(false);
    }
  }

  if (result?.kind === "queued" || result?.kind === "duplicate") {
    const duplicate = result.kind === "duplicate";
    return (
      <Card role="status" aria-live="polite">
        <CardHeader className="items-center text-center">
          {duplicate ? <Info className="mb-2 size-10 text-primary" aria-hidden /> : <CheckCircle2 className="mb-2 size-10 text-primary" aria-hidden />}
          <CardTitle role="heading" aria-level={1} className="text-xl">{duplicate ? "We already have your details" : `Thanks${result.kind === "queued" && result.firstName ? `, ${result.firstName}` : ""}!`}</CardTitle>
          <CardDescription className="text-base">
            {duplicate
              ? "We already have your details, we'll text you shortly."
              : result.heldForQuietHours
                ? `${form.brandName} will text you after 9am your time with a few quick questions.`
                : `${form.brandName} will text you in the next minute with a few quick questions.`}
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={1} className="text-xl">Contact {form.brandName}</CardTitle>
        <CardDescription>Leave your details and we'll text you to help with your enquiry.</CardDescription>
      </CardHeader>
      <CardContent>
        {!form.accepting ? (
          <p role="alert" className="text-sm text-muted-foreground">This form isn't taking enquiries right now. Please call us instead.</p>
        ) : (
          <form onSubmit={onSubmit} noValidate className="space-y-4" aria-label={`Contact ${form.brandName}`}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="First name" error={fieldErrors.firstName}>
                {(p) => <Input {...p} autoComplete="given-name" value={values.firstName} onChange={set("firstName")} />}
              </Field>
              <Field label="Last name" error={fieldErrors.lastName}>
                {(p) => <Input {...p} autoComplete="family-name" value={values.lastName} onChange={set("lastName")} />}
              </Field>
            </div>
            <Field label="Mobile phone" hint="US numbers only. We'll text this number." error={fieldErrors.phone}>
              {(p) => <Input {...p} type="tel" inputMode="tel" autoComplete="tel" placeholder="(214) 555-0123" value={values.phone} onChange={set("phone")} />}
            </Field>
            <Field label="Email (optional)" error={fieldErrors.email}>
              {(p) => <Input {...p} type="email" autoComplete="email" value={values.email} onChange={set("email")} />}
            </Field>
            <Field label="ZIP code" error={fieldErrors.zip}>
              {(p) => <Input {...p} inputMode="numeric" autoComplete="postal-code" maxLength={10} className="max-w-40" value={values.zip} onChange={set("zip")} />}
            </Field>
            <Field label="What are you interested in?" error={fieldErrors.service}>
              {(p) =>
                form.services ? (
                  <NativeSelect {...p} className="h-10 w-full" value={values.service} onChange={set("service")}>
                    <option value="">Choose one (optional)</option>
                    {form.services.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </NativeSelect>
                ) : (
                  <Input {...p} maxLength={200} placeholder="Optional" value={values.service} onChange={set("service")} />
                )
              }
            </Field>

            {/* Honeypot: hidden from people and screen readers; only bots fill it in. */}
            <div aria-hidden="true" className="absolute -left-[9999px] h-px w-px overflow-hidden">
              <label htmlFor="website">Website</label>
              <input id="website" name="website" tabIndex={-1} autoComplete="off" value={values.website} onChange={set("website")} />
            </div>

            <div className="space-y-1">
              <div className="flex items-start gap-3 rounded-md border p-3">
                <input
                  id="consent"
                  type="checkbox"
                  className="mt-1 size-4 shrink-0 accent-primary"
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                  aria-invalid={!!fieldErrors.consent}
                  aria-describedby={fieldErrors.consent ? "consent-error" : undefined}
                />
                <label htmlFor="consent" className="text-sm leading-snug text-muted-foreground">{form.consentText}</label>
              </div>
              {fieldErrors.consent && <p id="consent-error" className="text-sm text-destructive">{fieldErrors.consent}</p>}
            </div>

            {result?.kind === "error" && (
              <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">{result.message}</p>
            )}
            {result?.kind === "invalid" && (
              <p role="alert" className="text-sm text-destructive">Please fix the highlighted fields.</p>
            )}
            <Button type="submit" className="h-11 w-full text-base" disabled={busy}>
              {busy ? "Sending…" : "Send"}
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

type FieldProps = { id: string; "aria-invalid": boolean; "aria-describedby"?: string };

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: (p: FieldProps) => ReactNode }) {
  const id = useId();
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children({ id, "aria-invalid": !!error, "aria-describedby": describedBy })}
      {hint && <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>}
      {error && <p id={`${id}-error`} className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
