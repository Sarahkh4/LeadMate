import { createContext, useContext } from "react";
import type { Me, MyOrg } from "./org.functions";

export type OrgContextValue = { me: Me; org: MyOrg; switchOrg: (id: string) => void };

export const OrgContext = createContext<OrgContextValue | null>(null);

/** The signed-in user and the org they're working in. Only inside /app. */
export function useOrg(): OrgContextValue {
  const v = useContext(OrgContext);
  if (!v) throw new Error("useOrg must be used inside the /app layout.");
  return v;
}

const KEY = "lc.currentOrg";
export function readSavedOrgId(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}
export function saveOrgId(id: string) {
  try {
    localStorage.setItem(KEY, id);
  } catch {
    /* storage blocked: the choice just won't survive a reload */
  }
}
