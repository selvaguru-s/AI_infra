"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ClipboardCheck } from "lucide-react";
import { evalProgress, type RunProgress } from "@/app/(app)/evals-actions";
import { EmptyState } from "@/components/empty-state";
import { TableFrame, Tone } from "@gateway/ui/components/form";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { isFinal, progressPct, STATUS_LABEL, usdText, type RunStatus } from "@/lib/eval-report";
import { ReadinessCard } from "@/components/readiness-card";
import type { Step } from "@/lib/readiness";

export type RunRow = {
  id: string; name: string | null; candidates: string[]; judge_model: string; rubric_kind: string; status: RunStatus; progress_done: number; progress_total: number;
  totals: { cost_usd?: number; judge_cost_usd?: number } | null; estimate: { totalUsd?: number } | null; error: string | null; created_at: string; dataset: string;
};

export function statusTone(s: string): "good" | "warn" | "bad" | "neutral" {
  return s === "done" ? "good" : s === "failed" ? "bad" : s === "cancelled" ? "warn" : "neutral";
}

/** A thin progress bar with an accessible name and numbers. */
export function ProgressBar({ done, total, label }: { done: number; total: number; label: string }) {
  const pct = progressPct(done, total);
  return (
    <div className="flex min-w-32 flex-col gap-1">
      <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} className="h-2 overflow-hidden rounded-full bg-secondary">
        <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
      </div>
      <span className="font-mono text-xs text-muted-foreground" data-testid="progress-text">{done} of {total}</span>
    </div>
  );
}

/**
 * router.refresh() that cannot pile up: a server render takes a moment (several database calls), and a new refresh started before the
 * last one finished cancels it, so refreshing on every poll could keep the page from ever redrawing. At most one per `ms`.
 */
export function useThrottledRefresh(router: { refresh: () => void }, ms = 5000): () => void {
  const at = useRef(0);
  return () => {
    const now = Date.now();
    if (now - at.current < ms) return;
    at.current = now;
    router.refresh();
  };
}

/** Polls the live progress of the runs that are not finished and refreshes the page when one finishes. */
export function useLiveProgress(ids: string[], onFinished: () => void, onTick?: (p: RunProgress[]) => void): Record<string, RunProgress> {
  const [live, setLive] = useState<Record<string, RunProgress>>({});
  const key = ids.join(",");
  const seen = useRef<Record<string, string>>({});
  useEffect(() => {
    if (ids.length === 0) return;
    let stop = false;
    const tick = async () => {
      try {
        const rows = await evalProgress(ids);
        if (stop) return;
        setLive((l) => ({ ...l, ...Object.fromEntries(rows.map((r) => [r.id, r])) }));
        onTick?.(rows);
        if (rows.some((r) => isFinal(r.status))) onFinished();
        for (const r of rows) seen.current[r.id] = r.status;
      } catch { /* the next tick tries again */ }
    };
    tick();
    const t = setInterval(tick, 2000);
    return () => { stop = true; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return live;
}

export function EvalsView({ runs, project, canManage, readiness }: { readiness?: Step[]; runs: RunRow[]; project: { id: string; name: string } | null; canManage: boolean }) {
  const router = useRouter();
  const open = runs.filter((r) => !isFinal(r.status)).map((r) => r.id);
  const refresh = useThrottledRefresh(router);
  const live = useLiveProgress(open, refresh);

  if (!project) {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">Evaluations</h1>
        <p className="mt-2 text-sm text-muted-foreground">Evaluations belong to a project. <Link href="/projects" className="link">Create a project</Link> first.</p>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader
        title="Evaluations"
        description={<>Run a dataset through several models and let a judge score the answers, so you can see which model is good enough and how much it costs before you switch. Showing project <b className="text-foreground">{project.name}</b>.</>}
        actions={canManage ? <Button asChild><Link href="/evals/new">New evaluation</Link></Button> : undefined}
      />
      <ReadinessCard steps={readiness} page="evals" />
      <TableFrame>
        <Table aria-label="Evaluation runs">
          <TableHeader><TableRow><TableHead>Run</TableHead><TableHead>Models</TableHead><TableHead>Status</TableHead><TableHead>Progress</TableHead><TableHead className="text-right">Cost so far</TableHead><TableHead>Started</TableHead></TableRow></TableHeader>
          <TableBody>
            {runs.length === 0 && (
              <TableRow><TableCell colSpan={6}><EmptyState icon={ClipboardCheck} title="No evaluations yet" hint="Build a dataset first, then start an evaluation to compare models on it." action={canManage ? <Button asChild size="sm" variant="outline"><Link href="/evals/new">New evaluation</Link></Button> : undefined} /></TableCell></TableRow>
            )}
            {runs.map((r) => {
              const l = live[r.id];
              const status = (l?.status ?? r.status) as RunStatus;
              const done = l?.progress_done ?? r.progress_done, total = l?.progress_total ?? r.progress_total;
              const cost = l?.costUsd ?? Number(r.totals?.cost_usd ?? 0) + Number(r.totals?.judge_cost_usd ?? 0);
              return (
                <TableRow key={r.id} data-testid="run-row" data-id={r.id} data-status={status}>
                  <TableCell className="font-medium"><Link href={`/evals/${r.id}`} className="link">{r.name || "Evaluation"}</Link><div className="text-xs font-normal text-muted-foreground">{r.dataset}</div></TableCell>
                  <TableCell className="min-w-40 max-w-xs whitespace-normal break-words text-sm">{r.candidates.join(", ")}<div className="text-xs text-muted-foreground">judge: {r.judge_model}</div></TableCell>
                  <TableCell><Tone tone={statusTone(status)}>{STATUS_LABEL[status] ?? status}</Tone></TableCell>
                  <TableCell><ProgressBar done={done} total={total} label={`Progress of ${r.name || "evaluation"}`} /></TableCell>
                  <TableCell className="text-right font-mono">{usdText(cost)}{r.estimate?.totalUsd ? <div className="text-xs text-muted-foreground">of about {usdText(r.estimate.totalUsd)}</div> : null}</TableCell>
                  <TableCell className="text-muted-foreground">{new Date(r.created_at).toLocaleString()}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>
    </div>
  );
}
