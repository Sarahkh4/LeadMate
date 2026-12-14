import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { isRole, type Role } from "./roles";

export type MyOrg = { id: string; name: string; role: Role };
export type Me = { userId: string; email: string | null; orgs: MyOrg[] };

/** The signed-in user and the orgs they belong to. Read AS the user, so RLS applies. */
export const getMe = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<Me> => {
    const { data, error } = await context.supabase
      .from("members")
      .select("role, orgs(id, name)")
      .eq("user_id", context.userId)
      .order("created_at");
    if (error) throw new Error("Could not load your organisations.");
    const orgs: MyOrg[] = [];
    for (const row of (data ?? []) as unknown as { role: string; orgs: { id: string; name: string } | null }[]) {
      if (row.orgs && isRole(row.role)) orgs.push({ id: row.orgs.id, name: row.orgs.name, role: row.role });
    }
    return { userId: context.userId, email: context.email, orgs };
  });

/** Makes a new org; the caller becomes its owner (create_org in the migration). */
export const createOrg = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ name: z.string().trim().min(2, "Use at least 2 characters.").max(120) }))
  .handler(async ({ context, data }) => {
    const { data: id, error } = await context.supabase.rpc("create_org", { _name: data.name });
    if (error) throw new Error("Could not create the organisation.");
    return { id: id as string };
  });
