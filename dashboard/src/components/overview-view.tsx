"use client";

import Link from "next/link";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { PageHeader } from "@gateway/ui/components/page-header";
import { ArrowDownToLine, ArrowUpFromLine, BarChart3, Bot, CreditCard, Database, FlaskConical, KeyRound, Plug, Plus, Rocket, ScrollText, Settings, TrendingDown, Trophy, Zap, type LucideIcon } from "lucide-react";
import { Button } from "@gateway/ui/components/ui/button";
import { IconCircle } from "@/components/icon-circle";
import { QuickStart } from "@/components/quick-start";
import { SpendChart } from "@/components/home/spend-chart";
import { RecentRequests, TopTable } from "@/components/home/home-tables";
import { ProductCards, type OwnModelBrief, type Tip } from "@/components/home/product-cards";
import type { DayRow, GroupRow } from "@/lib/usage";
import type { LogRow } from "@/lib/logs";
import { can, ROLE_BLURB, ROLE_LABEL, type Role } from "@/lib/roles";
import { stepsFor } from "@/lib/setup-steps";

export type HomePanels = { days: DayRow[] | null; models: GroupRow[] | null; providers: GroupRow[] | null; recent: LogRow[] | null; tip: Tip | null; ownModels: OwnModelBrief[]; firingAlerts: number };
export type OverviewUsage = { requests: number; costUsd: string; savedCostUsd: string; promptTokens: number; completionTokens: number; cachedTokens: number; topModel: string | null };

const usd = (v: string | number) => { const n = Number(v); return `$${n >= 1 ? n.toFixed(2) : n.toFixed(4)}`; };
const count = (n: number) => n.toLocaleString("en-US");

/** One number with an uppercase label, a short line under it and a round icon. */
function Metric({ label, value, sub, icon, i }: { label: string; value: React.ReactNode; sub: React.ReactNode; icon: LucideIcon; i: number }) {
  return (
    <div className="pilot-card pilot-rise flex items-start justify-between gap-3 rounded-xl p-4" style={{ "--i": i } as React.CSSProperties}>
      <div className="min-w-0">
        <div className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
        <div className="mt-1.5 font-mono text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
        <div className="mt-1 text-xs text-muted-foreground">{sub}</div>
      </div>
      <IconCircle icon={icon} size="sm" />
    </div>
  );
}

const ACTIONS: { href: string; label: string; icon: LucideIcon; show: (r: Role) => boolean }[] = [
  { href: "/keys", label: "API keys", icon: KeyRound, show: (r) => can(r, "keys.manage") },
  { href: "/credentials", label: "Provider keys", icon: Plug, show: (r) => can(r, "keys.manage") },
  { href: "/playground", label: "Playground", icon: FlaskConical, show: (r) => can(r, "keys.manage") },
  { href: "/usage", label: "Usage", icon: BarChart3, show: (r) => can(r, "logs.view") },
  { href: "/logs", label: "Logs", icon: ScrollText, show: (r) => can(r, "logs.view") },
  { href: "/agents", label: "Agents", icon: Bot, show: (r) => can(r, "projects.view") },
  { href: "/datasets", label: "Datasets", icon: Database, show: (r) => can(r, "projects.view") },
  { href: "/settings", label: "Settings", icon: Settings, show: (r) => can(r, "org.settings") },
];

