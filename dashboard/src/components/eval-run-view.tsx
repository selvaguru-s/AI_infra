"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { cancelEvalRun, deleteEvalRun } from "@/app/(app)/evals-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { ProgressBar, statusTone, useLiveProgress, useThrottledRefresh } from "@/components/evals-view";
import { TableFrame, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import type { ItemMessage } from "@/lib/dataset-filter";
import { clip, questionOf } from "@/lib/datasets";
import { bestCandidate, isFinal, msText, scoreText, STATUS_LABEL, usdText, verdictShares, type ReportRow, type RunStatus } from "@/lib/eval-report";
import { BUILTIN_RUBRICS } from "@/lib/eval-rubrics";

export type RunDetail = {
  id: string; name: string | null; dataset: string; datasetId: string; candidates: string[]; judge: string; rubricKind: string; rubricText: string; compare: boolean; maxCostUsd: number | null;
  estimate: { totalUsd?: number; lowUsd?: number; highUsd?: number }; status: RunStatus; done: number; total: number;
  totals: { cost_usd?: number; judge_cost_usd?: number; errors?: number; judge_errors?: number }; error: string | null; createdAt: string; finishedAt: string | null;
};
export type WorstItem = {
  id: string; worst: number; avg: number; messages: ItemMessage[]; original: string | null; expected: string | null;
  answers: { model: string; answer: string | null; score: number | string | null; reason: string | null; verdict: string | null; error: string | null; judge_error: string | null; cost_usd: number | string; latency_ms: number | null }[];
};

const pctText = (v: number) => `${Math.round(v * 100)}%`;

export function EvalRunView({ run, report, worst, canManage }: { run: RunDetail; report: ReportRow[]; worst: WorstItem[]; canManage: boolean }) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [last, setLast] = useState(run.done);
  const refresh = useThrottledRefresh(router);
  // while the run is open: new results redraw the report (at most every few seconds); when it finishes, redraw until the page shows it as final
  const live = useLiveProgress(isFinal(run.status) ? [] : [run.id], refresh, (rows) => {
    const r = rows[0];
    if (r && r.progress_done !== last) { setLast(r.progress_done); refresh(); }
  });
  const l = live[run.id];
  const status = (l?.status ?? run.status) as RunStatus;
  const done = l?.progress_done ?? run.done;
  const finished = isFinal(status);
  const cost = l?.costUsd ?? Number(run.totals.cost_usd ?? 0) + Number(run.totals.judge_cost_usd ?? 0);
  const best = bestCandidate(report);
  const rubricLabel = run.rubricKind === "custom" ? "your own rubric" : `${BUILTIN_RUBRICS[run.rubricKind as keyof typeof BUILTIN_RUBRICS]?.label ?? run.rubricKind} rubric`;
  const error = l?.error ?? run.error;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <PageHeader
        title={run.name || "Evaluation"}
        description={<>{run.dataset} · {run.candidates.length} model{run.candidates.length === 1 ? "" : "s"} · judged by {run.judge} ({rubricLabel}{run.compare ? ", compared with the logged answers" : ""}). <Link href="/evals" className="link">All evaluations</Link></>}
        actions={<>
          <Button asChild variant="outline"><a href={`/evals/${run.id}/csv`} download>Download CSV</a></Button>
          {canManage && !finished && <Button variant="outline" disabled={pending} onClick={() => start(async () => { const r = await cancelEvalRun(run.id); setFlash(r.ok ? { kind: "success", text: r.message } : { kind: "danger", text: r.error }); })}>Cancel run</Button>}
          {canManage && finished && <Button variant="outline" className="text-[color:var(--destructive-text)]" onClick={() => setConfirmDelete(true)}>Delete run</Button>}
        </>}
      />
      <FlashAlert flash={flash} />

      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-xl border bg-card p-4">
        <Tone tone={statusTone(status)} className="text-sm" >{STATUS_LABEL[status] ?? status}</Tone>
        <span data-testid="run-status" data-status={status} className="sr-only">{status}</span>
        <ProgressBar done={done} total={l?.progress_total ?? run.total} label="Run progress" />
        <span className="text-sm" data-testid="run-cost" data-usd={cost}>Cost so far <b className="font-mono">{usdText(cost)}</b>{run.estimate.totalUsd ? <span className="text-muted-foreground"> of about {usdText(run.estimate.totalUsd)}{run.maxCostUsd ? `, stops at ${usdText(run.maxCostUsd)}` : ""}</span> : null}</span>
      </div>
      {error && <p role="alert" data-testid="run-error" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">{error}</p>}

      <section aria-labelledby="cand-h" className="flex flex-col gap-3">
        <h2 id="cand-h" className="text-lg font-semibold">Models compared</h2>
        {report.every((r) => r.results === 0) ? (
          <p className="text-sm text-muted-foreground">{finished ? "No results were recorded." : "Results appear here as the run progresses."}</p>
        ) : (
          <TableFrame>
            <Table aria-label="Models compared">
              <TableHeader>
                <TableRow>
                  <TableHead>Model</TableHead><TableHead className="text-right">Answered</TableHead><TableHead className="text-right">Average score</TableHead><TableHead>Against the logged answer</TableHead>
                  <TableHead className="text-right">Errors</TableHead><TableHead className="text-right">Cost per request</TableHead><TableHead className="text-right">Total cost</TableHead>
                  <TableHead className="text-right">Median speed</TableHead><TableHead className="text-right">Slowest 5%</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {report.map((r) => {
                  const v = verdictShares(r);
                  return (
                    <TableRow key={r.model} data-testid="report-row" data-model={r.model} data-results={r.results} data-answered={r.answered} data-errors={r.errors} data-scored={r.scored} data-judge-errors={r.judgeErrors}
                      data-avg={r.avgScore ?? ""} data-wins={r.wins} data-ties={r.ties} data-losses={r.losses} data-cost={r.costUsd} data-judge-cost={r.judgeCostUsd} data-p50={r.p50 ?? ""} data-p95={r.p95 ?? ""}>
                      <TableCell className="font-medium">{r.model}{best === r.model && <Tone tone="good" className="ml-2">Best score</Tone>}</TableCell>
                      <TableCell className="text-right font-mono">{r.answered} of {r.results}</TableCell>
                      <TableCell className="text-right font-mono" data-testid="avg-score">{scoreText(r.avgScore)}{r.judgeErrors > 0 && <div className="text-xs text-muted-foreground">{r.scored} scored</div>}</TableCell>
                      <TableCell>{v.total ? <span className="font-mono text-sm">{r.wins} win · {r.ties} tie · {r.losses} loss<span className="block text-xs text-muted-foreground">{pctText(v.win)} / {pctText(v.tie)} / {pctText(v.loss)}</span></span> : <span className="text-muted-foreground">—</span>}</TableCell>
                      <TableCell className="text-right font-mono">{r.errors}{r.judgeErrors > 0 && <div className="text-xs text-muted-foreground">+{r.judgeErrors} unscored</div>}</TableCell>
                      <TableCell className="text-right font-mono">{usdText(r.costPerRequest)}</TableCell>
                      <TableCell className="text-right font-mono">{usdText(r.costUsd)}</TableCell>
                      <TableCell className="text-right font-mono">{msText(r.p50)}</TableCell>
                      <TableCell className="text-right font-mono">{msText(r.p95)}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableFrame>
        )}
        <p className="text-xs text-muted-foreground">Scores are 0 to 1. Averages count only answers the judge scored. Speeds count only answers that succeeded. Costs are what each model call cost; judging cost is in “Cost so far”.</p>
      </section>

      {worst.length > 0 && (
        <section aria-labelledby="worst-h" className="flex flex-col gap-3">
          <h2 id="worst-h" className="text-lg font-semibold">Where models did worst</h2>
          <p className="text-sm text-muted-foreground">The {worst.length} test case{worst.length === 1 ? "" : "s"} with the lowest single score, with every model&rsquo;s answer side by side.</p>
          <ol className="flex flex-col gap-4">
            {worst.map((w) => (
              <li key={w.id} data-testid="worst-item" data-item={w.id} data-worst={w.worst} data-avg={w.avg} className="flex flex-col gap-3 rounded-xl border bg-card p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2"><p className="text-sm font-medium">{clip(questionOf(w.messages), 240)}</p><span className="text-xs text-muted-foreground">lowest score {scoreText(w.worst)}</span></div>
                {(w.expected || w.original) && (
                  <div className="grid gap-3 text-sm sm:grid-cols-2">
                    {w.expected && <div><p className="text-xs font-medium text-muted-foreground">Answer we want</p><p className="whitespace-pre-wrap">{clip(w.expected, 600)}</p></div>}
                    {w.original && <div><p className="text-xs font-medium text-muted-foreground">Answer we got before</p><p className="whitespace-pre-wrap">{clip(w.original, 600)}</p></div>}
                  </div>
                )}
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {w.answers.map((a) => (
                    <div key={a.model} data-testid="worst-answer" data-model={a.model} data-score={a.score ?? ""} className="flex flex-col gap-1.5 rounded-lg border p-3 text-sm">
                      <div className="flex items-center justify-between gap-2"><b>{a.model}</b><span className="font-mono">{a.score === null ? "unscored" : scoreText(Number(a.score))}{a.verdict && <Tone className="ml-2">{a.verdict}</Tone>}</span></div>
                      {a.error ? <p className="text-destructive">{a.error}</p> : <p className="whitespace-pre-wrap">{clip(a.answer, 600) || "—"}</p>}
                      {a.reason && <p className="text-xs text-muted-foreground">Judge: {a.reason}</p>}
                      {a.judge_error && <p className="text-xs text-muted-foreground">Not scored: {a.judge_error}</p>}
                    </div>
                  ))}
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}

      <Dialog isOpen={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete this run?"
        footer={<><Button variant="outline" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="destructive" disabled={pending} onClick={() => start(async () => { const r = await deleteEvalRun(run.id); if (r.ok) router.push("/evals"); else { setConfirmDelete(false); setFlash({ kind: "danger", text: r.error }); } })}>Delete run</Button></>}>
        <p className="text-sm">The run and all its results are removed. The dataset stays frozen.</p>
      </Dialog>
    </div>
  );
}
