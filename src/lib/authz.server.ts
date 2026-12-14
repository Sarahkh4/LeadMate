import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { can, isRole, type CAN, type Role } from "./roles";

/**
 * FRD 10: every server function checks the user's role and organisation.
 * Returns the caller's role in the org, or throws a plain-English error.
 */
export async function requireMember(userId: string, orgId: string): Promise<Role> {
  const { data, error } = await supabaseAdmin
    .from("members")
    .select("role")
    .eq("org_id", orgId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error("Could not check your access. Please try again.");
  if (!data || !isRole(data.role)) throw new Error("You are not a member of this organisation.");
  return data.role;
}

export async function requireCan(userId: string, orgId: string, action: keyof typeof CAN): Promise<Role> {
  const role = await requireMember(userId, orgId);
  if (!can(role, action)) throw new Error("Your role does not allow this.");
  return role;
}