export function OverviewView({ orgName, email, role, projects, members, keys, used, credit, balanceMicro, usage, panels, canLogs, gatewayUrl }: {
  orgName: string; email: string; role: Role; projects: number; members: number; keys: number; used: boolean; credit: boolean; balanceMicro: number; usage: OverviewUsage | null; panels: HomePanels | null; canLogs: boolean; gatewayUrl: string;
}) {
  const steps = stepsFor(role, { projects, keys, used, credit });
  const todo = steps.filter((s) => !s.done);
  const doneCount = steps.length - todo.length;


  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader
        title={orgName}
        description={<>Signed in as {email} <Badge variant="outline" className="ml-1 align-middle">{ROLE_LABEL[role]}</Badge><span className="mt-1 block">{ROLE_BLURB[role]}</span></>}
        actions={<>
          {steps.length > 0 && <Button variant={todo.length > 0 ? "default" : "outline"} asChild><Link href="/get-started"><Rocket aria-hidden />Get started<span className="font-mono text-xs">{doneCount}/{steps.length}</span></Link></Button>}
          {can(role, "keys.manage") && <Button variant="outline" asChild><Link href="/keys"><KeyRound aria-hidden />Create API key</Link></Button>}
          {can(role, "billing.view") && <Button variant={todo.length > 0 ? "outline" : "default"} asChild><Link href="/billing"><Plus aria-hidden />Top up credits</Link></Button>}
        </>}
      />

      <div role="group" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="This month">
        {can(role, "billing.view") && <Metric i={0} icon={CreditCard} label="Credit balance" value={`$${(balanceMicro / 1e6).toFixed(2)}`} sub="Available to spend" />}
        {canLogs && <Metric i={1} icon={Zap} label="Requests" value={usage ? count(usage.requests) : "—"} sub={usage ? "This month" : "Not available right now"} />}
        {canLogs && <Metric i={2} icon={BarChart3} label="Spend" value={usage ? usd(usage.costUsd) : "—"} sub={usage ? "This month" : "Not available right now"} />}
        {canLogs && <Metric i={3} icon={TrendingDown} label="Savings" value={usage ? usd(usage.savedCostUsd) : "—"} sub={usage ? "Cache and routing, this month" : "Not available right now"} />}
        {!canLogs && <Metric i={1} icon={FlaskConical} label="Projects" value={projects} sub="In this organization" />}
        {!canLogs && <Metric i={2} icon={KeyRound} label="Members" value={members} sub="In this organization" />}
      </div>

      {canLogs && usage && (
        <div className="pilot-card grid grid-cols-2 gap-x-4 gap-y-4 rounded-xl p-4 lg:grid-cols-4" aria-label="Tokens this month" role="group">
          {([
            [ArrowDownToLine, "Input tokens", count(usage.promptTokens)],
            [ArrowUpFromLine, "Output tokens", count(usage.completionTokens)],
            [Database, "Cached tokens", count(usage.cachedTokens)],
            [Trophy, "Top model", usage.topModel ?? "—"],
          ] as [LucideIcon, string, string][]).map(([Icon, label, v]) => (
            <div key={label} className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase"><Icon aria-hidden className="size-3.5" />{label}</div>
              <div className="mt-0.5 truncate font-mono text-lg font-semibold tabular-nums">{v}</div>
            </div>
          ))}
        </div>
      )}

      {panels && (
        <>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            <div className="md:col-span-2 xl:col-span-1"><SpendChart days={panels.days} /></div>
            <TopTable title="Top models" label="Model" rows={panels.models} />
            <TopTable title="Top providers" label="Provider" rows={panels.providers} />
          </div>
          <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <RecentRequests rows={panels.recent} />
            <ProductCards tip={panels.tip} ownModels={panels.ownModels} firingAlerts={panels.firingAlerts} showIntelligence={canLogs} />
          </div>
        </>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        {can(role, "keys.manage") && (
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle>Quick start</CardTitle>
              <CardDescription>Use the OpenAI SDK or plain HTTP. Change the address, keep your code.</CardDescription>
            </CardHeader>
            <CardContent><QuickStart baseUrl={gatewayUrl} /></CardContent>
          </Card>
        )}
        <Card className={`min-w-0 ${can(role, "keys.manage") ? "" : "lg:col-span-2"}`}>
          <CardHeader>
            <CardTitle>Quick actions</CardTitle>
            <CardDescription>Jump straight to common tasks.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
              {ACTIONS.filter((a) => a.show(role)).map((a) => (
                <li key={a.href}>
                  <Link href={a.href} className="pilot-card pilot-lift flex items-center gap-2.5 rounded-lg p-2.5 text-[13px] font-medium">
                    <IconCircle icon={a.icon} size="sm" />{a.label}
                  </Link>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
