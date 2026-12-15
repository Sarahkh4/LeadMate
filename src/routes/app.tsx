import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, Outlet, redirect, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Ban, Bell, ChartNoAxesColumn, Home, Inbox, KeyRound, LogOut, Megaphone, Phone, ScrollText, Settings, Upload, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { CreateOrgForm } from "@/components/CreateOrgForm";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { listAlerts } from "@/lib/ops.functions";
import { getMe } from "@/lib/org.functions";
import { OrgContext, readSavedOrgId, saveOrgId } from "@/lib/org-context";
import { can, ROLE_LABEL } from "@/lib/roles";
import { useOrgRealtime } from "@/lib/use-realtime";

export const Route = createFileRoute("/app")({
  ssr: false,
  beforeLoad: async ({ location }) => {
    const { data } = await supabase.auth.getSession();
    if (!data.session) throw redirect({ to: "/login", search: { redirect: location.href } });
  },
  component: AppLayout,
});

function AppLayout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const fetchMe = useServerFn(getMe);
  const me = useQuery({ queryKey: ["me"], queryFn: () => fetchMe() });
  const [orgId, setOrgId] = useState<string | null>(() => readSavedOrgId());

  // Signed out in another tab, or the session expired: back to the sign-in page.
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") {
        queryClient.clear();
        navigate({ to: "/login" });
      }
    });
    return () => data.subscription.unsubscribe();
  }, [navigate, queryClient]);

  if (me.isPending) return <p className="p-8 text-muted-foreground">Loading…</p>;
  if (me.isError) {
    return (
      <div className="p-8">
        <p role="alert" className="text-destructive">{me.error.message}</p>
        <Button className="mt-4" variant="outline" onClick={() => supabase.auth.signOut()}>Sign in again</Button>
      </div>
    );
  }

  const orgs = me.data.orgs;
  if (orgs.length === 0) {
    return (
      <main className="flex min-h-screen items-center justify-center p-4">
        <CreateOrgForm
          onCreated={async (id) => {
            saveOrgId(id);
            setOrgId(id);
            await me.refetch();
          }}
        />
      </main>
    );
  }

  const org = orgs.find((o) => o.id === orgId) ?? orgs[0];
  const switchOrg = (id: string) => {
    saveOrgId(id);
    setOrgId(id);
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
  };

  const nav = [
    { to: "/app", label: "Home", icon: Home, show: true },
    { to: "/app/dashboard", label: "Dashboard", icon: ChartNoAxesColumn, show: can(org.role, "viewDashboard") },
    { to: "/app/inbox", label: "Inbox", icon: Inbox, show: true },
    { to: "/app/alerts", label: "Alerts", icon: Bell, show: can(org.role, "takeOver") },
    { to: "/app/campaigns", label: "Campaigns", icon: Megaphone, show: true },
    { to: "/app/import", label: "Upload leads", icon: Upload, show: can(org.role, "importExport") },
    { to: "/app/opt-outs", label: "Opt-outs", icon: Ban, show: can(org.role, "manageOptOuts") },
    { to: "/app/team", label: "Team", icon: Users, show: true },
    { to: "/app/numbers", label: "Numbers", icon: Phone, show: true },
    { to: "/app/api-keys", label: "API keys", icon: KeyRound, show: can(org.role, "manageApiKeys") },
    { to: "/app/audit", label: "Audit log", icon: ScrollText, show: can(org.role, "viewAudit") },
    { to: "/app/settings", label: "Settings", icon: Settings, show: can(org.role, "manageSettings") },
  ] as const;

  return (
    <OrgContext.Provider value={{ me: me.data, org, switchOrg }}>
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-card focus:px-3 focus:py-2">
        Skip to content
      </a>
      <div className="flex min-h-screen">
        <aside className="flex w-60 shrink-0 flex-col border-r bg-card">
          <div className="border-b p-4">
            <p className="text-xs font-semibold tracking-wide text-primary">LEAD CONCIERGE</p>
            {orgs.length > 1 ? (
              <label className="mt-2 block">
                <span className="sr-only">Organisation</span>
                <select
                  className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm"
                  value={org.id}
                  onChange={(e) => switchOrg(e.target.value)}
                >
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>{o.name}</option>
                  ))}
                </select>
              </label>
            ) : (
              <p className="mt-2 truncate text-sm font-medium">{org.name}</p>
            )}
            <p className="mt-1 text-xs text-muted-foreground">{ROLE_LABEL[org.role]}</p>
          </div>
          <nav aria-label="Main" className="flex-1 space-y-1 p-2">
            {nav.filter((n) => n.show).map((n) => (
              <Link
                key={n.to}
                to={n.to}
                activeOptions={{ exact: n.to === "/app" }}
                className="flex items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                activeProps={{ className: "bg-accent font-medium text-accent-foreground" }}
              >
                <n.icon className="size-4" aria-hidden />
                {n.label}
                {n.to === "/app/alerts" && <UnreadAlerts orgId={org.id} />}
              </Link>
            ))}
          </nav>
          <div className="border-t p-3">
            <p className="mb-2 truncate text-xs text-muted-foreground" title={me.data.email ?? ""}>{me.data.email}</p>
            <Button variant="outline" size="sm" className="w-full" onClick={() => supabase.auth.signOut()}>
              <LogOut aria-hidden /> Sign out
            </Button>
          </div>
        </aside>
        <main id="main" className="flex-1 p-8">
          <Outlet />
        </main>
      </div>
    </OrgContext.Provider>
  );
}

/** Unread alerts beside the menu item, kept live on every page. */
function UnreadAlerts({ orgId }: { orgId: string }) {
  const queryClient = useQueryClient();
  const fetchAlerts = useServerFn(listAlerts);
  const alerts = useQuery({ queryKey: ["alerts", orgId], queryFn: () => fetchAlerts({ data: { orgId } }) });
  useOrgRealtime(orgId, () => queryClient.invalidateQueries({ queryKey: ["alerts", orgId] }), ["notifications"]);
  if (!alerts.data?.unread) return null;
  return (
    <span className="ml-auto rounded-full bg-primary px-2 text-xs font-medium text-primary-foreground">
      {alerts.data.unread}
      <span className="sr-only"> unread</span>
    </span>
  );
}
