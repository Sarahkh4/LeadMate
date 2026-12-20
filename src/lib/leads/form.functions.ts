/**
 * The public lead form (/f/<campaign key>): no sign-in and no API key in the
 * browser. The server finds the campaign by its key (only campaigns with
 * their form switched on), then hands the lead to the SAME intake as
 * POST /api/public/leads: leadInputSchema → intakeLead (decideIntake + SQL).
 */
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { createHash } from "node:crypto";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { ScreenerQuestion } from "@/lib/screeners/types";
import { leadInputSchema } from "./intake";
import { intakeLead, loadIntakeCampaign, sendOpeningSoon } from "./intake.server";
import {
  BAD_PHONE_MESSAGE, clientIp, formConsentText, formFieldErrors, formRateWindow, FORM_SUBMISSIONS_PER_IP,
  NO_CONSENT_MESSAGE, ZIP_RE, type FormResult,
} from "./form";

/** The question whose choices fill the form's "service" list, if a campaign has one. */
const SERVICE_QUESTION_ID = "service";

type FormCampaign = { id: string; org_id: string; key: string; brand_name: string; active: boolean; current_version: number };

async function formCampaign(key: string): Promise<FormCampaign | null> {
  const { data, error } = await supabaseAdmin
    .from("campaigns")
    .select("id, org_id, key, brand_name, active, current_version")
    .eq("key", key.trim().toLowerCase())
    .eq("form_enabled", true)
    .maybeSingle();
  if (error) throw new Error(`form campaign lookup failed: ${error.message}`);
  return data;
}

async function serviceOptions(c: FormCampaign): Promise<Array<{ value: string; label: string }> | null> {
  const { data } = await supabaseAdmin.from("campaign_versions").select("questions").eq("campaign_id", c.id).eq("version", c.current_version).maybeSingle();
  const q = ((data?.questions ?? []) as ScreenerQuestion[]).find((x) => x.id === SERVICE_QUESTION_ID);
  return q && q.type === "single" ? q.options.map((o) => ({ value: o.value, label: o.label })) : null;
}

export type PublicForm =
  | { found: false }
  | { found: true; key: string; brandName: string; accepting: boolean; consentText: string; services: Array<{ value: string; label: string }> | null };

export const getPublicForm = createServerFn({ method: "GET" })
  .validator(z.object({ key: z.string().trim().max(64) }))
  .handler(async ({ data }): Promise<PublicForm> => {
    const c = await formCampaign(data.key);
    if (!c) return { found: false };
    return {
      found: true,
      key: c.key,
      brandName: c.brand_name,
      accepting: c.active,
      consentText: formConsentText(c.brand_name),
      services: await serviceOptions(c),
    };
  });

// Loose limits only: the real checks are leadInputSchema's, below.
const s = (max: number) => z.string().max(max).optional().default("");
const submitSchema = z.object({
  key: z.string().trim().max(64),
  firstName: s(200), lastName: s(200), phone: s(100), email: s(400), zip: s(40), service: s(200),
  consent: z.boolean(),
  /** The honeypot: hidden from people, so only a bot fills it in. */
  website: s(400),
});

/** Counts this submission against the visitor's IP. Fails open: a lost lead costs more than a missed throttle. */
async function overFormRate(now: Date): Promise<boolean> {
  const ip = clientIp(getRequest().headers);
  const ipHash = createHash("sha256").update(`leadmate-form:${ip}`).digest("hex");
  const { data, error } = await supabaseAdmin.rpc("bump_form_rate", { p_ip_hash: ipHash, p_window: formRateWindow(now).toISOString() });
  if (error) {
    console.error("[form] rate counter unavailable, failing open:", error.message);
    return false;
  }
  return typeof data === "number" && data > FORM_SUBMISSIONS_PER_IP;
}

export const submitLeadForm = createServerFn({ method: "POST" })
  .validator(submitSchema)
  .handler(async ({ data }): Promise<FormResult> => {
    const now = new Date();
    try {
      if (await overFormRate(now)) {
        return { kind: "error", message: "Too many tries from this device. Please wait 10 minutes and try again, or call us." };
      }
      if (data.website.trim()) {
        // A bot: say "thanks" so it moves on, and keep nothing.
        console.info("[form] honeypot filled; ignored");
        return { kind: "queued", firstName: data.firstName.trim(), heldForQuietHours: false };
      }

      const c = await formCampaign(data.key);
      if (!c) return { kind: "error", message: "This form could not be found." };
      if (!c.active) return { kind: "error", message: "This form isn't taking enquiries right now. Please call us instead." };

      const consentText = formConsentText(c.brand_name);
      const request = getRequest();
      const input = {
        campaign_key: c.key,
        first_name: data.firstName,
        last_name: data.lastName,
        phone: data.phone,
        email: data.email,
        zip: data.zip,
        consent_text: consentText,
        consent_at: now.toISOString(),
        consent_url: `${new URL(request.url).origin}/f/${c.key}`,
        source: "Website form",
        custom: data.service.trim() ? { service_interest: data.service.trim() } : {},
      };
      const parsed = leadInputSchema.safeParse(input);
      const fields = parsed.success ? {} : formFieldErrors(parsed.error);
      if (!data.phone.trim()) fields.phone = "Please enter your mobile number.";
      if (!ZIP_RE.test(data.zip.trim())) fields.zip = "Please enter your 5-digit ZIP code.";
      if (!data.consent) fields.consent = NO_CONSENT_MESSAGE;
      if (!parsed.success || Object.keys(fields).length) return { kind: "invalid", fields };

      const r = await intakeLead(c.org_id, parsed.data, await loadIntakeCampaign(c.org_id, c.key), now);
      if (r.http === 400) return { kind: "invalid", fields: { phone: BAD_PHONE_MESSAGE } };
      if (r.http === 404) return { kind: "error", message: "This form could not be found." };
      if (r.status === "duplicate") return { kind: "duplicate" };
      if (r.status === "refused") {
        return {
          kind: "error",
          message: r.reason === "number is opted out"
            ? "This number has asked not to receive our texts. Text START to us to opt back in, or call us."
            : "Sorry, we couldn't accept your details. Please call us instead.",
        };
      }

      // The form already asked which service: the AI won't ask again.
      const services = await serviceOptions(c);
      const picked = data.service.trim();
      if (services?.some((o) => o.value === picked)) {
        await supabaseAdmin.from("conversations").update({ answers: { [SERVICE_QUESTION_ID]: picked } }).eq("id", r.conversationId).eq("turn_version", 0);
      }
      sendOpeningSoon(r, "form");
      return { kind: "queued", firstName: parsed.data.first_name, heldForQuietHours: r.heldForQuietHours };
    } catch (err) {
      console.error("[form] submit failed:", (err as Error).message);
      return { kind: "error", message: "Something went wrong saving your details. Please try again in a minute." };
    }
  });
