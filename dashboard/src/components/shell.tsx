"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { Avatar, Chip, Drawer, Dropdown, ListBox, Select } from "@heroui/react";
import { BarChart3, Bell, Boxes, CreditCard, FlaskConical, FolderKanban, Home, KeyRound, Menu, Plug, ScrollText, Settings, Sparkles, Users, X, type LucideIcon } from "lucide-react";
import { navSections, ROLE_LABEL, type NavGroup, type Role } from "@/lib/roles";
import { signOut, switchOrg, switchProject } from "@/app/(app)/actions";
import { PageHelp } from "@/components/page-help";
import { ThemeSwitch } from "@/components/theme-switch";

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

const ICON: Record<string, LucideIcon> = {
  "/": Home, "/projects": FolderKanban, "/keys": KeyRound, "/playground": FlaskConical, "/credentials": Plug, "/models": Boxes,
  "/usage": BarChart3, "/logs": ScrollText, "/alerts": Bell, "/billing": CreditCard, "/members": Users, "/settings": Settings,
};
// each menu group owns a hue: color tells you where you are
const TINT: Record<NavGroup, string> = { Build: "var(--tint-build)", Monitor: "var(--tint-monitor)", Account: "var(--tint-account)" };

function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2.5 font-display text-lg font-semibold tracking-tight">
      <span aria-hidden className="flex size-8 items-center justify-center rounded-[10px] bg-accent text-accent-foreground"><Sparkles size={18} /></span>
      AI Gateway
    </Link>
  );
}

/** Everything inside the sidebar. Rendered once in the desktop sidebar and once inside the mobile drawer (only while it is open). */
function SidebarContent({ role, orgs, orgId, projects, projectId, firingAlerts, pathname, onNavigate }: Omit<Props, "email" | "children"> & { pathname: string; onNavigate?: () => void }) {
  const [pending, start] = useTransition();
  const sections = navSections(role);
  return (
    <div className="flex h-full flex-col gap-5 overflow-y-auto p-4">
      <div className="flex flex-col gap-3">
        <Select aria-label={`Organization: ${orgs.find((o) => o.id === orgId)?.name ?? ""}`} selectedKey={orgId} isDisabled={pending} onSelectionChange={(k) => start(() => switchOrg(String(k)))}>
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
        <Link href="/orgs/new" onClick={onNavigate} className="-mt-1.5 w-fit text-sm text-muted hover:text-foreground hover:underline">+ New organization</Link>

        {projects.length > 0 && (
          <Select aria-label={`Project: ${projects.find((p) => p.id === projectId)?.name ?? ""}`} selectedKey={projectId ?? undefined} isDisabled={pending} onSelectionChange={(k) => start(() => switchProject(String(k)))}>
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
      </div>

      <nav aria-label="Main" className="flex flex-col gap-5">
        {sections.map((sec) => (
          <div key={sec.title ?? "top"} className="flex flex-col gap-0.5">
            {sec.title && <div className="px-3 pb-1 text-xs font-medium text-muted">{sec.title}</div>}
            {sec.items.map((n) => {
              const active = n.href === "/" ? pathname === "/" : pathname.startsWith(n.href);
              const Icon = ICON[n.href] ?? Home;
              const tint = sec.title ? TINT[sec.title] : "var(--accent-ink)";
              return (
                <Link
                  key={n.href}
                  href={n.href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={`group flex items-center gap-3 rounded-[10px] px-2 py-1.5 text-sm transition-colors ${active ? "bg-accent/15 font-medium" : "hover:bg-default"}`}
                >
                  <span aria-hidden style={{ color: tint, background: `color-mix(in oklab, ${tint} ${active ? 22 : 14}%, transparent)` }} className="flex size-7 shrink-0 items-center justify-center rounded-lg"><Icon size={16} /></span>
                  <span className="flex-1">{n.label}</span>
                  {n.href === "/alerts" && firingAlerts > 0 && <Chip size="sm" color="danger" aria-label={`${firingAlerts} alerts firing`}>{firingAlerts}</Chip>}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
    </div>
  );
}

export function Shell({ email, role, orgs, orgId, projects, projectId, firingAlerts, children }: Props) {
  const pathname = usePathname();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [pathname]); // close the drawer after navigating
  const side = { role, orgs, orgId, projects, projectId, firingAlerts, pathname };

  return (
    <div className="flex min-h-screen">
      {/* desktop sidebar: from 1024px up (hidden with CSS below, so assistive tech and tests only see one copy) */}
      <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-r border-border bg-surface/60 lg:flex">
        <div className="flex h-16 items-center px-5"><Brand /></div>
        <div className="min-h-0 flex-1"><SidebarContent {...side} /></div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-16 items-center gap-2 border-b border-border bg-background/85 px-4 backdrop-blur md:px-6">
          <button type="button" onClick={() => setOpen(true)} aria-label="Open menu" className="flex size-10 items-center justify-center rounded-full hover:bg-default lg:hidden"><Menu size={20} aria-hidden /></button>
          <div className="lg:hidden"><Brand /></div>
          <div className="ml-auto flex items-center gap-1 sm:gap-2">
            <ThemeSwitch />
            <Link href="/help" className="rounded-full px-3 py-2 text-sm text-muted hover:bg-default hover:text-foreground">Help</Link>
            <Chip size="sm" color="accent" className="max-sm:hidden">{ROLE_LABEL[role]}</Chip>
            <Dropdown>
              <Dropdown.Trigger aria-label={`Account menu ${email.slice(0, 2).toUpperCase()}`} className="rounded-full">
                <Avatar size="sm">
                  <Avatar.Fallback>{email.slice(0, 2).toUpperCase()}</Avatar.Fallback>
                </Avatar>
              </Dropdown.Trigger>
              <Dropdown.Popover>
                <Dropdown.Menu onAction={(key) => key === "signout" && start(() => signOut())}>
                  <Dropdown.Item id="account" textValue={email} isDisabled>{email}</Dropdown.Item>
                  <Dropdown.Item id="signout" textValue="Sign out" isDisabled={pending}>Sign out</Dropdown.Item>
                </Dropdown.Menu>
              </Dropdown.Popover>
            </Dropdown>
          </div>
        </header>
        <PageHelp />
        <main key={pathname} className="gw-page mx-auto w-full max-w-[88rem] flex-1 p-4 sm:p-6 lg:p-8">{children}</main>
      </div>

      {/* mobile + tablet: the same sidebar in a drawer */}
      <Drawer isOpen={open} onOpenChange={setOpen}>
        <Drawer.Backdrop>
          <Drawer.Content placement="left">
            <Drawer.Dialog aria-label="Menu" className="w-[min(20rem,88vw)] bg-surface p-0">
              <div className="flex h-16 items-center justify-between px-5">
                <Brand />
                <button type="button" onClick={() => setOpen(false)} aria-label="Close menu" className="flex size-9 items-center justify-center rounded-full hover:bg-default"><X size={18} aria-hidden /></button>
              </div>
              <SidebarContent {...side} onNavigate={() => setOpen(false)} />
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>
    </div>
  );
}
