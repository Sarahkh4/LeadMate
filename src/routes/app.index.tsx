import { createFileRoute, Link } from "@tanstack/react-router";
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
          <CardTitle className="text-base">Where to start</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm text-muted-foreground">
          <p>
            <Link to="/app/inbox" className="font-medium text-primary underline-offset-4 hover:underline">Inbox</Link>: every conversation with a lead, live.{" "}
            <Link to="/app/campaigns" className="font-medium text-primary underline-offset-4 hover:underline">Campaigns</Link>: questions, FAQ, texts, and a test conversation.
          </p>
          <p>Texting is in <strong>simulate</strong> mode: nothing is sent to a real phone.</p>
        </CardContent>
      </Card>
    </div>
  );
}
