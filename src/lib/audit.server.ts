import { waitUntil } from "@vercel/functions";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * FR-C5: who did what, before and after. Never throws: a failed audit write is
 * logged loudly but must not undo the action it describes.
 */
export async function logAudit(entry: {
  orgId: string;
  actorId: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
}): Promise<void> {
  const { error } = await supabaseAdmin.from("audit_log").insert({
    org_id: entry.orgId,
    actor_id: entry.actorId,
    action: entry.action,
    entity: entry.entity,
    entity_id: entry.entityId ?? null,
    before: entry.before ?? null,
    after: entry.after ?? null,
  });
  if (error) console.error(`[audit] failed to log ${entry.action}`, error.message);
}

/** logAudit, finished after the response is sent (public endpoints where every millisecond counts). */
export function logAuditLater(entry: Parameters<typeof logAudit>[0]): void {
  waitUntil(logAudit(entry));
}
