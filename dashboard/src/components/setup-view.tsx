"use client";

import Link from "next/link";
import { CardContent, Card, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { PageHeader } from "@gateway/ui/components/page-header";
import { lowerFirst, stepsFor } from "@/lib/setup-steps";
import type { Role } from "@/lib/roles";

/** The "Get started" page: the setup steps this role can do, with progress. */
export function SetupView({ role, projects, keys, used, credit }: { role: Role; projects: number; keys: number; used: boolean; credit: boolean }) {
  const steps = stepsFor(role, { projects, keys, used, credit });
  const todo = steps.filter((s) => !s.done);
  const next = todo[0];
  const doneCount = steps.length - todo.length;
  const pct = steps.length ? Math.round((doneCount / steps.length) * 100) : 0;
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <PageHeader title="Get started" description="A short checklist to get your first request through the gateway. Each step says what to do and takes you there." />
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
      {steps.length === 0 && <p className="text-sm text-muted-foreground">Nothing to set up for your role. Use the menu to look around.</p>}
    </div>
  );
}
