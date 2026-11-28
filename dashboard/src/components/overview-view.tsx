"use client";

import Link from "next/link";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { PageHeader } from "@gateway/ui/components/page-header";
import { StatCard } from "@/components/stat-card";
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

export function OverviewView({ orgName, email, role, projects, members, keys, used, credit, balanceMicro }: {
  orgName: string; email: string; role: Role; projects: number; members: number; keys: number; used: boolean; credit: boolean; balanceMicro: number;
}) {
  const steps = stepsFor(role, { projects, keys, used, credit });
  const todo = steps.filter((s) => !s.done);
  const next = todo[0];
  const doneCount = steps.length - todo.length;
  const pct = steps.length ? Math.round((doneCount / steps.length) * 100) : 0;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <PageHeader
        title={orgName}
        description={<>Signed in as {email} <Badge variant="outline" className="ml-1 align-middle">{ROLE_LABEL[role]}</Badge><span className="mt-1 block">{ROLE_BLURB[role]}</span></>}
      />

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

      <div className="grid gap-4 sm:grid-cols-3">
        {can(role, "projects.view") && <StatCard label="Projects" value={projects} href="/projects" linkText="Manage projects" />}
        <StatCard label="Members" value={members} href="/members" linkText="View members and roles" />
        {can(role, "billing.view") && <StatCard label="Credit balance" value={`$${(balanceMicro / 1e6).toFixed(2)}`} href="/billing" linkText="Billing" />}
      </div>
    </div>
  );
}
