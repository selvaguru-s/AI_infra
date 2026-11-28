"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Activity } from "lucide-react";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { deleteMonitor, saveMonitor, setMonitorEnabled } from "@/app/(app)/quality-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { EmptyState } from "@/components/empty-state";
import { SimpleSelect, SwitchField, TableFrame, TextAreaInput, TextInput, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { BUILTIN_RUBRICS } from "@/lib/eval-rubrics";
import type { MonitorStats, By } from "@/lib/quality";
import { avgText, change, changeText, emptyMonitor, statusInfo, type MonitorInput, type SummaryRow } from "@/lib/quality-math";
import { usdText } from "@/lib/eval-report";
import { UseInCode } from "@/components/use-in-code";
import { ReadinessCard } from "@/components/readiness-card";
import type { Step } from "@/lib/readiness";

export type MonitorView = {
  id: string; name: string; enabled: boolean; sample_rate: number; model: string | null; agent: string | null; tag: string | null; rubric_kind: string; rubric_text: string;
  judge_model: string; daily_budget_usd: number; status: string; status_note: string | null; last_run_at: string | null; created_at: string;
};

const PALETTE = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-5)", "var(--chart-4)", "var(--chart-2)"];
const DASH = ["", "6 3", "2 3", "10 3 2 3", "", "6 3"];
const RANGES = [7, 14, 30] as const;

const pctText = (rate: number) => `${Math.round(rate * 10000) / 100}%`;
const filtersText = (m: MonitorView) => [m.model && `model ${m.model}`, m.agent && `agent ${m.agent}`, m.tag && `tag ${m.tag}`].filter(Boolean).join(", ") || "All requests of the project";

function toInput(m: MonitorView): MonitorInput {
  return { name: m.name, enabled: m.enabled, ratePct: String(Math.round(m.sample_rate * 10000) / 100), model: m.model ?? "", agent: m.agent ?? "", tag: m.tag ?? "", rubricKind: m.rubric_kind, rubricText: m.rubric_kind === "custom" ? m.rubric_text : "", judgeModel: m.judge_model, dailyBudgetUsd: String(m.daily_budget_usd) };
}

