import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { logAudit } from "./audit.server";
import { requireCan, requireMember } from "./authz.server";
import { ROLES, type Role } from "./roles";

export type MemberRow = { id: string; userId: string; email: string | null; role: Role; createdAt: string };

export const listMembers = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ orgId: z.string().uuid() }))
  .handler(async ({ context, data }): Promise<MemberRow[]> => {
    await requireMember(context.userId, data.orgId);
    const { data: rows, error } = await context.supabase
      .from("members")
      .select("id, user_id, email, role, created_at")
      .eq("org_id", data.orgId)
      .order("created_at");
    if (error) throw new Error("Could not load the team.");
    return (rows ?? []).map((r) => ({ id: r.id, userId: r.user_id, email: r.email, role: r.role as Role, createdAt: r.created_at }));
  });

/** Finds an auth user by email (small orgs: a page scan is fine). */
async function findUserIdByEmail(email: string): Promise<string | null> {
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error("Could not look up users.");
    const hit = data.users.find((u) => u.email?.toLowerCase() === email);
    if (hit) return hit.id;
    if (data.users.length < 1000) return null;
  }
  return null;
}

/**
 * Owner adds a teammate. A new person gets a login with the temporary password
 * the owner chose (no email is sent: nothing to sign up for or pay for). Someone
 * who already has a login is simply added to this org.
 */
export const addMember = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    z.object({
      orgId: z.string().uuid(),
      email: z.string().trim().toLowerCase().email("Enter a valid email."),
      role: z.enum(ROLES),
      tempPassword: z.string().min(10, "Temporary password: at least 10 characters.").max(72),
    }),
  )
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageTeam");
    let userId = await findUserIdByEmail(data.email);
    let created = false;
    if (!userId) {
      const { data: made, error } = await supabaseAdmin.auth.admin.createUser({
        email: data.email,
        password: data.tempPassword,
        email_confirm: true,
      });
      if (error || !made.user) throw new Error(error?.message ?? "Could not create the login.");
      userId = made.user.id;
      created = true;
    }
    const { data: row, error } = await supabaseAdmin
      .from("members")
      .insert({ org_id: data.orgId, user_id: userId, role: data.role, email: data.email })
      .select("id")
      .single();
    if (error) {
      throw new Error(error.code === "23505" ? "That person is already in this organisation." : "Could not add them.");
    }
    await logAudit({
      orgId: data.orgId,
      actorId: context.userId,
      action: "member.add",
      entity: "members",
      entityId: row.id,
      after: { email: data.email, role: data.role, newLogin: created },
    });
    return { created };
  });

async function ownerCount(orgId: string): Promise<number> {
  const { count } = await supabaseAdmin
    .from("members")
    .select("id", { count: "exact", head: true })
    .eq("org_id", orgId)
    .eq("role", "owner");
  return count ?? 0;
}

async function loadMember(orgId: string, memberId: string) {
  const { data } = await supabaseAdmin
    .from("members")
    .select("id, role, email, user_id")
    .eq("org_id", orgId)
    .eq("id", memberId)
    .maybeSingle();
  if (!data) throw new Error("That team member was not found.");
  return data as { id: string; role: Role; email: string | null; user_id: string };
}

export const changeRole = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ orgId: z.string().uuid(), memberId: z.string().uuid(), role: z.enum(ROLES) }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageTeam");
    const before = await loadMember(data.orgId, data.memberId);
    if (before.role === data.role) return { ok: true };
    if (before.role === "owner" && (await ownerCount(data.orgId)) <= 1) {
      throw new Error("An organisation needs at least one owner. Make someone else owner first.");
    }
    const { error } = await supabaseAdmin.from("members").update({ role: data.role }).eq("id", data.memberId);
    if (error) throw new Error("Could not change the role.");
    await logAudit({
      orgId: data.orgId,
      actorId: context.userId,
      action: "member.role",
      entity: "members",
      entityId: data.memberId,
      before: { role: before.role },
      after: { role: data.role },
    });
    return { ok: true };
  });

export const removeMember = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ orgId: z.string().uuid(), memberId: z.string().uuid() }))
  .handler(async ({ context, data }) => {
    await requireCan(context.userId, data.orgId, "manageTeam");
    const before = await loadMember(data.orgId, data.memberId);
    if (before.role === "owner" && (await ownerCount(data.orgId)) <= 1) {
      throw new Error("You can't remove the last owner.");
    }
    const { error } = await supabaseAdmin.from("members").delete().eq("id", data.memberId);
    if (error) throw new Error("Could not remove them.");
    await logAudit({
      orgId: data.orgId,
      actorId: context.userId,
      action: "member.remove",
      entity: "members",
      entityId: data.memberId,
      before: { email: before.email, role: before.role },
    });
    return { ok: true };
  });
