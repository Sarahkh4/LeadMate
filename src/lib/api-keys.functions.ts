import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { displayPrefix, generateApiKey, hashApiKey } from "./api-keys";
import { logAudit } from "./audit.server";
import { requireCan } from "./authz.server";

export type ApiKeyListRow = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export const listApiKeys = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ orgId: z.string().uuid() }))
  .handler(async ({ context, data }): Promise<ApiKeyListRow[]> => {
    await requireCan(context.userId, data.orgId, "manageApiKeys");
    // Read as the user: RLS shows only this org's keys, and only to its owner.
    const { data: rows, error } = await context.supabase
      .from("api_keys")
      .select("id, name, key_prefix, created_at, last_used_at, revoked_at")
      .eq("org_id", data.orgId)
      .order("created_at", { ascending: false });
    if (error) throw new Error("Could not load API keys.");
    return (rows ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.key_prefix,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      revokedAt: r.revoked_at,
    }));
  });

/** Makes a key and returns it ONCE. Only its hash is stored (FR-U5). */
export const createApiKey = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ orgId: z.string().uuid(), name: z.string().trim().min(1, "Give the key a name.").max(80) }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageApiKeys");
    const raw = generateApiKey();
    const { data: row, error } = await supabaseAdmin
      .from("api_keys")
      .insert({
        org_id: data.orgId,
        name: data.name,
        key_hash: await hashApiKey(raw),
        key_prefix: displayPrefix(raw),
        created_by: context.userId,
      })
      .select("id")
      .single();
    if (error) throw new Error("Could not create the key.");
    await logAudit({
      orgId: data.orgId,
      actorId: context.userId,
      action: "api_key.create",
      entity: "api_keys",
      entityId: row.id,
      after: { name: data.name, prefix: displayPrefix(raw) },
    });
    return { id: row.id as string, key: raw };
  });

export const revokeApiKey = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ orgId: z.string().uuid(), keyId: z.string().uuid() }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageApiKeys");
    const now = new Date().toISOString();
    const { data: row, error } = await supabaseAdmin
      .from("api_keys")
      .update({ revoked_at: now })
      .eq("org_id", data.orgId)
      .eq("id", data.keyId)
      .is("revoked_at", null)
      .select("id, name")
      .maybeSingle();
    if (error) throw new Error("Could not revoke the key.");
    if (!row) return { ok: true }; // already revoked
    await logAudit({
      orgId: data.orgId,
      actorId: context.userId,
      action: "api_key.revoke",
      entity: "api_keys",
      entityId: data.keyId,
      before: { revoked_at: null },
      after: { revoked_at: now },
    });
    return { ok: true };
  });