export function QualityView({ monitors, stats, daily, summary, error, range, by, storeBodies, models, project, canManage, readiness }: {
  readiness?: Step[];
  monitors: MonitorView[]; stats: Record<string, MonitorStats>; daily: { keys: string[]; points: Record<string, string | number | null>[] } | null; summary: SummaryRow[] | null;
  error: string | null; range: number; by: By; storeBodies: boolean; models: string[]; project: { id: string; name: string } | null; canManage: boolean;
}) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [dlg, setDlg] = useState<{ id: string | null; input: MonitorInput } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<MonitorView | null>(null);
  const set = (patch: Partial<MonitorInput>) => dlg && setDlg({ ...dlg, input: { ...dlg.input, ...patch } });
  const href = (o: { range?: number; by?: By }) => `/quality?range=${o.range ?? range}&by=${o.by ?? by}`;

  if (!project) {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">Quality</h1>
        <p className="mt-2 text-sm text-muted-foreground">Quality monitors belong to a project. <Link href="/projects" className="link">Create a project</Link> first.</p>
      </div>
    );
  }

  const open = (m: MonitorView | null) => { setErr(null); setDlg({ id: m?.id ?? null, input: m ? toInput(m) : emptyMonitor() }); };
  const save = () => dlg && start(async () => {
    const r = await saveMonitor(dlg.id, dlg.input);
    if (!r.ok) { setErr(r.error); return; }
    setDlg(null); setFlash({ kind: "success", text: r.message }); router.refresh();
  });
  const act = (fn: () => Promise<{ ok: boolean; message?: string; error?: string }>) => start(async () => {
    const r = await fn();
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error ?? "Something went wrong." });
    if (r.ok) router.refresh();
  });
  const hasScores = (daily?.keys.length ?? 0) > 0;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <PageHeader
        title="Quality"
        description={<>A monitor has a judge model score a small share of your real answers, so you can see whether quality holds over time, per model. Showing project <b className="text-foreground">{project.name}</b>. <Link href="/alerts" className="link">Get an alert when quality drops</Link></>}
        actions={canManage ? <Button onClick={() => open(null)}>Add monitor</Button> : undefined}
      />
      <FlashAlert flash={flash} />
      <ReadinessCard steps={readiness} page="quality" />
      <UseInCode kind="tags" collapsed intro={<>A monitor can look only at requests with a tag. Your code adds tags with one header; nothing else is needed for monitors that look at everything.</>} />
      <UseInCode kind="feedback" collapsed intro={<>A thumbs up or down from your users counts as a quality score too, next to the judge&apos;s scores.</>} />
      {!storeBodies && (
        <p role="status" data-testid="bodies-notice" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
          Monitors read the stored prompts and answers, and storing them is off. Turn on “Store prompt and response bodies” in <Link href="/settings" className="link">Settings</Link>, or nothing can be judged.
        </p>
      )}
      {error && <p role="alert" className="rounded-lg border border-destructive/40 p-3 text-sm text-destructive">{error}</p>}

      <section aria-labelledby="chart-h" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 id="chart-h" className="text-lg font-semibold">Average score over time</h2>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <nav aria-label="Period" className="flex gap-1">{RANGES.map((r) => <Button key={r} asChild size="sm" variant={r === range ? "default" : "outline"}><Link href={href({ range: r })} aria-current={r === range ? "true" : undefined}>{r} days</Link></Button>)}</nav>
            <nav aria-label="Group by" className="flex gap-1">{(["model", "agent"] as const).map((b) => <Button key={b} asChild size="sm" variant={b === by ? "default" : "outline"}><Link href={href({ by: b })} aria-current={b === by ? "true" : undefined}>By {b}</Link></Button>)}</nav>
          </div>
        </div>
        {hasScores ? (
          <div className="rounded-xl border bg-card p-3" role="img" aria-label={`Average judge score per day by ${by}`}>
            <div className="h-72 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={daily!.points} margin={{ left: 0, right: 12, top: 8, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} stroke="currentColor" />
                  <YAxis domain={[0, 1]} ticks={[0, 0.25, 0.5, 0.75, 1]} stroke="currentColor" width={44} />
                  <Tooltip formatter={(v: unknown) => (typeof v === "number" ? v.toFixed(3) : "—")} />
                  <Legend />
                  {daily!.keys.map((k, i) => <Line key={k} type="monotone" dataKey={k} stroke={PALETTE[i % PALETTE.length]} strokeDasharray={DASH[i % DASH.length]} strokeWidth={2} dot={{ r: 2 }} connectNulls isAnimationActive={false} />)}
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>
        ) : (
          <div className="rounded-xl border"><EmptyState icon={Activity} title="No scores yet" hint="Add a monitor and keep sending traffic. Scores appear here after the first check (about a minute)." /></div>
        )}
        <TableFrame>
          <Table aria-label={`Quality by ${by}`}>
            <TableHeader>
              <TableRow>
                <TableHead>{by === "model" ? "Model" : "Agent"}</TableHead><TableHead className="text-right">Scores</TableHead><TableHead className="text-right">Average score</TableHead>
                <TableHead className="text-right">Before ({range} days earlier)</TableHead><TableHead className="text-right">Change</TableHead><TableHead className="text-right">Not judged</TableHead><TableHead className="text-right">Judging cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(summary ?? []).length === 0 && <TableRow><TableCell colSpan={7} className="text-muted-foreground">Nothing scored in this period.</TableCell></TableRow>}
              {(summary ?? []).map((r) => {
                const d = change(r.avg, r.prevAvg);
                return (
                  <TableRow key={r.key} data-testid="quality-row" data-key={r.key} data-n={r.n} data-avg={r.avg ?? ""} data-prev-n={r.prevN} data-prev-avg={r.prevAvg ?? ""} data-change={d ?? ""} data-unjudged={r.unjudged} data-cost={r.costUsd}>
                    <TableCell className="font-medium">{r.key}</TableCell>
                    <TableCell className="text-right font-mono">{r.n.toLocaleString()}</TableCell>
                    <TableCell className="text-right font-mono">{avgText(r.avg)}</TableCell>
                    <TableCell className="text-right font-mono">{avgText(r.prevAvg)}{r.prevN > 0 && <span className="block text-xs text-muted-foreground">{r.prevN.toLocaleString()} scores</span>}</TableCell>
                    <TableCell className="text-right font-mono">{d !== null && d < -0.05 ? <Tone tone="bad">{changeText(d)}</Tone> : changeText(d)}</TableCell>
                    <TableCell className="text-right font-mono">{r.unjudged.toLocaleString()}</TableCell>
                    <TableCell className="text-right font-mono">{usdText(r.costUsd)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableFrame>
        <p className="text-xs text-muted-foreground">Scores run from 0 to 1. A change is the average of the last {range} days minus the average of the {range} days before. “Not judged” counts sampled requests the judge could not score.</p>
      </section>

      <section aria-labelledby="mon-h" className="flex flex-col gap-3">
        <h2 id="mon-h" className="text-lg font-semibold">Monitors</h2>
        <TableFrame>
          <Table aria-label="Monitors">
            <TableHeader>
              <TableRow><TableHead>Monitor</TableHead><TableHead>Checks</TableHead><TableHead>Judge</TableHead><TableHead className="text-right">Today</TableHead><TableHead>Status</TableHead>{canManage && <TableHead><span className="sr-only">Actions</span></TableHead>}</TableRow>
            </TableHeader>
            <TableBody>
              {monitors.length === 0 && <TableRow><TableCell colSpan={6}><EmptyState icon={Activity} title="No monitors yet" hint="A monitor checks a small share of your real answers with a judge model. Add one to start tracking quality." /></TableCell></TableRow>}
              {monitors.map((m) => {
                const s = stats[m.id];
                const st = statusInfo(m.status, m.enabled);
                return (
                  <TableRow key={m.id} data-testid="monitor-row" data-id={m.id} data-name={m.name} data-enabled={m.enabled} data-status={m.status}>
                    <TableCell className="font-medium">{m.name}<div className="text-xs font-normal text-muted-foreground">{filtersText(m)}</div></TableCell>
                    <TableCell className="text-sm">{pctText(m.sample_rate)} of requests<div className="text-xs text-muted-foreground">{s ? `${s.scored.toLocaleString()} scored` : "0 scored"} so far</div></TableCell>
                    <TableCell className="text-sm">{m.judge_model}<div className="text-xs text-muted-foreground">{m.rubric_kind === "custom" ? "your own rubric" : `${BUILTIN_RUBRICS[m.rubric_kind as keyof typeof BUILTIN_RUBRICS]?.label ?? m.rubric_kind} rubric`}</div></TableCell>
                    <TableCell className="text-right font-mono text-sm">{usdText(s?.spentToday ?? 0)}<div className="text-xs text-muted-foreground">of {usdText(m.daily_budget_usd)}</div></TableCell>
                    <TableCell><Tone tone={st.tone}>{st.label}</Tone>{m.enabled && m.status_note && <div className="mt-1 max-w-xs text-xs text-muted-foreground">{m.status_note}</div>}</TableCell>
                    {canManage && (
                      <TableCell>
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="outline" aria-label={`Edit ${m.name}`} onClick={() => open(m)}>Edit</Button>
                          <Button size="sm" variant="outline" disabled={pending} aria-label={`${m.enabled ? "Pause" : "Resume"} ${m.name}`} onClick={() => act(() => setMonitorEnabled(m.id, !m.enabled))}>{m.enabled ? "Pause" : "Resume"}</Button>
                          <Button size="sm" variant="outline" className="text-[color:var(--destructive-text)]" aria-label={`Delete ${m.name}`} onClick={() => setConfirmDelete(m)}>Delete</Button>
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableFrame>
      </section>

      <Dialog isOpen={dlg !== null} onClose={() => setDlg(null)} title={dlg?.id ? "Edit monitor" : "Add monitor"}
        footer={<><Button variant="outline" onClick={() => setDlg(null)}>Cancel</Button><Button onClick={save} disabled={pending}>{dlg?.id ? "Save" : "Create monitor"}</Button></>}>
        {dlg && (
          <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
            <TextInput label="Name" value={dlg.input.name} onChange={(v) => set({ name: v })} placeholder="Support answers" maxLength={80} />
            <div className="grid gap-4 sm:grid-cols-2">
              <TextInput label="Share of requests to check (%)" value={dlg.input.ratePct} onChange={(v) => set({ ratePct: v })} inputMode="decimal" hint="1% is plenty for a trend. 0.01 to 100." />
              <TextInput label="Daily budget for judging (USD)" value={dlg.input.dailyBudgetUsd} onChange={(v) => set({ dailyBudgetUsd: v })} inputMode="decimal" hint="Judging stops for the day when this is spent." />
            </div>
            <p className="text-sm text-muted-foreground">Check only requests that match (leave empty for all):</p>
            <div className="grid gap-4 sm:grid-cols-3">
              <SimpleSelect label="Only this model" value={dlg.input.model} onChange={(v) => set({ model: v })} items={[["", "Any model"], ...models.map((m) => [m, m] as const)]} showLabel />
              <TextInput label="Only this agent" value={dlg.input.agent} onChange={(v) => set({ agent: v })} placeholder="support-bot" />
              <TextInput label="Only this tag" value={dlg.input.tag} onChange={(v) => set({ tag: v })} placeholder="team=support" />
            </div>
            <SimpleSelect label="Judge model" value={dlg.input.judgeModel} onChange={(v) => set({ judgeModel: v })} items={models.map((m) => [m, m] as const)} showLabel />
            <SimpleSelect label="What the judge looks for" value={dlg.input.rubricKind} onChange={(v) => set({ rubricKind: v })} showLabel
              items={[...(Object.entries(BUILTIN_RUBRICS) as [string, { label: string }][]).map(([k, v]) => [k, v.label] as const), ["custom", "Write my own"]]} />
            {dlg.input.rubricKind !== "custom" && <p className="text-sm text-muted-foreground">{BUILTIN_RUBRICS[dlg.input.rubricKind as keyof typeof BUILTIN_RUBRICS]?.instructions}</p>}
            {dlg.input.rubricKind === "custom" && <TextAreaInput label="Judging instructions" value={dlg.input.rubricText} onChange={(v) => set({ rubricText: v })} rows={4} placeholder="Describe what a good answer looks like." />}
            <SwitchField label="Running" checked={dlg.input.enabled} onChange={(v) => set({ enabled: v })} description="Pause a monitor to stop judging without losing its scores." />
            {err && <p role="alert" className="text-sm text-[color:var(--destructive-text)]">{err}</p>}
            <button type="submit" hidden />
          </form>
        )}
      </Dialog>

      <Dialog isOpen={confirmDelete !== null} onClose={() => setConfirmDelete(null)} title={`Delete ${confirmDelete?.name ?? "monitor"}?`}
        footer={<><Button variant="outline" onClick={() => setConfirmDelete(null)}>Cancel</Button>
          <Button variant="destructive" disabled={pending} onClick={() => confirmDelete && start(async () => { const r = await deleteMonitor(confirmDelete.id); setConfirmDelete(null); setFlash(r.ok ? { kind: "success", text: r.message } : { kind: "danger", text: r.error }); if (r.ok) router.refresh(); })}>Delete monitor</Button></>}>
        <p className="text-sm">The monitor stops checking requests. Scores it already recorded stay in the charts.</p>
      </Dialog>
    </div>
  );
}
