"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTransition } from "react";
import { Avatar, Button, Chip, Dropdown, ListBox, Select } from "@heroui/react";
import { navSections, ROLE_LABEL, type Role } from "@/lib/roles";
import { signOut, switchOrg, switchProject } from "@/app/(app)/actions";
import { PageHelp } from "@/components/page-help";

type Props = {
  email: string;
  role: Role;
  orgs: { id: string; name: string }[];
  orgId: string;
  projects: { id: string; name: string }[];
  projectId: string | null;
  firingAlerts: number;
  children: React.ReactNode;
};

export function Shell({ email, role, orgs, orgId, projects, projectId, firingAlerts, children }: Props) {
  const pathname = usePathname();
  const [pending, start] = useTransition();
  const sections = navSections(role);

  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <aside className="flex shrink-0 flex-col gap-4 border-b border-border p-4 md:w-64 md:border-b-0 md:border-r">
        <Link href="/" className="text-lg font-semibold">AI Gateway</Link>

        <Select aria-label="Organization" selectedKey={orgId} isDisabled={pending} onSelectionChange={(k) => start(() => switchOrg(String(k)))}>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox>
              {orgs.map((o) => (
                <ListBox.Item key={o.id} id={o.id} textValue={o.name}>
                  {o.name}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
        <Link href="/orgs/new" className="-mt-2 text-sm text-muted hover:underline">+ New organization</Link>

        {projects.length > 0 && (
          <Select aria-label="Project" selectedKey={projectId ?? undefined} isDisabled={pending} onSelectionChange={(k) => start(() => switchProject(String(k)))}>
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover>
              <ListBox>
                {projects.map((p) => (
                  <ListBox.Item key={p.id} id={p.id} textValue={p.name}>
                    {p.name}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>
        )}

        <nav aria-label="Main" className="flex flex-row gap-4 overflow-x-auto md:flex-col md:gap-5">
          {sections.map((sec) => (
            <div key={sec.title ?? "top"} className="flex flex-row items-center gap-1 md:flex-col md:items-stretch">
              {sec.title && <div className="px-3 pb-1 text-xs font-medium uppercase tracking-wide text-muted max-md:hidden">{sec.title}</div>}
              {sec.items.map((n) => {
                const active = n.href === "/" ? pathname === "/" : pathname.startsWith(n.href);
                return (
                  <Link
                    key={n.href}
                    href={n.href}
                    aria-current={active ? "page" : undefined}
                    className={`whitespace-nowrap rounded-lg px-3 py-2 text-sm ${active ? "bg-accent/10 font-medium text-accent" : "hover:bg-default"}`}
                  >
                    {n.label}
                    {n.href === "/alerts" && firingAlerts > 0 && <Chip size="sm" color="danger" className="ml-2" aria-label={`${firingAlerts} alerts firing`}>{firingAlerts}</Chip>}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-end gap-3 border-b border-border px-4 py-3">
          <Link href="/help" className="text-sm text-muted hover:text-foreground">Help</Link>
          <Chip size="sm" color="accent">{ROLE_LABEL[role]}</Chip>
          <Dropdown>
            <Dropdown.Trigger aria-label="Account menu" className="rounded-full">
              <Avatar size="sm">
                <Avatar.Fallback>{email.slice(0, 2).toUpperCase()}</Avatar.Fallback>
              </Avatar>
            </Dropdown.Trigger>
            <Dropdown.Popover>
              <Dropdown.Menu onAction={(key) => key === "signout" && start(() => signOut())}>
                <Dropdown.Item id="account" textValue={email} isDisabled>{email}</Dropdown.Item>
                <Dropdown.Item id="signout" textValue="Sign out">Sign out</Dropdown.Item>
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
        </header>
        <PageHelp />
        <main className="flex-1 p-4 md:p-8">{children}</main>
      </div>
    </div>
  );
}
