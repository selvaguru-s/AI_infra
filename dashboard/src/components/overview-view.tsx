"use client";

import Link from "next/link";
import { Card, Chip } from "@heroui/react";
import { can, ROLE_BLURB, ROLE_LABEL, type Role } from "@/lib/roles";

type Step = { id: string; title: string; help: string; done: boolean; href: string; cta: string };

/** The setup steps THIS role can actually do, in order. */
function stepsFor(role: Role, p: { projects: number; keys: number; used: boolean; credit: boolean }): Step[] {
  const steps: Step[] = [];
  if (can(role, "projects.manage") || (can(role, "projects.view") && p.projects > 0)) {
    steps.push({ id: "project", title: "Create a project", help: "A project groups your API keys, limits and logs, for example one per app or environment.", done: p.projects > 0, href: "/projects", cta: "Create a project" });
  }
  if (can(role, "keys.manage")) {
    steps.push({ id: "key", title: "Create an API key", help: "Your app uses this key instead of the AI providers' own keys. It is shown once, so copy it.", done: p.keys > 0, href: "/keys", cta: "Create a key" });
    steps.push({ id: "request", title: "Send your first request", help: "Try a model in the Playground without any code, or point an OpenAI or Anthropic SDK at the gateway with your key (the API keys page has an example).", done: p.used, href: "/playground", cta: "Open the Playground" });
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

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">{orgName}</h1>
        <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
          Signed in as {email} <Chip size="sm" color="accent">{ROLE_LABEL[role]}</Chip>
        </p>
        <p className="mt-1 text-sm text-muted">{ROLE_BLURB[role]}</p>
      </div>

      {steps.length > 0 && (
        <Card>
          <Card.Header>
            <Card.Title>{todo.length === 0 ? "You're all set" : "Get started"}</Card.Title>
            <Card.Description>
              {todo.length === 0 ? "Every setup step is done." : `${doneCount} of ${steps.length} steps done. Next: ${next.title.toLowerCase()}.`}
            </Card.Description>
          </Card.Header>
          <Card.Content>
            <ol className="flex flex-col gap-3" aria-label="Setup steps">
              {steps.map((s, i) => {
                const isNext = s === next;
                return (
                  <li key={s.id} data-testid={`step-${s.id}`} data-done={s.done} className={`flex items-start gap-3 rounded-lg p-3 ${isNext ? "bg-accent/10" : ""}`}>
                    <span aria-hidden className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium ${s.done ? "bg-success text-success-foreground" : "border border-border text-muted"}`}>{s.done ? "✓" : i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <div className={`text-sm font-medium ${s.done ? "text-muted line-through" : ""}`}>{s.title}<span className="sr-only">{s.done ? " (done)" : ""}</span></div>
                      {!s.done && <p className="mt-0.5 text-sm text-muted">{s.help}</p>}
                    </div>
                    {!s.done && <Link href={s.href} className={`shrink-0 text-sm ${isNext ? "font-medium text-accent" : "text-muted"} hover:underline`}>{s.cta} →</Link>}
                  </li>
                );
              })}
            </ol>
          </Card.Content>
        </Card>
      )}

      {steps.length === 0 && <p className="text-sm text-muted">Nothing to set up for your role. Use the menu to look around.</p>}

      <div className="grid gap-4 sm:grid-cols-3">
        {can(role, "projects.view") && (
          <Card>
            <Card.Header><Card.Description>Projects</Card.Description><Card.Title>{projects}</Card.Title></Card.Header>
            <Card.Content><Link href="/projects" className="text-sm text-accent hover:underline">Manage projects</Link></Card.Content>
          </Card>
        )}
        <Card>
          <Card.Header><Card.Description>Members</Card.Description><Card.Title>{members}</Card.Title></Card.Header>
          <Card.Content><Link href="/members" className="text-sm text-accent hover:underline">View members and roles</Link></Card.Content>
        </Card>
        {can(role, "billing.view") && (
          <Card>
            <Card.Header><Card.Description>Credit balance</Card.Description><Card.Title>${(balanceMicro / 1e6).toFixed(2)}</Card.Title></Card.Header>
            <Card.Content><Link href="/billing" className="text-sm text-accent hover:underline">Billing</Link></Card.Content>
          </Card>
        )}
      </div>
    </div>
  );
}
