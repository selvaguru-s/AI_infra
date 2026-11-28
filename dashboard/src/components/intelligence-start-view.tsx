"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Check, Circle, CircleHelp } from "lucide-react";
import { updateLogSettings } from "@/app/(app)/actions";
import { saveMonitor } from "@/app/(app)/quality-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { progressText, type Goal, type GoalAction, type GoalStep } from "@/lib/goals";
import { emptyMonitor } from "@/lib/quality-math";

export const STARTER_MONITOR = "Starter quality check";

/** "Start here" (I3): four goals as short checklists. Nothing happens by itself: each action opens a dialog that says what it will do. */
export function IntelligenceStartView({ projectName, orgId, goals, retentionDays, judgeModel, canSettings, canMonitor }: {
  projectName: string; orgId: string; goals: Goal[]; retentionDays: number; judgeModel: string | null; canSettings: boolean; canMonitor: boolean;
}) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [dialog, setDialog] = useState<GoalAction | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const bodiesOn = goals.flatMap((g) => g.steps).find((s) => s.id === "bodies")?.done === true;

  const close = () => { setDialog(null); setErr(null); };
  const run = (fn: () => Promise<{ ok: boolean; message?: string; error?: string }>) => start(async () => {
    const r = await fn();
    if (r.ok) { setFlash({ kind: "success", text: r.message ?? "Done." }); close(); router.refresh(); } else setErr(r.error ?? "Something went wrong. Try again.");
  });
  const turnOnBodies = () => run(() => updateLogSettings(orgId, true, retentionDays));
  const startMonitor = () => run(() => saveMonitor(null, { ...emptyMonitor(), name: STARTER_MONITOR, judgeModel: judgeModel ?? emptyMonitor().judgeModel }));

  function actionFor(s: GoalStep) {
    if (!s.action) return null;
    const allowed = s.action === "store-bodies" ? canSettings : canMonitor;
    if (!allowed) return <span className="text-muted-foreground">{s.action === "store-bodies" ? "Ask an owner or an admin to turn this on." : "Ask an owner, admin or developer to add it."}</span>;
    return <Button size="sm" variant="outline" onClick={() => { setErr(null); setDialog(s.action!); }}>{s.action === "store-bodies" ? "Turn on…" : "Start a monitor…"}</Button>;
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader title="Start here" description={`Project: ${projectName} · pick what you want to achieve and follow its short checklist. Nothing here changes by itself: every action asks first and says what it will do.`} />
      <FlashAlert flash={flash} />
      <div className="grid gap-4 md:grid-cols-2">
        {goals.map((g) => (
          <Card key={g.id} data-testid="goal" data-goal={g.id} data-done={g.doneCount}>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>{g.title}</CardTitle>
                <Badge variant="outline" data-testid="goal-progress">{g.allDone ? "All done" : progressText(g)}</Badge>
              </div>
              <CardDescription>{g.summary}</CardDescription>
            </CardHeader>
            <CardContent>
              <ol className="flex flex-col gap-3 text-sm">
                {g.steps.map((s) => (
                  <li key={s.id} data-testid="goal-step" data-step={s.id} data-done={s.done} className="flex items-start gap-2">
                    {s.done ? <Check className="mt-0.5 size-4 shrink-0" aria-hidden /> : s.unknown ? <CircleHelp className="mt-0.5 size-4 shrink-0" aria-hidden /> : <Circle className="mt-0.5 size-4 shrink-0" aria-hidden />}
                    <div className="flex flex-col gap-1.5">
                      <span><b>{s.done ? "Done" : s.unknown ? "Could not check" : "Not yet"}:</b> {s.text}{s.progress ? <span className="text-muted-foreground"> ({s.progress})</span> : null}</span>
                      {!s.done && !s.unknown && (
                        <span className="flex flex-wrap items-center gap-2">
                          {actionFor(s)}
                          {s.link && <Link href={s.link.href} className="underline">{s.link.label}</Link>}
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>
        ))}
      </div>

      <Dialog isOpen={dialog === "store-bodies"} onClose={close} title="Save prompts and answers?"
        footer={<><Button variant="outline" onClick={close} disabled={pending}>Cancel</Button><Button onClick={turnOnBodies} disabled={pending}>Turn on</Button></>}>
        <div className="flex flex-col gap-3 text-sm">
          <p>The gateway will keep the <b>text of your prompts and answers</b> in your logs for <b>{retentionDays} days</b>, so quality monitors and datasets can read them.</p>
          <p>This can include personal data your users type. It applies to the whole organization. You can turn it off, or change how long it is kept, any time in <Link className="underline" href="/settings">Settings</Link>.</p>
          {err && <p role="alert" className="font-medium">{err}</p>}
        </div>
      </Dialog>

      <Dialog isOpen={dialog === "starter-monitor"} onClose={close} title="Start a quality monitor?"
        footer={<><Button variant="outline" onClick={close} disabled={pending}>Cancel</Button><Button onClick={startMonitor} disabled={pending || !bodiesOn || !judgeModel}>Start the monitor</Button></>}>
        <div className="flex flex-col gap-3 text-sm">
          <p>This creates a monitor named <b>{STARTER_MONITOR}</b> in project <b>{projectName}</b>:</p>
          <ul className="list-disc pl-5">
            <li>A judge model (<b>{judgeModel ?? "none available"}</b>) scores <b>1%</b> of your answers, judged for correctness.</li>
            <li>It spends <b>at most $1 a day</b> (about $30 a month at the most). It stops for the day when the limit is reached.</li>
            <li>You can pause, change or delete it any time on the <Link className="underline" href="/quality">Quality</Link> page.</li>
          </ul>
          {!bodiesOn && <p role="status" className="font-medium">First turn on saving prompts and answers (the step above), because a monitor reads them.</p>}
          {!judgeModel && <p role="status" className="font-medium">No model is available to act as the judge yet.</p>}
          {err && <p role="alert" className="font-medium">{err}</p>}
        </div>
      </Dialog>
    </div>
  );
}
