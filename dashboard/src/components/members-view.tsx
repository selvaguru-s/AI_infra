"use client";

import { useState, useTransition } from "react";
import { Button, Card, Chip, Input, Label, ListBox, Select, Table, TextField } from "@heroui/react";
import { changeRole, inviteMember, removeMember, revokeInvite } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { assignableRoles, canManageMember, isRole, ROLE_BLURB, ROLE_LABEL, ROLES, type Role } from "@/lib/roles";

export type Member = { user_id: string; email: string; role: string; created_at: string };
export type Invite = { id: string; email: string; role: string; created_at: string; expires_at: string };

function RoleSelect({ value, roles, label, onChange, disabled }: { value: Role; roles: Role[]; label: string; onChange: (r: Role) => void; disabled?: boolean }) {
  return (
    <Select aria-label={label} selectedKey={value} isDisabled={disabled} onSelectionChange={(k) => isRole(String(k)) && onChange(String(k) as Role)} className="w-36">
      <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
      <Select.Popover>
        <ListBox>
          {roles.map((r) => (
            <ListBox.Item key={r} id={r} textValue={ROLE_LABEL[r]}>{ROLE_LABEL[r]}<ListBox.ItemIndicator /></ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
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
          <Card.Header>
            <Card.Title>Invite a member</Card.Title>
            <Card.Description>
              They join automatically when they sign in or sign up with this email address.
              {myRole === "admin" && " Admins cannot invite owners."}
            </Card.Description>
          </Card.Header>
          <Card.Content>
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
              <TextField type="email" isRequired value={email} onChange={setEmail} className="flex-1">
                <Label>Email</Label>
                <Input placeholder="teammate@company.com" />
              </TextField>
              <RoleSelect value={inviteRole} roles={roles} label="Role for the invited member" onChange={setInviteRole} />
              <Button type="submit" isDisabled={pending || email.trim() === ""}>Send invite</Button>
            </form>
          </Card.Content>
        </Card>
      ) : (
        <p className="text-sm text-muted">You can see who is in this organization. Only owners and admins can invite or change members.</p>
      )}

      <Table.Root>
        <Table.ScrollContainer>
          <Table.Content aria-label="Members">
            <Table.Header>
              <Table.Column id="email" isRowHeader>Member</Table.Column>
              <Table.Column id="role">Role</Table.Column>
              <Table.Column id="joined">Joined</Table.Column>
              <Table.Column id="actions"> </Table.Column>
            </Table.Header>
            <Table.Body>
              {members.map((m) => {
                const role = isRole(m.role) ? m.role : null;
                const editable = role !== null && canManageMember(myRole, role);
                return (
                  <Table.Row key={m.user_id} id={m.user_id}>
                    <Table.Cell>
                      {m.email} {m.user_id === myId && <Chip size="sm">you</Chip>}
                    </Table.Cell>
                    <Table.Cell>
                      {editable && role ? (
                        <RoleSelect value={role} roles={roles} label={`Role of ${m.email}`} disabled={pending} onChange={(r) => run(() => changeRole(orgId, m.user_id, r), "Role updated.")} />
                      ) : (
                        <Chip size="sm">{role ? ROLE_LABEL[role] : m.role}</Chip>
                      )}
                    </Table.Cell>
                    <Table.Cell>{new Date(m.created_at).toLocaleDateString()}</Table.Cell>
                    <Table.Cell>
                      {editable && (
                        <Button size="sm" variant="danger-soft" isDisabled={pending} onPress={() => run(() => removeMember(orgId, m.user_id), "Member removed.")}>
                          {m.user_id === myId ? "Leave" : "Remove"}
                        </Button>
                      )}
                    </Table.Cell>
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table.Root>

      {canManage && invites.length > 0 && (
        <div className="flex flex-col gap-2">
          <h2 className="text-lg font-medium">Pending invites</h2>
          <Table.Root>
            <Table.ScrollContainer>
              <Table.Content aria-label="Pending invites">
                <Table.Header>
                  <Table.Column id="email" isRowHeader>Email</Table.Column>
                  <Table.Column id="role">Role</Table.Column>
                  <Table.Column id="expires">Expires</Table.Column>
                  <Table.Column id="actions"> </Table.Column>
                </Table.Header>
                <Table.Body>
                  {invites.map((i) => (
                    <Table.Row key={i.id} id={i.id}>
                      <Table.Cell>{i.email}</Table.Cell>
                      <Table.Cell><Chip size="sm">{isRole(i.role) ? ROLE_LABEL[i.role] : i.role}</Chip></Table.Cell>
                      <Table.Cell>{new Date(i.expires_at).toLocaleDateString()}</Table.Cell>
                      <Table.Cell>
                        {isRole(i.role) && canManageMember(myRole, i.role) && (
                          <Button size="sm" variant="outline" isDisabled={pending} onPress={() => run(() => revokeInvite(i.id), "Invite revoked.")}>Revoke</Button>
                        )}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table.Root>
        </div>
      )}

      <div className="flex flex-col gap-2">
        <h2 className="text-lg font-medium">What each role can do</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {ROLES.map((r) => (
            <Card key={r} className={r === myRole ? "ring-2 ring-accent" : ""}>
              <Card.Header>
                <Card.Title>{ROLE_LABEL[r]} {r === myRole && <Chip size="sm" color="accent">your role</Chip>}</Card.Title>
                <Card.Description>{ROLE_BLURB[r]}</Card.Description>
              </Card.Header>
            </Card>
          ))}
        </div>
      </div>
    </div>
  );
}
