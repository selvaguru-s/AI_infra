"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { CircleAlert, Database, ListFilter, Trash2 } from "lucide-react";
import { SimpleSelect, TableFrame, TextInput } from "@gateway/ui/components/form";
import { Dialog } from "@gateway/ui/components/dialog";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Alert, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { deleteAllTrainingSamples, deleteTrainingBuild, deleteTrainingSample, queueTrainingBuild } from "@/app/(app)/training-data-actions";
import { EmptyState } from "@/components/empty-state";
import { Label } from "@gateway/ui/components/ui/label";
import { Switch } from "@gateway/ui/components/ui/switch";
import { estimateKey, estimateSentence, relabelProblem, suggestedCap, type RelabelEstimate, type Teacher } from "@/lib/relabel";
import { estimateRelabelCost } from "@/app/(app)/training-data-actions";
import { buildFormProblem, DEFAULT_BUILD_FORM, filtersSentence, isActive, MAX_BUILD_ITEMS, STATUS_WORD, type BuildForm, type BuildReport, type BuildStatus } from "@/lib/training-build";
import { EXPORT_LIMIT, hasSampleFilters, maskCountsText, previewOf, type SampleFilters, type SampleRow } from "@/lib/training-samples";
import type { Summary } from "@/lib/training-store";

const RANGES = [["24h", "Last 24 hours"], ["7d", "Last 7 days"], ["30d", "Last 30 days"], ["custom", "Custom range"]] as const;
const APIS = [["", "Any format"], ["chat", "Chat completions"], ["messages", "Messages"], ["responses", "Responses"]] as const;
const THUMBS = [["", "Any rating"], ["up", "Thumbs up"], ["down", "Thumbs down"]] as const;
const API_LABEL: Record<string, string> = { chat: "Chat", messages: "Messages", responses: "Responses" };

type Row = SampleRow & { rating: "up" | "down" | null };
export type BuildRow = { id: string; name: string; status: BuildStatus; dataset_id: string | null; report: BuildReport | null; error: string | null; created_at: string; finished_at: string | null };

/** A switch with its state in words (On/Off), never colour alone. */
function Toggle({ id, label, hint, checked, onChange }: { id: string; label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-start gap-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} aria-label={label} className="mt-0.5" />
      <div className="flex flex-col gap-0.5"><Label htmlFor={id}>{label}: {checked ? "On" : "Off"}</Label><p className="text-sm text-muted-foreground">{hint}</p></div>
    </div>
  );
}

function Bar({ n, max }: { n: number; max: number }) {
  return <span aria-hidden className="inline-block h-2 rounded-sm bg-foreground/70 align-middle" style={{ width: `${Math.max(4, Math.round((n / Math.max(max, 1)) * 100))}px` }} />;
}

