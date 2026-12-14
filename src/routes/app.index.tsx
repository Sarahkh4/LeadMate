import { createFileRoute } from "@tanstack/react-router";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useOrg } from "@/lib/org-context";
import { ROLE_HELP, ROLE_LABEL } from "@/lib/roles";

export const Route = createFileRoute("/app/")({ component: HomePage });

function HomePage() {
  const { org } = useOrg();
  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{org.name}</h1>
        <p className="mt-1 text-muted-foreground">
          You're signed in as <strong className="text-foreground">{ROLE_LABEL[org.role]}</strong>. {ROLE_HELP[org.role]}
        </p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Coming next</CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          Inbox, campaigns and the dashboard arrive in later milestones. Texting is in <strong>simulate</strong> mode:
          nothing is sent to a real phone.
        </CardContent>
      </Card>
    </div>
  );
}
