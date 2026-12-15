import { useEffect, useRef } from "react";
import { supabase } from "@/integrations/supabase/client";

/**
 * FR-U1 live updates: calls `onChange` when a conversation, message or
 * notification of this org changes (Supabase Realtime, still filtered by
 * row-level security). Changes arriving together are batched.
 *
 * Realtime only pushes what happens WHILE connected. Anything that changed
 * before the channel was ready, or during a dropped connection, would be
 * missed, so it also fires each time the channel (re)joins, and once a minute
 * as a backstop.
 */
const BACKSTOP_MS = 60_000;

export function useOrgRealtime(orgId: string, onChange: () => void) {
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fire = () => {
      clearTimeout(timer);
      timer = setTimeout(() => cb.current(), 250);
    };
    const filter = `org_id=eq.${orgId}`;
    const channel = supabase
      .channel(`org-live-${orgId}-${Math.random().toString(36).slice(2)}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "conversations", filter }, fire)
      .on("postgres_changes", { event: "*", schema: "public", table: "messages", filter }, fire)
      .on("postgres_changes", { event: "*", schema: "public", table: "notifications", filter }, fire)
      .subscribe((status) => {
        if (status === "SUBSCRIBED") fire();
      });
    const backstop = setInterval(fire, BACKSTOP_MS);
    return () => {
      clearTimeout(timer);
      clearInterval(backstop);
      void supabase.removeChannel(channel);
    };
  }, [orgId]);
}
