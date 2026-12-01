"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTransition } from "react";
import { Sparkles, BarChart3, Bell, PiggyBank, FileText, Database, ClipboardCheck, Activity, Lightbulb, Shuffle, Bot, Boxes, Split, CreditCard, FlaskConical, FolderKanban, Home, KeyRound, LogOut, Menu, PanelLeft, Plug, ScrollText, Settings, ShieldAlert, ShieldCheck, Users, X, type LucideIcon } from "lucide-react";
import { navSections, ROLE_LABEL, type Role } from "@/lib/roles";
import { PAGE_HELP } from "@/lib/help";
import { signOut, switchOrg, switchProject } from "@/app/(app)/actions";
import { PageHelp } from "@/components/page-help";
import { ThemeSwitch } from "@/components/theme-switch";
import { CommandMenu } from "@/components/command-menu";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@gateway/ui/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@gateway/ui/components/ui/select";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu,
  SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarRail, useSidebar,
} from "@/components/ui/sidebar";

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
  "/": Home, "/projects": FolderKanban, "/keys": KeyRound, "/playground": FlaskConical, "/credentials": Plug, "/models": Boxes, "/agents": Bot, "/rules": Split, "/savings": PiggyBank, "/advisor": Lightbulb, "/routing": Shuffle, "/prompts": FileText, "/training": Database, "/own-models": Sparkles, "/datasets": Database, "/evals": ClipboardCheck, "/quality": Activity,
  "/usage": BarChart3, "/logs": ScrollText, "/alerts": Bell, "/billing": CreditCard, "/members": Users, "/settings": Settings, "/audit": ScrollText, "/security": ShieldCheck, "/security/events": ShieldAlert, "/security/review": ClipboardCheck,
};

export function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight">
      <span aria-hidden className="flex size-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">AG</span>
      <span className="group-data-[collapsible=icon]:hidden">AI Gateway</span>
    </Link>
  );
}

