"use client";

import Link from "next/link";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { PageHeader } from "@gateway/ui/components/page-header";
import { ArrowDownToLine, ArrowUpFromLine, BarChart3, Bot, CreditCard, Database, FlaskConical, KeyRound, Plug, Plus, ScrollText, Settings, TrendingDown, Trophy, Zap, type LucideIcon } from "lucide-react";
import { Button } from "@gateway/ui/components/ui/button";
import { IconCircle } from "@/components/icon-circle";
import { QuickStart } from "@/components/quick-start";
import { can, ROLE_BLURB, ROLE_LABEL, type Role } from "@/lib/roles";

type Step = { id: string; title: string; help: string; done: boolean; href: string; cta: string };

const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1); // keeps acronyms: "Create an API key" -> "create an API key"

/** The setup steps THIS role can actually do, in order. */
function stepsFor(role: Role, p: { projects: number; keys: number; used: boolean; credit: boolean }): Step[] {
  const steps: Step[] = [];
  if (can(role, "projects.manage") || (can(role, "projects.view") && p.projects > 0)) {
    steps.push({ id: "project", title: "Create a project", help: "A project groups your API keys, limits and logs, for example one per app or environment.", done: p.projects > 0, href: "/projects", cta: "Create a project" });
  }
  if (can(role, "keys.manage")) {
    steps.push({ id: "key", title: "Create an API key", help: "Your app uses this key instead of the AI providers' own keys. It is shown once, so copy it.", done: p.keys > 0, href: "/keys", cta: "Create a key" });
    steps.push({ id: "request", title: "Send your first request", help: "Try a model in the Playground without any code, or point an OpenAI or Anthropic SDK at the gateway with your key (the API keys page has an example).", done: p.used, href: "/playground", cta: "Open the Playground" });
    if (p.used) steps.push({ id: "intelligence", title: "Make it better and cheaper", help: "Pick a goal (spend less, check quality, try a new model, keep prompts out of your code) and follow its short checklist.", done: false, href: "/intelligence", cta: "Open Start here" });
    if (p.used) steps.push({ id: "logs", title: "See it in Logs", help: "Every request shows up with its model, cost, speed and result.", done: false, href: "/logs", cta: "Open Logs" });
  }
  if (can(role, "billing.view")) {
    steps.push({ id: "credit", title: "Add credit", help: "Requests are paid from prepaid credit once your organization has it switched on.", done: p.credit, href: "/billing", cta: "Open Billing" });
  }
  return steps;
}

export type OverviewUsage = { requests: number; costUsd: string; savedCostUsd: string; promptTokens: number; completionTokens: number; cachedTokens: number; topModel: string | null };

const usd = (v: string | number) => { const n = Number(v); return `$${n >= 1 ? n.toFixed(2) : n.toFixed(4)}`; };
const count = (n: number) => n.toLocaleString("en-US");

