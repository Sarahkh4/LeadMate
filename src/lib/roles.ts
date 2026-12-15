/** Staff roles (FRD section 3). Pure, safe to import anywhere. */
export const ROLES = ["owner", "manager", "agent", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABEL: Record<Role, string> = {
  owner: "Owner",
  manager: "Manager",
  agent: "Agent",
  viewer: "Viewer",
};

export const ROLE_HELP: Record<Role, string> = {
  owner: "Everything: settings, numbers, API keys, users.",
  manager: "Campaigns, questions, FAQ, all conversations, take over, export.",
  agent: "Assigned and unassigned conversations: take over, reply, mark outcome.",
  viewer: "Read only. Phone numbers are masked.",
};

/** Who may do what. The database's RLS policies enforce the same lines. */
export const CAN = {
  manageTeam: ["owner"],
  manageApiKeys: ["owner"],
  manageSettings: ["owner"],
  manageCampaigns: ["owner", "manager"],
  manageNumbers: ["owner"],
  viewConversations: ["owner", "manager", "agent", "viewer"],
  /** Agents see only conversations assigned to them or to nobody (FRD 3). */
  seeAllConversations: ["owner", "manager", "viewer"],
  viewDashboard: ["owner", "manager", "viewer"],
  viewAudit: ["owner", "manager"],
  manageOptOuts: ["owner", "manager"],
  importExport: ["owner", "manager"],
  takeOver: ["owner", "manager", "agent"],
  seeFullPhone: ["owner", "manager", "agent"],
} as const satisfies Record<string, readonly Role[]>;

export function can(role: Role | null | undefined, action: keyof typeof CAN): boolean {
  return !!role && (CAN[action] as readonly Role[]).includes(role);
}

export function isRole(v: unknown): v is Role {
  return typeof v === "string" && (ROLES as readonly string[]).includes(v);
}
