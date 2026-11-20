"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useTransition } from "react";
import { estimateEvalRun, saveRubric, startEvalRun } from "@/app/(app)/evals-actions";
import { SimpleSelect, SwitchField, TableFrame, TextAreaInput, TextInput } from "@gateway/ui/components/form";
import { MultiPick } from "@/components/multi-pick";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import type { Estimate } from "@/lib/eval-estimate";
import { usdText } from "@/lib/eval-estimate";
import { BUILTIN_RUBRICS, MIN_RUBRIC_CHARS } from "@/lib/eval-rubrics";

export type DatasetOption = { id: string; name: string; version: number; size: number; frozen: boolean };
export type RubricOption = { id: string; name: string; instructions: string };

const STEPS = ["Dataset", "Models", "Judge", "Cost", "Confirm"] as const;
const DEFAULT_JUDGE = "gpt-5-mini";

export function EvalWizard({ project, datasets, models, rubrics: savedRubrics, initialDataset, initialCandidates }: {
  project: { id: string; name: string } | null; datasets: DatasetOption[]; models: string[]; rubrics: RubricOption[]; initialDataset?: string; initialCandidates?: string[];
}) {
  const router = useRouter();
  const [step, setStep] = useState(0);
  const [datasetId, setDatasetId] = useState(datasets.some((d) => d.id === initialDataset) ? initialDataset! : datasets[0]?.id ?? "");
  const [candidates, setCandidates] = useState<string[]>((initialCandidates ?? []).filter((m) => models.includes(m)).slice(0, 6));
  const [judge, setJudge] = useState(models.includes(DEFAULT_JUDGE) ? DEFAULT_JUDGE : models[0] ?? "");
  const [rubric, setRubric] = useState("correctness"); // correctness | helpfulness | format_match | custom | saved:<id>
  const [custom, setCustom] = useState("");
  const [compare, setCompare] = useState(true);
  const [name, setName] = useState("");
  const [cap, setCap] = useState("");
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [estError, setEstError] = useState<string | null>(null);
  const [flash, setFlash] = useState<Flash>(null);
  const [saveName, setSaveName] = useState("");
  const [pending, start] = useTransition();
  const [loading, setLoading] = useState(false);

  const saved = rubric.startsWith("saved:") ? savedRubrics.find((r) => r.id === rubric.slice(6)) : undefined;
  const kind = rubric.startsWith("saved:") ? "custom" : rubric;
  const rubricText = saved ? saved.instructions : rubric === "custom" ? custom : undefined;
  const dataset = datasets.find((d) => d.id === datasetId);
  const setup = useMemo(() => ({ datasetId, candidates, judgeModel: judge, rubricKind: kind, rubricText, compareOriginal: compare }), [datasetId, candidates, judge, kind, rubricText, compare]);

  const problem = (s: number): string | null => {
    if (s >= 0 && !dataset) return "Choose a dataset.";
    if (s >= 1 && candidates.length < 1) return "Choose at least one model to compare.";
    if (s >= 2 && !judge) return "Choose the judge model.";
    if (s >= 2 && kind === "custom" && (rubricText ?? "").trim().length < MIN_RUBRIC_CHARS) return `Write the judging instructions (at least ${MIN_RUBRIC_CHARS} characters).`;
    return null;
  };

  // entering the cost step asks the server for the estimate (it reads the dataset and the tenant's own prices)
  useEffect(() => {
    if (step !== 3 && step !== 4) return;
    let stop = false;
    setLoading(true); setEstError(null);
    estimateEvalRun(setup).then((r) => {
      if (stop) return;
      setLoading(false);
      if (r.ok && r.estimate) { setEstimate(r.estimate); setCap((c) => c || String(Math.max(0.0001, Math.round(r.estimate!.highUsd * 1.5 * 10000) / 10000))); } else { setEstimate(null); setEstError(r.ok ? "No estimate." : r.error); }
    });
    return () => { stop = true; };
  }, [step, setup]);

  const next = () => { const p = problem(step); if (p) { setFlash({ kind: "danger", text: p }); return; } setFlash(null); setStep(step + 1); };

  const startRun = () => start(async () => {
    const r = await startEvalRun(name, setup, cap.trim() === "" ? undefined : Number(cap));
    if (!r.ok) { setFlash({ kind: "danger", text: r.error }); return; }
    router.push(`/evals/${r.id}`);
  });

  if (!project) {
    return <div className="mx-auto max-w-2xl"><h1 className="text-2xl font-semibold tracking-tight">New evaluation</h1><p className="mt-2 text-sm text-muted-foreground"><Link href="/projects" className="link">Create a project</Link> first.</p></div>;
  }
  if (datasets.length === 0) {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">New evaluation</h1>
        <p className="mt-2 text-sm text-muted-foreground">An evaluation needs a dataset with at least one test case. <Link href="/datasets" className="link">Create a dataset</Link> first.</p>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <PageHeader title="New evaluation" description={<>Send a dataset to the models you want to compare, have a judge score every answer, and see the cost before anything runs. <Link href="/evals" className="link">All evaluations</Link></>} />
      <ol aria-label="Steps" className="flex flex-wrap gap-2 text-sm">
        {STEPS.map((s, i) => (
          <li key={s} aria-current={i === step ? "step" : undefined} data-testid="wizard-step" data-active={i === step} className={`rounded-full border px-3 py-1 ${i === step ? "border-primary bg-primary text-primary-foreground" : i < step ? "text-foreground" : "text-muted-foreground"}`}>{i + 1}. {s}</li>
        ))}
      </ol>
      <FlashAlert flash={flash} />

      <section className="flex flex-col gap-4 rounded-xl border bg-card p-5" aria-label={STEPS[step]}>
        {step === 0 && (
          <>
            <SimpleSelect label="Dataset" value={datasetId} onChange={setDatasetId} items={datasets.map((d) => [d.id, `${d.name} v${d.version} (${d.size.toLocaleString()} items)${d.frozen ? ", frozen" : ""}`] as const)} showLabel />
            <p className="text-sm text-muted-foreground">Only items marked “Use” are evaluated. Starting a run <b>freezes</b> the dataset so scores stay comparable; a frozen dataset can still be evaluated again.</p>
          </>
        )}
        {step === 1 && (
          <>
            <MultiPick label="Models to compare (up to 6)" value={candidates} onChange={setCandidates} items={models.map((m) => [m, m] as const)} none="Choose models" max={6} />
            <p className="text-sm text-muted-foreground">Each test case is sent to every chosen model through your gateway, so it is billed like normal traffic. The cache is skipped so each model really answers.</p>
          </>
        )}
        {step === 2 && (
          <>
            <SimpleSelect label="Judge model" value={judge} onChange={setJudge} items={models.map((m) => [m, m] as const)} showLabel />
            <SimpleSelect label="Judging rubric" value={rubric} onChange={setRubric} showLabel items={[
              ...(Object.entries(BUILTIN_RUBRICS) as [string, { label: string }][]).map(([k, v]) => [k, v.label] as const),
              ...savedRubrics.map((r) => [`saved:${r.id}`, `Saved: ${r.name}`] as const), ["custom", "Write my own"]]} />
            {(rubric === "correctness" || rubric === "helpfulness" || rubric === "format_match") && <p className="text-sm text-muted-foreground" data-testid="rubric-text">{BUILTIN_RUBRICS[rubric].instructions}</p>}
            {saved && <p className="text-sm text-muted-foreground" data-testid="rubric-text">{saved.instructions}</p>}
            {rubric === "custom" && (
              <>
                <TextAreaInput label="Judging instructions" value={custom} onChange={setCustom} rows={4} placeholder="Describe what a good answer looks like." />
                <div className="flex flex-wrap items-end gap-2">
                  <TextInput label="Save for reuse as (optional)" value={saveName} onChange={setSaveName} className="w-64" />
                  <Button type="button" variant="outline" size="sm" disabled={pending || !saveName.trim()} onClick={() => start(async () => {
                    const r = await saveRubric(null, saveName, custom);
                    setFlash(r.ok ? { kind: "success", text: "Rubric saved. It is in the list next time." } : { kind: "danger", text: r.error });
                  })}>Save rubric</Button>
                </div>
              </>
            )}
            <SwitchField label="Also compare each answer with the answer we got before" checked={compare} onChange={setCompare}
              description="Adds a win, tie or loss for every answer against the logged one. Costs slightly more." />
          </>
        )}
        {step === 3 && (
          <>
            {loading && <p className="text-sm text-muted-foreground" role="status">Working out the cost…</p>}
            {estError && <p role="alert" className="text-sm text-destructive">{estError}</p>}
            {estimate && <EstimateTable e={estimate} />}
          </>
        )}
        {step === 4 && (
          <>
            <dl className="grid gap-2 text-sm sm:grid-cols-[10rem_1fr]" data-testid="confirm-summary">
              <dt className="text-muted-foreground">Dataset</dt><dd>{dataset ? `${dataset.name} v${dataset.version}` : ""}{dataset && !dataset.frozen ? " (will be frozen)" : ""}</dd>
              <dt className="text-muted-foreground">Models</dt><dd>{candidates.join(", ")}</dd>
              <dt className="text-muted-foreground">Judge</dt><dd>{judge}, {saved ? `rubric “${saved.name}”` : kind === "custom" ? "your own rubric" : BUILTIN_RUBRICS[kind as keyof typeof BUILTIN_RUBRICS]?.label.toLowerCase() + " rubric"}{compare ? ", compared with the logged answers" : ""}</dd>
              <dt className="text-muted-foreground">Estimated cost</dt><dd data-testid="confirm-estimate">{estimate ? `${usdText(estimate.totalUsd)} (likely ${usdText(estimate.lowUsd)} to ${usdText(estimate.highUsd)})` : loading ? "…" : "—"}</dd>
            </dl>
            <TextInput label="Name (optional)" value={name} onChange={setName} maxLength={100} placeholder="Switch support-bot to a cheaper model?" />
            <TextInput label="Stop if the cost reaches (USD)" value={cap} onChange={(v) => setCap(v.replace(/[^0-9.]/g, ""))} inputMode="decimal" className="max-w-xs"
              hint="A safety limit. The run stops and keeps its results if it gets this expensive. Prefilled at 1.5 times the high estimate." />
          </>
        )}
      </section>

      <div className="flex justify-between">
        <Button variant="outline" onClick={() => { setFlash(null); setStep(Math.max(0, step - 1)); }} disabled={step === 0 || pending}>Back</Button>
        {step < STEPS.length - 1
          ? <Button onClick={next} disabled={step === 3 && (loading || !estimate)}>Next</Button>
          : <Button onClick={startRun} disabled={pending || loading || !estimate}>{pending ? "Starting…" : "Start evaluation"}</Button>}
      </div>
    </div>
  );
}

