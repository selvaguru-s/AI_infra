"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState, useTransition } from "react";
import { Database } from "lucide-react";
import { createDatasetFromLogs, createDatasetFromUpload } from "@/app/(app)/datasets-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { EmptyState } from "@/components/empty-state";
import { SimpleSelect, TableFrame, TextAreaInput, TextInput, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { describeSource, MAX_UPLOAD_BYTES, parseJsonl, type LineError } from "@/lib/datasets";
import { UseInCode } from "@/components/use-in-code";
import { ReadinessCard } from "@/components/readiness-card";
import type { Step } from "@/lib/readiness";

export type DatasetRow = { id: string; name: string; version: number; size: number; frozen: boolean; source: Record<string, unknown>; created_at: string };

const STATUS = [["ok", "Successful requests"], ["error", "Failed requests"], ["any", "All requests"]] as const;
const FEEDBACK = [["any", "With or without a rating"], ["up", "Rated thumbs up"], ["down", "Rated thumbs down"]] as const;

export function DatasetsView({ datasets, models, project, canManage, readiness }: { readiness?: Step[]; datasets: DatasetRow[]; models: string[]; project: { id: string; name: string } | null; canManage: boolean }) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"logs" | "upload">("logs");
  const [name, setName] = useState("");
  const [f, setF] = useState({ model: "", tag: "", from: "", to: "", status: "ok", feedback: "any", size: "100" });
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [lineErrors, setLineErrors] = useState<LineError[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  const preview = useMemo(() => (mode === "upload" && text.trim() ? parseJsonl(text) : null), [mode, text]);

  if (!project) {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">Datasets</h1>
        <p className="mt-2 text-sm text-muted-foreground">Datasets belong to a project. <Link href="/projects" className="link">Create a project</Link> first.</p>
      </div>
    );
  }

  const begin = () => { setErr(null); setLineErrors([]); setName(""); setText(""); setF({ model: "", tag: "", from: "", to: "", status: "ok", feedback: "any", size: "100" }); setMode("logs"); setOpen(true); };

  const save = () => start(async () => {
    setErr(null); setLineErrors([]);
    const r = mode === "logs"
      ? await createDatasetFromLogs(name, { ...f, size: f.size === "" ? undefined : Number(f.size) })
      : await createDatasetFromUpload(name, text);
    if (!r.ok) { setErr(r.error); setLineErrors(r.lineErrors ?? []); return; }
    setOpen(false);
    router.push(`/datasets/${r.datasetId}`);
  });

  async function readFile(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_UPLOAD_BYTES) { setErr(`The file is larger than ${MAX_UPLOAD_BYTES / 1_000_000} MB.`); return; }
    setText(await file.text());
    if (!name) setName(file.name.replace(/\.[^.]+$/, ""));
  }

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader
        title="Datasets"
        description={<>A dataset is a set of test cases: a question, the answer you got, and the answer you want. Build one from real traffic or upload a file, then use it to compare models before you switch. Showing project <b className="text-foreground">{project.name}</b>.</>}
        actions={canManage ? <Button onClick={begin}>New dataset</Button> : undefined}
      />
      <FlashAlert flash={flash} />
      <ReadinessCard steps={readiness} page="datasets" />
      <UseInCode kind="tags" collapsed intro={<>To build a dataset from one customer or one feature, tag your requests. Tags and thumbs only filter requests sent after you start sending them.</>} />
      <TableFrame>
        <Table aria-label="Datasets">
          <TableHeader><TableRow><TableHead>Dataset</TableHead><TableHead>Version</TableHead><TableHead>Items</TableHead><TableHead>Built from</TableHead><TableHead>Created</TableHead></TableRow></TableHeader>
          <TableBody>
            {datasets.length === 0 && (
              <TableRow><TableCell colSpan={5}><EmptyState icon={Database} title="No datasets yet" hint="Create one from your logged requests (turn on “Store prompt and response bodies” in Settings first) or upload a JSONL file." /></TableCell></TableRow>
            )}
            {datasets.map((d) => (
              <TableRow key={d.id} data-testid="dataset-row" data-name={d.name} data-version={d.version} data-size={d.size}>
                <TableCell className="font-medium"><Link href={`/datasets/${d.id}`} className="link">{d.name}</Link></TableCell>
                <TableCell>v{d.version} {d.frozen && <Tone tone="warn" className="ml-1">Frozen</Tone>}</TableCell>
                <TableCell>{d.size.toLocaleString()}</TableCell>
                <TableCell className="text-muted-foreground">{describeSource(d.source)}</TableCell>
                <TableCell className="text-muted-foreground">{new Date(d.created_at).toLocaleString()}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>

      <Dialog isOpen={open} onClose={() => setOpen(false)} title="New dataset"
        footer={<><Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button><Button onClick={save} disabled={pending || (mode === "upload" && !text.trim())}>{pending ? "Creating…" : "Create dataset"}</Button></>}>
        <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <div role="group" aria-label="Where the test cases come from" className="flex gap-2">
            <Button type="button" size="sm" variant={mode === "logs" ? "default" : "outline"} aria-pressed={mode === "logs"} onClick={() => setMode("logs")}>From my requests</Button>
            <Button type="button" size="sm" variant={mode === "upload" ? "default" : "outline"} aria-pressed={mode === "upload"} onClick={() => setMode("upload")}>Upload a file</Button>
          </div>
          <TextInput label="Name" value={name} onChange={setName} placeholder="support-questions" maxLength={100} />
          {mode === "logs" ? (
            <>
              <p className="text-sm text-muted-foreground">Picks real requests of this project at random (the same choice can be repeated). Needs “Store prompt and response bodies” on in Settings while the traffic ran. Streamed requests have no stored answer and are left out.</p>
              <div className="grid gap-4 sm:grid-cols-2">
                <SimpleSelect label="Model" value={f.model} onChange={(v) => setF({ ...f, model: v })} items={[["", "Any model"], ...models.map((m) => [m, m] as const)]} showLabel />
                <TextInput label="Tag (optional)" value={f.tag} onChange={(v) => setF({ ...f, tag: v })} placeholder="customer=acme" />
                <TextInput label="From (optional)" type="date" value={f.from} onChange={(v) => setF({ ...f, from: v })} />
                <TextInput label="Until (optional)" type="date" value={f.to} onChange={(v) => setF({ ...f, to: v })} />
                <SimpleSelect label="Status" value={f.status} onChange={(v) => setF({ ...f, status: v })} items={STATUS} showLabel />
                <SimpleSelect label="Rating" value={f.feedback} onChange={(v) => setF({ ...f, feedback: v })} items={FEEDBACK} showLabel />
                <TextInput label="How many requests (1 to 1000)" value={f.size} onChange={(v) => setF({ ...f, size: v.replace(/\D/g, "") })} inputMode="numeric" />
              </div>
            </>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">One test case per line (JSONL), for example <code>{`{"input": "Where is my order?", "expected_answer": "Ask for the order number."}`}</code> or <code>{`{"messages": [{"role": "user", "content": "..."}], "label": "refund"}`}</code>.</p>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="ds-file" className="text-sm font-medium">File (optional)</label>
                <input id="ds-file" ref={fileRef} type="file" accept=".jsonl,.json,.txt,application/json" onChange={(e) => readFile(e.target.files?.[0])} className="text-sm" />
              </div>
              <TextAreaInput label="JSONL text" value={text} onChange={setText} rows={8} className="font-mono" spellCheck={false} />
              {preview && (
                <p className="text-sm" data-testid="jsonl-preview" role="status">
                  {preview.items.length} test case{preview.items.length === 1 ? "" : "s"} ready{preview.errors.length ? `, ${preview.errors.length >= 50 ? "50 or more" : preview.errors.length} line${preview.errors.length === 1 ? "" : "s"} with problems` : ""}.
                </p>
              )}
            </>
          )}
          {err && <p role="alert" className="text-sm text-[color:var(--destructive-text)]">{err}</p>}
          {(lineErrors.length > 0 || (preview && preview.errors.length > 0)) && (
            <ul className="max-h-40 overflow-auto rounded-md border p-2 text-sm" data-testid="line-errors" aria-label="Lines with problems">
              {(lineErrors.length ? lineErrors : preview!.errors).map((e, i) => <li key={i}>{e.line > 0 ? <>Line {e.line}: </> : null}{e.message}</li>)}
            </ul>
          )}
          <button type="submit" hidden />
        </form>
      </Dialog>
    </div>
  );
}