/** One number with an uppercase label, a short line under it and a round icon. */
function Metric({ label, value, sub, icon, i }: { label: string; value: React.ReactNode; sub: React.ReactNode; icon: LucideIcon; i: number }) {
  return (
    <div className="pilot-card pilot-rise flex items-start justify-between gap-3 rounded-xl p-5" style={{ "--i": i } as React.CSSProperties}>
      <div className="min-w-0">
        <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
        <div className="mt-2 font-mono text-3xl font-semibold tracking-tight tabular-nums">{value}</div>
        <div className="mt-1 text-xs text-muted-foreground">{sub}</div>
      </div>
      <IconCircle icon={icon} />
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

export function OverviewView({ orgName, email, role, projects, members, keys, used, credit, balanceMicro, usage, canLogs, gatewayUrl }: {
  orgName: string; email: string; role: Role; projects: number; members: number; keys: number; used: boolean; credit: boolean; balanceMicro: number; usage: OverviewUsage | null; canLogs: boolean; gatewayUrl: string;
}) {
  const steps = stepsFor(role, { projects, keys, used, credit });
  const todo = steps.filter((s) => !s.done);
  const next = todo[0];
  const doneCount = steps.length - todo.length;
  const pct = steps.length ? Math.round((doneCount / steps.length) * 100) : 0;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <PageHeader
        title={orgName}
        description={<>Signed in as {email} <Badge variant="outline" className="ml-1 align-middle">{ROLE_LABEL[role]}</Badge><span className="mt-1 block">{ROLE_BLURB[role]}</span></>}
        actions={<>
          {can(role, "keys.manage") && <Button variant="outline" asChild><Link href="/keys"><KeyRound aria-hidden />Create API key</Link></Button>}
          {can(role, "billing.view") && <Button asChild><Link href="/billing"><Plus aria-hidden />Top up credits</Link></Button>}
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
        <div className="pilot-card grid grid-cols-2 gap-x-4 gap-y-5 rounded-xl p-5 lg:grid-cols-4" aria-label="Tokens this month" role="group">
          {([
            [ArrowDownToLine, "Input tokens", count(usage.promptTokens)],
            [ArrowUpFromLine, "Output tokens", count(usage.completionTokens)],
            [Database, "Cached tokens", count(usage.cachedTokens)],
            [Trophy, "Top model", usage.topModel ?? "—"],
          ] as [LucideIcon, string, string][]).map(([Icon, label, v]) => (
            <div key={label} className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase"><Icon aria-hidden className="size-3.5" />{label}</div>
              <div className="mt-1 truncate font-mono text-xl font-semibold tabular-nums">{v}</div>
            </div>
          ))}
        </div>
      )}

      {steps.length > 0 && (
        <Card>
          <CardHeader className="gap-3">
            <div className="flex items-baseline justify-between gap-4">
              <CardTitle>{todo.length === 0 ? "You're all set" : "Get started"}</CardTitle>
              <span className="font-mono text-sm text-muted-foreground">{doneCount}/{steps.length}</span>
            </div>
            <Progress value={pct} aria-label="Setup progress" className="h-1.5" />
            <CardDescription>
              {todo.length === 0 ? "Every setup step is done." : `${doneCount} of ${steps.length} steps done. Next: ${lowerFirst(next.title)}.`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ol className="flex flex-col gap-1" aria-label="Setup steps">
              {steps.map((s, i) => {
                const isNext = s === next;
                return (
                  <li key={s.id} data-testid={`step-${s.id}`} data-done={s.done} className={`flex flex-col gap-2 rounded-lg p-3 sm:flex-row sm:items-start sm:gap-3 ${isNext ? "bg-secondary" : ""}`}>
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <span aria-hidden className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full font-mono text-xs ${s.done ? "bg-primary text-primary-foreground" : "border text-muted-foreground"}`}>{s.done ? "✓" : i + 1}</span>
                      <div className="min-w-0 flex-1">
                        <div className={`text-sm font-medium ${s.done ? "text-muted-foreground line-through" : ""}`}>{s.title}<span className="sr-only">{s.done ? " (done)" : ""}</span></div>
                        {!s.done && <p className="mt-0.5 text-sm text-muted-foreground">{s.help}</p>}
                      </div>
                    </div>
                    {!s.done && <Link href={s.href} className={`ml-9 shrink-0 text-sm underline-offset-4 hover:underline sm:ml-0 ${isNext ? "font-medium" : "text-muted-foreground"}`}>{s.cta} →</Link>}
                  </li>
                );
              })}
            </ol>
          </CardContent>
        </Card>
      )}

      {steps.length === 0 && <p className="text-sm text-muted-foreground">Nothing to set up for your role. Use the menu to look around.</p>}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        {can(role, "keys.manage") && (
          <Card>
            <CardHeader>
              <CardTitle>Quick start</CardTitle>
              <CardDescription>Use the OpenAI SDK or plain HTTP. Change the address, keep your code.</CardDescription>
            </CardHeader>
            <CardContent><QuickStart baseUrl={gatewayUrl} /></CardContent>
          </Card>
        )}
        <Card className={can(role, "keys.manage") ? "" : "lg:col-span-2"}>
          <CardHeader>
            <CardTitle>Quick actions</CardTitle>
            <CardDescription>Jump straight to common tasks.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
              {ACTIONS.filter((a) => a.show(role)).map((a) => (
                <li key={a.href}>
                  <Link href={a.href} className="pilot-card pilot-lift flex items-center gap-3 rounded-lg p-3 text-sm font-medium">
                    <IconCircle icon={a.icon} className="size-9" />{a.label}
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