function EstimateTable({ e }: { e: Estimate }) {
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm" data-testid="estimate-summary"><b data-testid="estimate-total" data-usd={e.totalUsd}>{usdText(e.totalUsd)}</b> estimated for {e.items.toLocaleString()} test case{e.items === 1 ? "" : "s"} and {e.calls.toLocaleString()} calls. Most likely between <span data-testid="estimate-low">{usdText(e.lowUsd)}</span> and <span data-testid="estimate-high">{usdText(e.highUsd)}</span>.</p>
      <TableFrame>
        <Table aria-label="Estimated cost">
          <TableHeader><TableRow><TableHead>Step</TableHead><TableHead className="text-right">Calls</TableHead><TableHead className="text-right">Tokens in</TableHead><TableHead className="text-right">Tokens out</TableHead><TableHead className="text-right">Cost</TableHead></TableRow></TableHeader>
          <TableBody>
            {e.candidates.map((c) => (
              <TableRow key={c.model} data-testid="estimate-row" data-model={c.model} data-usd={c.usd}>
                <TableCell>Answers from <b>{c.model}</b></TableCell><TableCell className="text-right font-mono">{c.calls.toLocaleString()}</TableCell>
                <TableCell className="text-right font-mono">{c.inputTokens.toLocaleString()}</TableCell><TableCell className="text-right font-mono">{c.outputTokens.toLocaleString()}</TableCell>
                <TableCell className="text-right font-mono">{usdText(c.usd)}</TableCell>
              </TableRow>
            ))}
            <TableRow data-testid="estimate-row" data-model="judge" data-usd={e.judge.usd}>
              <TableCell>Judging by <b>{e.judge.model}</b></TableCell><TableCell className="text-right font-mono">{e.judge.calls.toLocaleString()}</TableCell>
              <TableCell className="text-right font-mono">{e.judge.inputTokens.toLocaleString()}</TableCell><TableCell className="text-right font-mono">{e.judge.outputTokens.toLocaleString()}</TableCell>
              <TableCell className="text-right font-mono">{usdText(e.judge.usd)}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </TableFrame>
      <p className="text-xs text-muted-foreground">Estimated from the length of your test cases and your current prices. Real answers can be shorter or longer.</p>
    </div>
  );
}
