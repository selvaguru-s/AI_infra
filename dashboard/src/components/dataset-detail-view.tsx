"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { deleteDataset, deleteItem, newDatasetVersion, updateItem } from "@/app/(app)/datasets-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { TableFrame, TextAreaInput, TextInput, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Switch } from "@gateway/ui/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { TrainingReport } from "@/components/training-report";
import type { BuildReport } from "@/lib/training-build";
import type { ItemMessage } from "@/lib/dataset-filter";
import { clip, describeSource, messageText, questionOf } from "@/lib/datasets";

export type ItemRow = { id: string; input_messages: ItemMessage[]; original_answer: string | null; expected_answer: string | null; label: string | null; included: boolean; held_out?: boolean; relabelled_by?: string | null };
export type VersionLink = { id: string; version: number; frozen: boolean };

export function DatasetDetailView({ dataset, report, items, versions, page, pages, total, canManage }: {
  dataset: { id: string; name: string; version: number; size: number; frozen: boolean; source: Record<string, unknown>; created_at: string; purpose?: string };
  report?: BuildReport | null;
  items: ItemRow[]; versions: VersionLink[]; page: number; pages: number; total: number; canManage: boolean;
}) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [edit, setEdit] = useState<ItemRow | null>(null);
  const [expected, setExpected] = useState("");
  const [label, setLabel] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const editable = canManage && !dataset.frozen;

  const act = (fn: () => Promise<{ ok: boolean; message?: string; error?: string; datasetId?: string }>, after?: (id?: string) => void) => start(async () => {
    const r = await fn();
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error ?? "Something went wrong." });
    if (r.ok) { after?.(r.datasetId); router.refresh(); }
  });
  const open = (it: ItemRow) => { setErr(null); setExpected(it.expected_answer ?? ""); setLabel(it.label ?? ""); setEdit(it); };
  const included = items.filter((i) => i.included).length;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader
        title={`${dataset.name} v${dataset.version}`}
        description={<><span data-testid="dataset-size">{dataset.size.toLocaleString()} items</span> · {describeSource(dataset.source)}. <Link href="/datasets" className="link">All datasets</Link></>}
        actions={canManage ? <>
          <Button variant="outline" disabled={pending} onClick={() => act(() => newDatasetVersion(dataset.id), (id) => id && router.push(`/datasets/${id}`))}>New version</Button>
          <Button variant="outline" className="text-[color:var(--destructive-text)]" onClick={() => setConfirmDelete(true)}>Delete dataset</Button>
        </> : undefined}
      />
      <FlashAlert flash={flash} />
      {dataset.frozen && (
        <p role="status" data-testid="frozen-note" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
          <Tone tone="warn" className="mr-2">Frozen</Tone>An evaluation used this version, so it can no longer change and results stay comparable. Use <b>New version</b> to make an editable copy.
        </p>
      )}
      {versions.length > 1 && (
        <p className="text-sm text-muted-foreground">Versions: {versions.map((v) => v.version === dataset.version ? <b key={v.id} className="mr-2 text-foreground">v{v.version}</b> : <Link key={v.id} href={`/datasets/${v.id}`} className="link mr-2">v{v.version}{v.frozen ? " (frozen)" : ""}</Link>)}</p>
      )}

      {report && <TrainingReport report={report} />}

      <TableFrame>
        <Table aria-label="Test cases">
          <TableHeader>
            <TableRow><TableHead>Question</TableHead><TableHead>Answer we got</TableHead><TableHead>Answer we want</TableHead><TableHead>Label</TableHead><TableHead>Use</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {items.length === 0 && <TableRow><TableCell colSpan={6} className="text-muted-foreground">No test cases.</TableCell></TableRow>}
            {items.map((it) => (
              <TableRow key={it.id} data-testid="item-row" data-id={it.id} data-included={it.included} className={`[&>td]:align-top ${it.included ? "" : "opacity-60"}`}>
                <TableCell className="min-w-48 max-w-xs whitespace-normal break-words">{clip(questionOf(it.input_messages))}</TableCell>
                <TableCell className="min-w-48 max-w-xs whitespace-normal break-words text-muted-foreground">{clip(it.original_answer) || "—"}</TableCell>
                <TableCell className="min-w-48 max-w-xs whitespace-normal break-words">{clip(it.expected_answer) || <span className="text-muted-foreground">—</span>}{it.relabelled_by ? <Tone tone="neutral" className="ml-1" ><span data-testid="rewritten-by">Rewritten by {it.relabelled_by}</span></Tone> : null}</TableCell>
                <TableCell>{it.label ?? <span className="text-muted-foreground">—</span>}{it.held_out ? <Tone tone="neutral" className="ml-1">Held out</Tone> : null}</TableCell>
                <TableCell>
                  <Switch checked={it.included} disabled={!editable || pending} aria-label={`Use in evaluations: ${clip(questionOf(it.input_messages), 40)}`} onCheckedChange={(v) => act(() => updateItem(it.id, { included: v }))} />
                </TableCell>
                <TableCell>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="outline" onClick={() => open(it)} aria-label={`${editable ? "Edit" : "View"}: ${clip(questionOf(it.input_messages), 40)}`}>{editable ? "Edit" : "View"}</Button>
                    {editable && <Button size="sm" variant="outline" disabled={pending} onClick={() => act(() => deleteItem(it.id))} aria-label={`Remove: ${clip(questionOf(it.input_messages), 40)}`}>Remove</Button>}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>
      {pages > 1 && (
        <nav aria-label="Pages" className="flex items-center justify-between text-sm">
          <span data-testid="page-info">Page {page} of {pages} · {total.toLocaleString()} items{included !== items.length ? ` · ${included} of ${items.length} used on this page` : ""}</span>
          <span className="flex gap-2">
            {page > 1 ? <Button asChild size="sm" variant="outline"><Link href={`/datasets/${dataset.id}?page=${page - 1}`}>Previous</Link></Button> : <Button size="sm" variant="outline" disabled>Previous</Button>}
            {page < pages ? <Button asChild size="sm" variant="outline"><Link href={`/datasets/${dataset.id}?page=${page + 1}`}>Next</Link></Button> : <Button size="sm" variant="outline" disabled>Next</Button>}
          </span>
        </nav>
      )}

      <Dialog isOpen={edit !== null} onClose={() => setEdit(null)} title={editable ? "Edit test case" : "Test case"}
        footer={<><Button variant="outline" onClick={() => setEdit(null)}>{editable ? "Cancel" : "Close"}</Button>
          {editable && <Button disabled={pending} onClick={() => edit && start(async () => {
            const r = await updateItem(edit.id, { expected_answer: expected, label });
            if (!r.ok) { setErr(r.error); return; }
            setEdit(null); setFlash({ kind: "success", text: "Saved." }); router.refresh();
          })}>Save</Button>}</>}>
        {edit && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5"><span className="text-sm font-medium">Messages sent</span>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-2 text-xs" data-testid="item-messages">{edit.input_messages.map((m) => `[${m.role}]\n${messageText(m)}`).join("\n\n")}</pre></div>
            <div className="flex flex-col gap-1.5"><span className="text-sm font-medium">Answer we got</span>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-2 text-xs">{edit.original_answer ?? "—"}</pre></div>
            <TextAreaInput label="Answer we want" value={expected} onChange={setExpected} rows={4} disabled={!editable} placeholder="Optional. A judge can compare new answers with this." />
            <TextInput label="Label" value={label} onChange={setLabel} maxLength={100} disabled={!editable} placeholder="e.g. refund" />
            {err && <p role="alert" className="text-sm text-[color:var(--destructive-text)]">{err}</p>}
          </div>
        )}
      </Dialog>

      <Dialog isOpen={confirmDelete} onClose={() => setConfirmDelete(false)} title={`Delete ${dataset.name} v${dataset.version}?`}
        footer={<><Button variant="outline" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="destructive" disabled={pending} onClick={() => start(async () => { const r = await deleteDataset(dataset.id); if (r.ok) router.push("/datasets"); else { setConfirmDelete(false); setFlash({ kind: "danger", text: r.error }); } })}>Delete dataset</Button></>}>
        <p className="text-sm">This version and its {dataset.size.toLocaleString()} items are removed. Other versions are not affected.</p>
      </Dialog>
    </div>
  );
}