function Breakdown({ title, rows }: { title: string; rows: { k: string; n: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <div className="min-w-0">
      <h3 className="mb-1 text-sm font-medium">{title}</h3>
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">Nothing yet.</p> : (
        <ul className="flex flex-col gap-1 text-sm">
          {rows.map((r) => (
            <li key={r.k} className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate">{r.k}</span><Bar n={r.n} max={max} /><span className="w-12 text-right tabular-nums">{r.n.toLocaleString("en-US")}</span></li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function TrainingView({ rows, next, filters, options, summary, totalAll, collecting, projectName, canDelete, canBuild, builds, teachers, error, baseQuery, isFirstPage, thumbsCapped }: {
  rows: Row[]; next: string | null; filters: SampleFilters; options: { models: string[]; useCases: string[] }; summary: Summary | null; totalAll: number; collecting: boolean;
  projectName: string; canDelete: boolean; canBuild: boolean; builds: BuildRow[]; teachers: Teacher[]; error: string | null; baseQuery: string; isFirstPage: boolean; thumbsCapped: boolean;
}) {
  const router = useRouter();
  const [f, setF] = useState({
    range: filters.range, from: filters.from ?? "", to: filters.to ?? "", model: filters.model ?? "", useCase: filters.useCase ?? "", api: (filters.api ?? "") as string,
    minScore: filters.minScore?.toString() ?? "", thumbs: (filters.thumbs ?? "") as string,
  });
  const set = (patch: Partial<typeof f>) => setF({ ...f, ...patch });
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [one, setOne] = useState<Row | null>(null);
  const [all, setAll] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [buildOpen, setBuildOpen] = useState(false);
  const [form, setForm] = useState<BuildForm>(DEFAULT_BUILD_FORM);
  const [buildErr, setBuildErr] = useState<string | null>(null);
  const setF2 = (patch: Partial<BuildForm>) => setForm({ ...form, ...patch });
  const [estimate, setEstimate] = useState<RelabelEstimate | null>(null);
  const [estimateErr, setEstimateErr] = useState<string | null>(null);
  // the estimate only counts for the settings it was made with
  const currentKey = estimateKey({ teacher: form.relabelTeacher, minScore: form.minScore, dropThumbsDown: form.dropThumbsDown, maxItems: form.maxItems, filters: JSON.stringify(filters) });
  const capNumber = form.relabelCap.trim() === "" ? null : Number(form.relabelCap);
  const active = builds.some((b) => isActive(b.status));
  useEffect(() => { // while a build runs, look for the result every few seconds
    if (!active) return;
    const t = setInterval(() => router.refresh(), 3000);
    return () => clearInterval(t);
  }, [active, router]);

  function query() {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v !== "" && !((k === "from" || k === "to") && f.range !== "custom") && !(k === "range" && v === "30d")) p.set(k, v);
    return p.toString();
  }
  const apply = () => router.push(`/training${query() ? `?${query()}` : ""}`);
  const reset = () => router.push("/training");
  const optionItems = (list: string[], current: string, any: string): (readonly [string, string])[] => [["", any], ...[...new Set([...(current ? [current] : []), ...list])].map((x) => [x, x] as const)];
  const masked = summary ? maskCountsText(summary.masked) : "";
  const filtered = hasSampleFilters(filters);

  return (
    <div className="mx-auto flex max-w-[1400px] flex-col gap-4">
      <PageHeader
        title="Training data"
        description={`Project: ${projectName} · masked copies of requests and answers, times in UTC`}
        actions={
          <>
            {canBuild && <Button disabled={totalAll === 0} onClick={() => { setBuildErr(null); setBuildOpen(true); }}>Build training dataset</Button>}
            <Button variant="outline" asChild><a href={`/training/export${query() ? `?${query()}` : ""}`} download>Download JSONL</a></Button>
            {canDelete && <Button variant="outline" disabled={totalAll === 0} onClick={() => { setErr(null); setAll(true); }}>Delete all samples</Button>}
          </>
        }
      />
      <FlashAlert flash={flash} />
      {error && <Alert variant="destructive" role="alert"><CircleAlert aria-hidden /><AlertTitle className="line-clamp-none">{error}</AlertTitle></Alert>}

      <p className="text-sm text-muted-foreground">
        Collection is <strong>{collecting ? "On" : "Off"}</strong> for this project. <Link className="underline" href="/settings">Change it in Settings</Link>. Samples are used only to build your own training datasets.
        The download holds up to {EXPORT_LIMIT.toLocaleString("en-US")} samples in the OpenAI chat fine-tuning format (one JSON object per line). It is for your own analysis: to ask for an own model you do not need it, because the request page can build a dataset or take your file directly.
      </p>

      {summary && (
        <Card>
          <CardHeader>
            <CardTitle>{summary.total.toLocaleString("en-US")} samples in this view</CardTitle>
            <CardDescription>{masked ? `Masked before saving: ${masked}.` : "Nothing needed masking in this view."} Masking is automatic and can miss things; look at a few samples below.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-6 sm:grid-cols-3">
            <Breakdown title="By day" rows={summary.byDay.slice(-14).map((d) => ({ k: d.day, n: d.n }))} />
            <Breakdown title="By model" rows={summary.byModel} />
            <Breakdown title="By use case" rows={summary.byUseCase} />
          </CardContent>
        </Card>
      )}

      {builds.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Dataset builds</CardTitle><CardDescription>Each build cleans your samples and writes a new version of a training dataset.</CardDescription></CardHeader>
          <CardContent>
            <ul className="flex flex-col divide-y text-sm">
              {builds.map((b) => (
                <li key={b.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2" data-testid="build-row">
                  <span className="min-w-0 flex-1 truncate font-medium">{b.name}</span>
                  <Badge variant="outline" data-status={b.status}>{STATUS_WORD[b.status]}</Badge>
                  {b.status === "done" && b.report && <span className="text-muted-foreground">{b.report.kept.toLocaleString("en-US")} examples kept of {b.report.read.toLocaleString("en-US")}</span>}
                  {b.status === "failed" && <span role="alert" className="text-[color:var(--destructive-text)]">{b.error ?? "The build failed."}</span>}
                  {b.status === "done" && b.dataset_id && <Link className="underline" href={`/datasets/${b.dataset_id}`}>Open dataset and report</Link>}
                  {b.status === "done" && b.dataset_id && canBuild && <Button size="sm" variant="outline" asChild><Link href={`/own-models/new?dataset=${b.dataset_id}`}>Use for own model</Link></Button>}
                  {canBuild && !isActive(b.status) && <Button size="sm" variant="ghost" aria-label={`Remove build ${b.name} from the list`} onClick={() => start(async () => { const r = await deleteTrainingBuild(b.id); setFlash(r.ok ? { kind: "success", text: r.message ?? "Removed." } : { kind: "danger", text: r.error }); if (r.ok) router.refresh(); })}>Remove</Button>}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <Button variant="outline" className="self-start md:hidden" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
        <ListFilter className="size-4" aria-hidden />{filtersOpen ? "Hide filters" : "Filters"}
      </Button>
      <div className={`${filtersOpen ? "flex" : "hidden md:flex"} flex-wrap items-end gap-2`}>
        <SimpleSelect label="Time range" value={f.range} onChange={(v) => set({ range: v as typeof f.range })} items={RANGES} className="w-44" />
        {f.range === "custom" && (<><TextInput label="From" type="date" value={f.from} onChange={(v) => set({ from: v })} /><TextInput label="To" type="date" value={f.to} onChange={(v) => set({ to: v })} /></>)}
        <SimpleSelect label="Model" value={f.model} onChange={(v) => set({ model: v })} items={optionItems(options.models, f.model, "Any model")} className="w-44" />
        <SimpleSelect label="Use case" value={f.useCase} onChange={(v) => set({ useCase: v })} items={optionItems(options.useCases, f.useCase, "Any use case")} className="w-44" />
        <SimpleSelect label="Format" value={f.api} onChange={(v) => set({ api: v })} items={APIS} className="w-48" />
        <TextInput label="Quality score at least (0 to 1)" value={f.minScore} onChange={(v) => set({ minScore: v })} placeholder="0.8" className="w-48" />
        <SimpleSelect label="Thumbs" value={f.thumbs} onChange={(v) => set({ thumbs: v })} items={THUMBS} className="w-40" />
        <Button onClick={apply}>Apply</Button>
        <Button variant="ghost" onClick={reset}>Reset</Button>
      </div>
      {thumbsCapped && <p className="text-sm text-muted-foreground">The thumbs filter looks at the 5,000 most recent ratings of this project.</p>}

      <TableFrame>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead><TableHead>Prompt (masked)</TableHead><TableHead>Answer (masked)</TableHead><TableHead>Model</TableHead>
              <TableHead>Use case</TableHead><TableHead>Format</TableHead><TableHead className="text-right">Score</TableHead><TableHead>Thumb</TableHead>
              <TableHead className="text-right">Tokens</TableHead>{canDelete && <TableHead><span className="sr-only">Actions</span></TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow><TableCell colSpan={canDelete ? 10 : 9} className="p-0"><div className="sticky left-0 w-[min(100%,calc(100vw-3rem))]">
                <EmptyState icon={Database}
                  title={filtered ? "No samples match these filters." : collecting ? "No samples yet." : "Nothing is being collected."}
                  hint={filtered ? "Widen the time range or reset the filters." : collecting ? "Successful chat requests of this project appear here a few seconds after they are made. Requests with tools or images are not collected." : "Turn on training data collection in Settings. Samples only appear for requests made after you switch it on."} />
              </div></TableCell></TableRow>
            )}
            {rows.map((r) => {
              const p = previewOf(r);
              return (
                <TableRow key={r.request_id} className="[&>td]:align-top">
                  <TableCell className="whitespace-nowrap text-xs">{r.created_at.slice(0, 19).replace("T", " ")}</TableCell>
                  <TableCell className="min-w-56 max-w-80 whitespace-normal break-words text-xs">{p.prompt || "—"}</TableCell>
                  <TableCell className="min-w-56 max-w-80 whitespace-normal break-words text-xs">{p.answer || "—"}</TableCell>
                  <TableCell className="whitespace-nowrap text-xs">{r.model}</TableCell>
                  <TableCell className="whitespace-nowrap text-xs">{r.use_case || "—"}</TableCell>
                  <TableCell className="whitespace-nowrap text-xs">{API_LABEL[r.api] ?? r.api}{r.stream ? <Badge variant="outline" className="ml-1">stream</Badge> : null}</TableCell>
                  <TableCell className="text-right text-xs tabular-nums">{r.score === null ? "—" : r.score.toFixed(2)}</TableCell>
                  <TableCell className="whitespace-nowrap text-xs">{r.rating === "up" ? "Up" : r.rating === "down" ? "Down" : "—"}</TableCell>
                  <TableCell className="text-right text-xs tabular-nums">{r.prompt_tokens}+{r.completion_tokens}</TableCell>
                  {canDelete && <TableCell><Button size="icon" variant="ghost" aria-label={`Delete sample ${r.request_id}`} onClick={() => { setErr(null); setOne(r); }}><Trash2 className="size-4" aria-hidden /></Button></TableCell>}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>
      <div className="flex gap-2">
        {!isFirstPage && <Button size="sm" variant="outline" onClick={() => router.push(`/training${baseQuery ? `?${baseQuery}` : ""}`)}>Newest</Button>}
        {next && <Button size="sm" variant="outline" onClick={() => router.push(`/training?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(baseQuery)), before: next })}`)}>Older →</Button>}
      </div>

      <Dialog isOpen={one !== null} onClose={() => setOne(null)} title="Delete this sample?"
        footer={<><Button variant="ghost" onClick={() => setOne(null)}>Cancel</Button>
          <Button variant="destructive" disabled={pending} onClick={() => one && start(async () => {
            const r = await deleteTrainingSample(one.request_id);
            if (r.ok) { setOne(null); setFlash({ kind: "success", text: r.message ?? "Deleted." }); router.refresh(); } else setErr(r.error);
          })}>Delete sample</Button></>}>
        <div className="flex flex-col gap-3 text-sm">
          {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
          <p>This removes the saved copy of one request and its answer from your training data. The request itself stays in your logs. This cannot be undone.</p>
        </div>
      </Dialog>

      <Dialog isOpen={all} onClose={() => setAll(false)} title="Delete all training samples?"
        footer={<><Button variant="ghost" onClick={() => setAll(false)}>Cancel</Button>
          <Button variant="destructive" disabled={pending} onClick={() => start(async () => {
            const r = await deleteAllTrainingSamples();
            if (r.ok) { setAll(false); setFlash({ kind: "success", text: r.message ?? "Deleted." }); router.refresh(); } else setErr(r.error);
          })}>Delete all {totalAll.toLocaleString("en-US")} samples</Button></>}>
        <div className="flex flex-col gap-3 text-sm">
          {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
          <p>This removes all <strong>{totalAll.toLocaleString("en-US")}</strong> saved samples of the project <strong>{projectName}</strong>, not only the ones in this view. Datasets you already built from them are not changed. This cannot be undone.</p>
        </div>
      </Dialog>
      <Dialog isOpen={buildOpen} onClose={() => setBuildOpen(false)} title="Build a training dataset"
        footer={<><Button variant="ghost" onClick={() => setBuildOpen(false)}>Cancel</Button>
          <Button disabled={pending} onClick={() => {
            const problem = buildFormProblem(form) ?? relabelProblem(form, estimate, currentKey, filters.minScore);
            if (problem) { setBuildErr(problem); return; }
            start(async () => {
              const r = await queueTrainingBuild(form, filters, form.relabelOn ? estimate?.usd : undefined);
              if (r.ok) { setBuildOpen(false); setFlash({ kind: "success", text: r.message ?? "Build started." }); router.refresh(); } else setBuildErr(r.error);
            });
          }}>{form.relabelOn ? "Confirm and start build" : "Start build"}</Button></>}>
        <div className="flex flex-col gap-4 text-sm">
          {buildErr && <FlashAlert flash={{ kind: "danger", text: buildErr }} />}
          <p>Uses the samples this page is showing: <strong>{filtersSentence(filters)}</strong>. Change the filters first if you want something else. The result is a new version of the dataset with the same name.</p>
          <TextInput label="Dataset name" value={form.name} onChange={(v) => setF2({ name: v })} />
          <TextInput label={`Most examples (up to ${MAX_BUILD_ITEMS.toLocaleString("en-US")})`} value={form.maxItems} onChange={(v) => setF2({ maxItems: v.replace(/\D/g, "") })} inputMode="numeric" className="max-w-xs" />
          <TextInput label="Quality score at least (0 to 1, optional)" value={form.minScore} onChange={(v) => setF2({ minScore: v })} placeholder="0.8" className="max-w-xs" hint="Samples that were never scored are kept." />
          <Toggle id="b-down" label="Leave out thumbs-down" hint="Answers your team marked as bad are not good examples to learn from." checked={form.dropThumbsDown} onChange={(v) => setF2({ dropThumbsDown: v })} />
          <Toggle id="b-dedupe" label="Remove exact duplicates" hint="The same conversation and answer only counts once; the better scored one stays." checked={form.dedupe} onChange={(v) => setF2({ dedupe: v })} />
          <Toggle id="b-near" label="Remove near-duplicates" hint="Examples that are almost the same (90% alike) only count once." checked={form.nearDedupe} onChange={(v) => setF2({ nearDedupe: v })} />
          <Toggle id="b-balance" label="Balance use cases" hint="If there are more samples than the limit, take each use case in turns so one kind of request does not fill the set." checked={form.balance} onChange={(v) => setF2({ balance: v })} />
          {canBuild && (teachers.length === 0
            ? <p className="text-muted-foreground" data-testid="relabel-unavailable">Rewriting weak answers with a stronger model is not available yet: no teacher model has been approved for it.</p>
            : (
              <div className="flex flex-col gap-3 rounded-lg border p-3" data-testid="relabel-section">
                <Toggle id="b-relabel" label="Rewrite weak answers with a stronger model" hint="Instead of leaving out answers with a thumbs-down or a low score, a stronger model writes a better answer. The new answer is what the model learns; the original is kept. It is charged to your credit." checked={form.relabelOn} onChange={(v) => { setEstimate(null); setEstimateErr(null); setF2({ relabelOn: v, relabelTeacher: v && !form.relabelTeacher ? teachers[0].id : form.relabelTeacher }); }} />
                {form.relabelOn && (
                  <>
                    <SimpleSelect label="Teacher model" showLabel value={form.relabelTeacher} onChange={(v) => setF2({ relabelTeacher: v })} items={teachers.map((t) => [t.id, `${t.id} ($${t.inputPer1m} in / $${t.outputPer1m} out per 1M tokens)`] as const)} />
                    <TextInput label="The most you will spend, in dollars" value={form.relabelCap} onChange={(v) => setF2({ relabelCap: v.replace(/[^0-9.]/g, "") })} inputMode="decimal" className="max-w-xs" hint="The job stops by itself when the next answer could take it over this amount." />
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="button" variant="outline" disabled={pending} onClick={() => {
                        setEstimateErr(null); setBuildErr(null);
                        const key = currentKey;
                        start(async () => {
                          const r = await estimateRelabelCost(form, filters);
                          if (r.ok) { setEstimate({ ...r.estimate, key }); if (form.relabelCap.trim() === "") setF2({ relabelCap: String(suggestedCap(r.estimate.usd)) }); } else { setEstimate(null); setEstimateErr(r.error); }
                        });
                      }}>Estimate cost</Button>
                    </div>
                    <div role="status" aria-live="polite" data-testid="relabel-estimate" className="text-sm">
                      {estimateErr && <span className="text-[color:var(--destructive-text)]">{estimateErr}</span>}
                      {!estimateErr && estimate && estimate.key === currentKey && <span>{estimateSentence(estimate, capNumber)} By pressing Confirm and start build you agree to this and to the cap above.</span>}
                      {!estimateErr && (!estimate || estimate.key !== currentKey) && <span className="text-muted-foreground">Press Estimate cost to see what this would cost. Nothing is sent or charged until you confirm.</span>}
                    </div>
                  </>
                )}
              </div>
            ))}
          <Toggle id="b-held" label="Hold back 10% for testing" hint="These examples are marked and not used for training; they test the finished model." checked={form.heldOut} onChange={(v) => setF2({ heldOut: v })} />
        </div>
      </Dialog>
    </div>
  );
}
