import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorText } from "@/lib/error-text";
import { useOrg } from "@/lib/org-context";
import { can, ROLE_HELP, ROLE_LABEL, ROLES, type Role } from "@/lib/roles";
import { addMember, changeRole, listMembers, removeMember } from "@/lib/team.functions";

export const Route = createFileRoute("/app/team")({ component: TeamPage });

const selectClass = "h-9 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function TeamPage() {
  const { org, me } = useOrg();
  const qc = useQueryClient();
  const isOwner = can(org.role, "manageTeam");
  const fetchMembers = useServerFn(listMembers);
  const doChange = useServerFn(changeRole);
  const doRemove = useServerFn(removeMember);
  const members = useQuery({ queryKey: ["members", org.id], queryFn: () => fetchMembers({ data: { orgId: org.id } }) });
  const refresh = () => qc.invalidateQueries({ queryKey: ["members", org.id] });

  const change = useMutation({
    mutationFn: (v: { memberId: string; role: Role }) => doChange({ data: { orgId: org.id, ...v } }),
    onSuccess: () => { toast.success("Role updated"); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (memberId: string) => doRemove({ data: { orgId: org.id, memberId } }),
    onSuccess: () => { toast.success("Removed from the organisation"); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });

  return (
    <div className="max-w-4xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Team</h1>
        <p className="mt-1 text-muted-foreground">Everyone who can sign in to {org.name}.</p>
      </div>

      <Card>
        <CardContent className="p-0">
          {members.isPending ? (
            <p className="p-6 text-muted-foreground">Loading…</p>
          ) : members.isError ? (
            <p role="alert" className="p-6 text-destructive">{members.error.message}</p>
          ) : (
            <table className="w-full text-sm">
              <caption className="sr-only">Team members</caption>
              <thead className="border-b text-left text-muted-foreground">
                <tr>
                  <th scope="col" className="px-6 py-3 font-medium">Email</th>
                  <th scope="col" className="px-6 py-3 font-medium">Role</th>
                  <th scope="col" className="px-6 py-3 font-medium"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {members.data.map((m) => (
                  <tr key={m.id} className="border-b last:border-0">
                    <td className="px-6 py-3">
                      {m.email ?? "—"} {m.userId === me.userId && <span className="text-muted-foreground">(you)</span>}
                    </td>
                    <td className="px-6 py-3">
                      {isOwner ? (
                        <select
                          aria-label={`Role for ${m.email ?? "member"}`}
                          className={selectClass}
                          value={m.role}
                          disabled={change.isPending}
                          onChange={(e) => change.mutate({ memberId: m.id, role: e.target.value as Role })}
                        >
                          {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                        </select>
                      ) : (
                        ROLE_LABEL[m.role]
                      )}
                    </td>
                    <td className="px-6 py-3 text-right">
                      {isOwner && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={remove.isPending}
                          onClick={() => {
                            if (confirm(`Remove ${m.email ?? "this person"} from ${org.name}?`)) remove.mutate(m.id);
                          }}
                        >
                          Remove
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      {isOwner && <AddMemberCard orgId={org.id} onAdded={refresh} />}

      <Card>
        <CardHeader><CardTitle className="text-base">What each role can do</CardTitle></CardHeader>
        <CardContent>
          <dl className="grid gap-2 text-sm sm:grid-cols-[8rem_1fr]">
            {ROLES.map((r) => (
              <div key={r} className="contents">
                <dt className="font-medium">{ROLE_LABEL[r]}</dt>
                <dd className="text-muted-foreground">{ROLE_HELP[r]}</dd>
              </div>
            ))}
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}

function AddMemberCard({ orgId, onAdded }: { orgId: string; onAdded: () => void }) {
  const add = useServerFn(addMember);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("agent");
  const [tempPassword, setTempPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { created } = await add({ data: { orgId, email, role, tempPassword } });
      toast.success(created ? `Login created for ${email}. Give them the temporary password.` : `${email} already had a login and was added.`);
      setEmail("");
      setTempPassword("");
      onAdded();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Add a teammate</CardTitle>
        <CardDescription>
          No email is sent. Share the temporary password with them yourself. If they already have a login, they're just added.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="m-email">Email</Label>
            <Input id="m-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="m-role">Role</Label>
            <select id="m-role" className={`${selectClass} w-full`} value={role} onChange={(e) => setRole(e.target.value as Role)}>
              {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
            </select>
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="m-pw">Temporary password</Label>
            <Input id="m-pw" type="text" autoComplete="off" minLength={10} required value={tempPassword} onChange={(e) => setTempPassword(e.target.value)} aria-describedby="m-pw-help" />
            <p id="m-pw-help" className="text-xs text-muted-foreground">At least 10 characters. Ignored if they already have a login.</p>
          </div>
          <div className="sm:col-span-2 space-y-3">
            <FormError message={error} />
            <Button type="submit" disabled={busy}>{busy ? "Adding…" : "Add teammate"}</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
