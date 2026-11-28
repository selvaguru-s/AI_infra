"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Shuffle } from "lucide-react";
import { Dialog } from "@gateway/ui/components/dialog";
import { EmptyState } from "@/components/empty-state";
import { SimpleSelect, TableFrame, Tone } from "@gateway/ui/components/form";
import { PageHeader } from "@gateway/ui/components/page-header";
import { RoutingDetail } from "@/components/routing-detail";
import { StatCard } from "@/components/stat-card";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { summarizeCascade, type CascadeRow } from "@/lib/cascade-math";
import { failedOver, summarize, type RoutingRow } from "@/lib/routing-math";
import { useCaseLabel } from "@/lib/usecase";
import { UseInCode } from "@/components/use-in-code";
import { ReadinessCard } from "@/components/readiness-card";
import type { Step } from "@/lib/readiness";

export function RoutingView({ project, days, rows, total, cascade, error, readiness }: {
  readiness?: Step[];
  project: { id: string; name: string } | null; days: number; rows: RoutingRow[] | null; total: number; cascade: { rows: CascadeRow[]; total: number } | null; error: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState<RoutingRow | null>(null);
  const sum = rows ? summarize(rows) : null;
  const cs = cascade && cascade.total > 0 ? summarizeCascade(cascade.rows) : null;
  const share = (n: number) => (sum && sum.requests ? `${Math.round((n / sum.requests) * 100)}%` : "0%");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Auto routing"
        description={`How requests sent with model “auto” were routed${project ? ` in ${project.name}` : ""}: the task found, the score of every model, and why the others were left out.`}
        actions={<Button asChild variant="outline"><Link href="/rules">Try a prompt</Link></Button>}
      />
      <ReadinessCard steps={readiness} page="routing" />
      <UseInCode kind="auto" collapsed opts={{ goal: "balanced" }} intro={<>Requests only show up here when your code sends <code>model: &quot;auto&quot;</code> (or uses an agent set to automatic). The goal header is optional.</>} />
      <div className="flex flex-wrap items-end gap-2">
        <SimpleSelect label="Period" value={String(days)} onChange={(v) => router.push(`/routing?days=${v}`)} items={[["1", "Last 24 hours"], ["7", "Last 7 days"], ["30", "Last 30 days"]]} showLabel className="w-48" />
      </div>
      {error && <p role="alert" className="rounded-lg border border-destructive/40 p-3 text-sm text-destructive">{error}</p>}
      {!project && <div className="rounded-xl border"><EmptyState icon={Shuffle} title="Select a project" hint="Routing decisions are shown per project. Choose one in the sidebar." /></div>}
      {project && rows && rows.length === 0 && (
        <div className="rounded-xl border"><EmptyState icon={Shuffle} title="No auto-routed requests yet" hint="Send a request with model “auto”, or use an agent in automatic mode, and each decision shows up here." /></div>
      )}
      {cs && cascade && (
        <section className="flex flex-col gap-3" aria-labelledby="cascade-heading" data-testid="cascade-summary">
          <div>
            <h2 id="cascade-heading" className="text-base font-semibold">Cheaper model first</h2>
            <p className="text-sm text-muted-foreground">Requests of agents that try a cheaper model first. A rejected cheap answer is thrown away, but it is paid for.</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label="Cascade requests" value={<span data-testid="cascade-total" data-value={cascade.total}>{cascade.total.toLocaleString()}</span>} />
            <StatCard label="Cheap answer kept" value={<span data-testid="cascade-accepted" data-value={cs.accepted}>{cs.requests ? `${Math.round((cs.accepted / cs.requests) * 100)}%` : "0%"}</span>} />
            <StatCard label="Moved to the normal model" value={<span data-testid="cascade-escalated" data-value={cs.escalated}>{cs.escalated}</span>} />
            <StatCard label="Paid for thrown-away answers" value={<span data-testid="cascade-wasted" data-value={cs.wastedUsd}>${cs.wastedUsd < 0.01 ? cs.wastedUsd.toFixed(6) : cs.wastedUsd.toFixed(2)}</span>} />
          </div>
          {cs.byCheck.length > 0 && (
            <ul className="flex flex-wrap gap-2" aria-label="Why cheap answers were rejected">
              {cs.byCheck.map((c) => <li key={c.check} data-testid="cascade-reason" data-check={c.check} data-requests={c.requests} className="rounded-full border px-3 py-1 text-sm">{({ empty: "Empty", refusal: "Refused", json: "Not valid JSON", error: "Cheap model failed" } as Record<string, string>)[c.check] ?? c.check} · {c.requests}</li>)}
            </ul>
          )}
          {cascade.total > cascade.rows.length && <p className="text-sm text-muted-foreground">Based on the newest {cascade.rows.length} of {cascade.total.toLocaleString()} requests in this period.</p>}
        </section>
      )}
      {sum && rows && rows.length > 0 && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label="Auto requests" value={<span data-testid="routing-total" data-value={total}>{total.toLocaleString()}</span>} />
            <StatCard label="Models used" value={<span data-testid="routing-models">{sum.byModel.length}</span>} />
            <StatCard label="Kept by session" value={<span data-testid="routing-sticky" data-value={sum.sticky}>{share(sum.sticky)}</span>} />
            <StatCard label="Moved to the next model" value={<span data-testid="routing-failovers" data-value={sum.failovers}>{sum.failovers}</span>} />
          </div>
          <ul className="flex flex-wrap gap-2" aria-label="Requests per chosen model">
            {sum.byModel.map((m) => <li key={m.model} data-testid="routing-model-count" data-model={m.model} data-requests={m.requests} className="rounded-full border px-3 py-1 text-sm"><code>{m.model}</code> · {m.requests}</li>)}
          </ul>
          <TableFrame>
            <Table aria-label="Auto routing decisions">
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead><TableHead>Task</TableHead><TableHead>Goal</TableHead><TableHead>Chosen</TableHead><TableHead>Answered by</TableHead>
                  <TableHead>Agent</TableHead><TableHead className="text-right">Candidates</TableHead><TableHead><span className="sr-only">Details</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.requestId} data-testid="routing-row" data-request={r.requestId} data-chosen={r.decision?.chosen ?? ""} data-served={r.servedModel} data-task={r.decision?.task ?? ""} data-goal={r.decision?.goal ?? ""}>
                    <TableCell className="whitespace-nowrap text-muted-foreground">{r.at.slice(0, 19)}</TableCell>
                    <TableCell>{r.decision ? useCaseLabel(r.decision.task === "general" ? "" : r.decision.task) : "—"}</TableCell>
                    <TableCell>{r.decision?.goal ?? "—"}</TableCell>
                    <TableCell>
                      <code>{r.decision?.chosen ?? "—"}</code>
                      {r.decision?.sticky && <> <Tone tone="neutral">Same session</Tone></>}
                    </TableCell>
                    <TableCell>
                      <code>{r.servedModel || "—"}</code>
                      {failedOver(r) && <> <Tone tone="warn">Next model</Tone></>}
                      {r.status >= 400 && <> <Tone tone="bad">{r.status}</Tone></>}
                    </TableCell>
                    <TableCell>{r.agent || <span className="text-muted-foreground">—</span>}</TableCell>
                    <TableCell className="text-right font-mono">{r.decision ? r.decision.ranked.length + r.decision.dropped.length : "—"}</TableCell>
                    <TableCell className="text-right"><Button size="sm" variant="outline" disabled={!r.decision} onClick={() => setOpen(r)} aria-label={`Details of request ${r.requestId}`}>Details</Button></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableFrame>
          {total > rows.length && <p className="text-sm text-muted-foreground">Showing the newest {rows.length} of {total.toLocaleString()} requests in this period.</p>}
        </>
      )}
      <Dialog isOpen={open !== null} onClose={() => setOpen(null)} title={open ? `Request ${open.requestId}` : ""}>
        {open?.decision && (
          <div className="flex flex-col gap-3">
            {failedOver(open) && <p role="note" className="rounded-lg bg-secondary p-3 text-sm">The router chose <code>{open.decision.chosen}</code>, but it failed, so <code>{open.servedModel}</code> answered.</p>}
            <RoutingDetail d={open.decision} />
          </div>
        )}
      </Dialog>
    </div>
  );
}