function AppSidebar({ role, orgs, orgId, projects, projectId, firingAlerts, pathname }: Omit<Props, "email" | "children"> & { pathname: string }) {
  const [pending, start] = useTransition();
  const { isMobile, setOpenMobile } = useSidebar();
  const sections = navSections(role);
  const projectName = projects.find((p) => p.id === projectId)?.name ?? "";
  const close = () => isMobile && setOpenMobile(false);
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader className="gap-3">
        <div className="flex h-10 items-center justify-between px-1">
          <Brand />
          {isMobile && <Button variant="ghost" size="icon" aria-label="Close menu" onClick={() => setOpenMobile(false)}><X className="size-4" aria-hidden /></Button>}
        </div>
        <div className="flex flex-col gap-2 group-data-[collapsible=icon]:hidden">
          {/* the visible text is part of each name (WCAG 2.5.3 "label in name") */}
          {projects.length > 0 && (
            <Select value={projectId ?? undefined} disabled={pending} onValueChange={(v) => start(() => switchProject(v))}>
              <SelectTrigger aria-label={`Project: ${projectName}`} className="w-full bg-background"><SelectValue /></SelectTrigger>
              <SelectContent>{projects.map((p) => (<SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>))}</SelectContent>
            </Select>
          )}
        </div>
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label="Main">
          {sections.map((sec) => (
            <SidebarGroup key={sec.title ?? "top"}>
              {sec.title && <SidebarGroupLabel>{sec.title}</SidebarGroupLabel>}
              <SidebarGroupContent className={sec.title ? "pl-3 group-data-[collapsible=icon]:pl-0" : ""}>
                <SidebarMenu>
                  {sec.items.map((n) => {
                    const active = n.href === "/" ? pathname === "/" : pathname.startsWith(n.href) && !sec.items.some((o) => o.href.length > n.href.length && pathname.startsWith(o.href)); // the longest matching entry wins (Security vs Security events)
                    const Icon = ICON[n.href] ?? Home;
                    return (
                      <SidebarMenuItem key={n.href}>
                        <SidebarMenuButton asChild isActive={active} tooltip={n.label}>
                          <Link href={n.href} onClick={close} aria-current={active ? "page" : undefined}>
                            <Icon aria-hidden />
                            <span>{n.label}</span>
                          </Link>
                        </SidebarMenuButton>
                        {n.href === "/alerts" && firingAlerts > 0 && (
                          <SidebarMenuBadge className="rounded-full bg-destructive text-destructive-foreground" aria-label={`${firingAlerts} alerts firing`}>{firingAlerts}</SidebarMenuBadge>
                        )}
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
        </nav>
      </SidebarContent>
      <SidebarFooter className="text-xs text-muted-foreground group-data-[collapsible=icon]:hidden">
        <Link href="/status" className="px-2 hover:text-foreground">System status</Link>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}

function Header({ email, role, orgs, orgId }: { email: string; role: Role; orgs: { id: string; name: string }[]; orgId: string }) {
  const { toggleSidebar, isMobile } = useSidebar();
  const pathname = usePathname();
  const [pending, start] = useTransition();
  const key = Object.keys(PAGE_HELP).filter((k) => (k === "/" ? pathname === "/" : pathname.startsWith(k))).sort((a, b) => b.length - a.length)[0];
  const initials = email.slice(0, 2).toUpperCase();
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? "";
  return (
    <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b bg-background/90 px-3 backdrop-blur sm:px-4">
      {isMobile ? (
        <Button variant="ghost" size="icon" aria-label="Open menu" onClick={toggleSidebar}><Menu className="size-5" aria-hidden /></Button>
      ) : (
        <Button variant="ghost" size="icon" aria-label="Collapse sidebar" onClick={toggleSidebar}><PanelLeft className="size-4" aria-hidden /></Button>
      )}
      {isMobile && <span className="max-[480px]:hidden"><Brand /></span>}
      <div className="flex min-w-0 items-center gap-2">
        <Select value={orgId} disabled={pending} onValueChange={(v) => start(() => switchOrg(v))}>
          <SelectTrigger aria-label={`Organization: ${orgName}`} className="h-9 w-28 bg-background min-[420px]:w-36 sm:w-56"><SelectValue /></SelectTrigger>
          <SelectContent>{orgs.map((o) => (<SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>))}</SelectContent>
        </Select>
        <Link href="/orgs/new" className="hidden w-fit text-xs whitespace-nowrap text-muted-foreground hover:text-foreground hover:underline md:inline">+ New organization</Link>
      </div>
      {!isMobile && key && (
        <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <Link href="/" className="hover:text-foreground">Dashboard</Link>
          {key !== "/" && (<><span aria-hidden>/</span><span className="text-foreground">{PAGE_HELP[key].title}</span></>)}
        </nav>
      )}
      <div className="ml-auto flex items-center gap-1 sm:gap-2">
        <CommandMenu role={role} />
        <ThemeSwitch />
        <Button variant="ghost" size="sm" asChild><Link href="/docs">Docs</Link></Button>
        <Badge variant="outline" className="max-sm:hidden">{ROLE_LABEL[role]}</Badge>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="icon" className="rounded-full font-mono text-xs" aria-label={`Account menu ${initials}`}>{initials}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel className="truncate font-normal text-muted-foreground">{email}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild><Link href="/account"><ShieldCheck aria-hidden />Account security</Link></DropdownMenuItem>
            <DropdownMenuItem disabled={pending} onSelect={() => start(() => signOut())}><LogOut aria-hidden />Sign out</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}

export function Shell({ email, role, orgs, orgId, projects, projectId, firingAlerts, children }: Props) {
  const pathname = usePathname();
  return (
    <SidebarProvider>
      <AppSidebar role={role} orgs={orgs} orgId={orgId} projects={projects} projectId={projectId} firingAlerts={firingAlerts} pathname={pathname} />
      <SidebarInset className="min-w-0">
        <Header email={email} role={role} orgs={orgs} orgId={orgId} />
        <PageHelp />
        <div key={pathname} className="gw-page mx-auto w-full max-w-[88rem] flex-1 p-4 sm:p-6 lg:p-8">{children}</div>
      </SidebarInset>
    </SidebarProvider>
  );
}
