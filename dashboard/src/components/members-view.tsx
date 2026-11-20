"use client";

import { useState, useTransition } from "react";
import { changeRole, inviteMember, removeMember, revokeInvite } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { SimpleSelect, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { assignableRoles, canManageMember, isRole, ROLE_BLURB, ROLE_LABEL, ROLES, type Role } from "@/lib/roles";

export type Member = { user_id: string; email: string; role: string; created_at: string };
export type Invite = { id: string; email: string; role: string; created_at: string; expires_at: string };

function RoleSelect({ value, roles, label, onChange, disabled }: { value: Role; roles: Role[]; label: string; onChange: (r: Role) => void; disabled?: boolean }) {
  return <SimpleSelect label={label} value={value} disabled={disabled} onChange={(v) => isRole(v) && onChange(v)} items={roles.map((r) => [r, ROLE_LABEL[r]] as const)} className="w-36" />;
}

export function MembersView({ orgId, myId, myRole, members, invites }: { orgId: string; myId: string; myRole: Role; members: Member[]; invites: Invite[] }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [email, setEmail] = useState("");
  const roles = assignableRoles(myRole);
  const [inviteRole, setInviteRole] = useState<Role>(roles.includes("developer") ? "developer" : (roles[0] ?? "developer"));
  const canManage = roles.length > 0;

  function run(fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, okText?: string) {
    start(async () => {
      const r = await fn();
      setFlash(r.ok ? { kind: "success", text: r.message ?? okText ?? "Done." } : { kind: "danger", text: r.error });
    });
  }

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <PageHeader title="Members" />
      <FlashAlert flash={flash} />

      {canManage ? (
        <Card>
          <CardHeader>
            <CardTitle>Invite a member</CardTitle>
            <CardDescription>
              They join automatically when they sign in or sign up with this email address.
              {myRole === "admin" && " Admins cannot invite owners."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                run(async () => {
                  const r = await inviteMember(orgId, email, inviteRole);
                  if (r.ok) setEmail("");
                  return r;
                });
              }}
              className="flex flex-col gap-4 sm:flex-row sm:items-end"
            >
              <TextInput label="Email" type="email" required value={email} onChange={setEmail} placeholder="teammate@company.com" className="flex-1" />
              <RoleSelect value={inviteRole} roles={roles} label="Role for the invited member" onChange={setInviteRole} />
              <Button type="submit" disabled={pending || email.trim() === ""}>Send invite</Button>
            </form>
          </CardContent>
        </Card>
      ) : (
        <p className="text-sm text-muted-foreground">You can see who is in this organization. Only owners and admins can invite or change members.</p>
      )}

      <TableFrame>
        <Table aria-label="Members">
          <TableHeader><TableRow><TableHead>Member</TableHead><TableHead>Role</TableHead><TableHead>Joined</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
          <TableBody>
            {members.map((m) => {
              const role = isRole(m.role) ? m.role : null;
              const editable = role !== null && canManageMember(myRole, role);
              return (
                <TableRow key={m.user_id}>
                  <TableCell className="font-medium">{m.email} {m.user_id === myId && <Badge variant="outline" className="ml-1">you</Badge>}</TableCell>
                  <TableCell>
                    {editable && role ? (
                      <RoleSelect value={role} roles={roles} label={`Role of ${m.email}`} disabled={pending} onChange={(r) => run(() => changeRole(orgId, m.user_id, r), "Role updated.")} />
                    ) : (
                      <Tone>{role ? ROLE_LABEL[role] : m.role}</Tone>
                    )}
                  </TableCell>
                  <TableCell>{new Date(m.created_at).toLocaleDateString()}</TableCell>
                  <TableCell className="text-right">
                    {editable && (
                      <Button size="sm" variant="outline" className="text-[color:var(--destructive-text)]" disabled={pending} onClick={() => run(() => removeMember(orgId, m.user_id), "Member removed.")}>
                        {m.user_id === myId ? "Leave" : "Remove"}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>

      {canManage && invites.length > 0 && (
        <section className="flex flex-col gap-3" aria-labelledby="invites-h">
          <h2 id="invites-h" className="text-lg font-semibold tracking-tight">Pending invites</h2>
          <TableFrame>
            <Table aria-label="Pending invites">
              <TableHeader><TableRow><TableHead>Email</TableHead><TableHead>Role</TableHead><TableHead>Expires</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
              <TableBody>
                {invites.map((i) => (
                  <TableRow key={i.id}>
                    <TableCell>{i.email}</TableCell>
                    <TableCell><Tone>{isRole(i.role) ? ROLE_LABEL[i.role] : i.role}</Tone></TableCell>
                    <TableCell>{new Date(i.expires_at).toLocaleDateString()}</TableCell>
                    <TableCell className="text-right">
                      {isRole(i.role) && canManageMember(myRole, i.role) && (
                        <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => revokeInvite(i.id), "Invite revoked.")}>Revoke</Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableFrame>
        </section>
      )}

      <section className="flex flex-col gap-3" aria-labelledby="roles-h">
        <h2 id="roles-h" className="text-lg font-semibold tracking-tight">What each role can do</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {ROLES.map((r) => (
            <Card key={r} className={r === myRole ? "border-foreground" : ""}>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">{ROLE_LABEL[r]} {r === myRole && <Badge>your role</Badge>}</CardTitle>
                <CardDescription>{ROLE_BLURB[r]}</CardDescription>
              </CardHeader>
            </Card>
          ))}
        </div>
      </section>
    </div>
  );
}
