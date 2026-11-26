"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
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
import { deleteAllTrainingSamples, deleteTrainingSample } from "@/app/(app)/training-data-actions";
import { EmptyState } from "@/components/empty-state";
import { EXPORT_LIMIT, hasSampleFilters, maskCountsText, previewOf, type SampleFilters, type SampleRow } from "@/lib/training-samples";
import type { Summary } from "@/lib/training-store";

const RANGES = [["24h", "Last 24 hours"], ["7d", "Last 7 days"], ["30d", "Last 30 days"], ["custom", "Custom range"]] as const;
const APIS = [["", "Any format"], ["chat", "Chat completions"], ["messages", "Messages"], ["responses", "Responses"]] as const;
const THUMBS = [["", "Any rating"], ["up", "Thumbs up"], ["down", "Thumbs down"]] as const;
const API_LABEL: Record<string, string> = { chat: "Chat", messages: "Messages", responses: "Responses" };

type Row = SampleRow & { rating: "up" | "down" | null };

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

export function TrainingView({ rows, next, filters, options, summary, totalAll, collecting, projectName, canDelete, error, baseQuery, isFirstPage, thumbsCapped }: {
  rows: Row[]; next: string | null; filters: SampleFilters; options: { models: string[]; useCases: string[] }; summary: Summary | null; totalAll: number; collecting: boolean;
  projectName: string; canDelete: boolean; error: string | null; baseQuery: string; isFirstPage: boolean; thumbsCapped: boolean;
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
            <Button variant="outline" asChild><a href={`/training/export${query() ? `?${query()}` : ""}`} download>Download JSONL</a></Button>
            {canDelete && <Button variant="outline" disabled={totalAll === 0} onClick={() => { setErr(null); setAll(true); }}>Delete all samples</Button>}
          </>
        }
      />
      <FlashAlert flash={flash} />
      {error && <Alert variant="destructive" role="alert"><CircleAlert aria-hidden /><AlertTitle className="line-clamp-none">{error}</AlertTitle></Alert>}

      <p className="text-sm text-muted-foreground">
        Collection is <strong>{collecting ? "On" : "Off"}</strong> for this project. <Link className="underline" href="/settings">Change it in Settings</Link>. Samples are used only to build your own training datasets.
        The download holds up to {EXPORT_LIMIT.toLocaleString("en-US")} samples in the OpenAI chat fine-tuning format (one JSON object per line).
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
                <TableRow key={r.request_id}>
                  <TableCell className="whitespace-nowrap text-xs">{r.created_at.slice(0, 19).replace("T", " ")}</TableCell>
                  <TableCell className="max-w-72 text-xs">{p.prompt || "—"}</TableCell>
                  <TableCell className="max-w-72 text-xs">{p.answer || "—"}</TableCell>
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
    </div>
  );
}
