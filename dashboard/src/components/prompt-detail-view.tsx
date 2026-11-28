"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useMemo, useState, useTransition } from "react";
import { addVersion, deleteLabel, deletePrompt, setLabel } from "@/app/(app)/prompts-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { TableFrame, TextInput, SimpleSelect, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { PromptEditor } from "@/components/prompt-editor";
import { UseInCode } from "@/components/use-in-code";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { diffLines, hasChanges, labelMap, messagesText, promoteWording, variablesOf, type PromptMessage } from "@/lib/prompts";

export type VersionRow = { id: string; version: number; messages: PromptMessage[]; default_model: string | null; params: { temperature?: number; max_tokens?: number }; note: string | null; created_at: string };
export type LabelRow = { id: string; label: string; version_id: string };

export function PromptDetailView({ prompt, versions, labels, models, canManage }: {
  prompt: { id: string; slug: string; description: string | null }; versions: VersionRow[]; labels: LabelRow[]; models: string[]; canManage: boolean;
}) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [editor, setEditor] = useState<ReturnType<typeof toInput> | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newLabel, setNewLabel] = useState("staging");
  const [newLabelVersion, setNewLabelVersion] = useState(String(versions[0]?.version ?? 1));
  const map = useMemo(() => labelMap(labels, versions), [labels, versions]);
  const prod = map["production"];
  const byNumber = (n: number) => versions.find((v) => v.version === n);
  // what the "Use in your code" box shows: the production label if there is one, else the first label, else the newest version by number
  const codeLabel = map["production"] !== undefined ? "production" : Object.keys(map)[0];
  const codeVersion = byNumber(codeLabel ? map[codeLabel] : (versions[0]?.version ?? 1));

  function toInput(v: VersionRow) {
    return { messages: v.messages.map((m) => ({ ...m })), defaultModel: v.default_model ?? "", temperature: v.params?.temperature !== undefined ? String(v.params.temperature) : "", maxTokens: v.params?.max_tokens !== undefined ? String(v.params.max_tokens) : "", note: "" };
  }
  const act = (fn: () => Promise<{ ok: boolean; message?: string; error?: string }>) => start(async () => {
    const r = await fn();
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error ?? "Something went wrong." });
    if (r.ok) router.refresh();
  });
  const toggle = (n: number) => setOpen((s) => { const x = new Set(s); if (x.has(n)) x.delete(n); else x.add(n); return x; });

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <PageHeader
        title={prompt.slug}
        description={<>{prompt.description ? `${prompt.description}. ` : ""}Your code sends <code>{`{"prompt": {"id": "${prompt.slug}"}}`}</code> and the gateway uses the version a label points at. <Link href="/prompts" className="link">All prompts</Link></>}
        actions={canManage ? <>
          <Button onClick={() => { setErr(null); setEditor(toInput(versions[0])); }}>New version</Button>
          <Button variant="outline" className="text-[color:var(--destructive-text)]" onClick={() => setConfirmDelete(true)}>Delete prompt</Button>
        </> : undefined}
      />
      <FlashAlert flash={flash} />

      <section aria-labelledby="labels-h" className="flex flex-col gap-3">
        <h2 id="labels-h" className="text-lg font-semibold">Labels</h2>
        <p className="text-sm text-muted-foreground">A label names the version that is live, like <b>production</b>. Move it to promote a new version or to roll back; versions themselves never change.</p>
        <TableFrame>
          <Table aria-label="Labels">
            <TableHeader><TableRow><TableHead>Label</TableHead><TableHead>Points at</TableHead><TableHead>Try it</TableHead>{canManage && <TableHead><span className="sr-only">Actions</span></TableHead>}</TableRow></TableHeader>
            <TableBody>
              {labels.length === 0 && <TableRow><TableCell colSpan={4} className="text-muted-foreground">No labels yet. A request that names only the prompt needs a production label.</TableCell></TableRow>}
              {labels.map((l) => (
                <TableRow key={l.id} data-testid="label-row" data-label={l.label} data-version={map[l.label] ?? ""}>
                  <TableCell><code>{l.label}</code></TableCell>
                  <TableCell>v{map[l.label]}</TableCell>
                  <TableCell><Link className="link" href={`/playground?prompt=${prompt.slug}&label=${l.label}`}>Test {l.label} in Playground</Link></TableCell>
                  {canManage && <TableCell className="text-right"><Button size="sm" variant="outline" disabled={pending} onClick={() => act(() => deleteLabel(l.id))} aria-label={`Remove label ${l.label}`}>Remove</Button></TableCell>}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
        {canManage && (
          <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); const v = byNumber(Number(newLabelVersion)); if (v) act(() => setLabel(prompt.id, newLabel, v.id)); }}>
            <TextInput label="Label" value={newLabel} onChange={setNewLabel} className="w-44" />
            <SimpleSelect label="Version for the label" value={newLabelVersion} onChange={setNewLabelVersion} items={versions.map((v) => [String(v.version), `v${v.version}`] as const)} showLabel className="w-32" />
            <Button type="submit" variant="outline" disabled={pending}>Set label</Button>
          </form>
        )}
      </section>

      <section aria-labelledby="code-h" className="flex flex-col gap-3">
        <h2 id="code-h" className="text-lg font-semibold">Use it in your code</h2>
        <UseInCode kind="prompt" opts={{ model: codeVersion?.default_model ?? models[0], prompt: { slug: prompt.slug, ...(codeLabel ? { label: codeLabel } : { version: codeVersion?.version }), variables: codeVersion ? variablesOf(codeVersion.messages) : [] } }}
          intro={<>This asks for <b>{codeLabel ? `the version the “${codeLabel}” label points at (v${codeVersion?.version})` : `version ${codeVersion?.version}`}</b>.{codeVersion && variablesOf(codeVersion.messages).length > 0 ? <> The values are examples: put your real data in <code>variables</code>.</> : <> This prompt has no <code>{"{{variables}}"}</code>.</>} Your messages are added after the stored ones{codeVersion?.default_model ? <>, and <code>model</code> falls back to <b>{codeVersion.default_model}</b> if left out of a raw HTTP request</> : null}.</>} />
      </section>

      <section aria-labelledby="versions-h" className="flex flex-col gap-3">
        <h2 id="versions-h" className="text-lg font-semibold">Versions</h2>
        <TableFrame>
          <Table aria-label="Versions">
            <TableHeader><TableRow><TableHead>Version</TableHead><TableHead>Note</TableHead><TableHead>Default model</TableHead><TableHead>Saved</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
            <TableBody>
              {versions.map((v) => {
                const prev = byNumber(v.version - 1);
                const diff = prev ? diffLines(messagesText(prev.messages), messagesText(v.messages)) : null;
                const here = Object.entries(map).filter(([, n]) => n === v.version).map(([l]) => l);
                return (
                  <Fragment key={v.id}>
                    <TableRow data-testid="version-row" data-version={v.version}>
                      <TableCell className="font-medium">v{v.version} {here.map((l) => <Tone key={l} className="ml-1">{l}</Tone>)}</TableCell>
                      <TableCell className="text-muted-foreground">{v.note ?? "—"}</TableCell>
                      <TableCell>{v.default_model ?? <span className="text-muted-foreground">—</span>}</TableCell>
                      <TableCell className="text-muted-foreground">{new Date(v.created_at).toLocaleString()}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap justify-end gap-1">
                          <Button size="sm" variant="outline" aria-expanded={open.has(v.version)} onClick={() => toggle(v.version)} aria-label={`${open.has(v.version) ? "Hide" : "Show"} v${v.version}`}>{open.has(v.version) ? "Hide" : "Show"}</Button>
                          <Button size="sm" variant="outline" asChild><Link href={`/playground?prompt=${prompt.slug}&version=${v.version}`} aria-label={`Test v${v.version} in Playground`}>Test</Link></Button>
                          {canManage && <Button size="sm" disabled={pending || prod === v.version} onClick={() => act(() => setLabel(prompt.id, "production", v.id))} aria-label={`${promoteWording(v.version, prod)} (production)`}>{promoteWording(v.version, prod)}</Button>}
                        </div>
                      </TableCell>
                    </TableRow>
                    {open.has(v.version) && (
                      <TableRow key={`${v.id}-d`} data-testid="version-detail">
                        <TableCell colSpan={5} className="bg-muted/30">
                          <div className="flex flex-col gap-3 py-1">
                            <pre className="whitespace-pre-wrap text-sm" data-testid="version-text">{messagesText(v.messages)}</pre>
                            <p className="text-xs text-muted-foreground">Temperature: {v.params?.temperature ?? "not set"} · Maximum reply length: {v.params?.max_tokens ?? "not set"}</p>
                            {diff && (
                              <div data-testid="version-diff">
                                <p className="mb-1 text-xs font-medium">Changes from v{v.version - 1}</p>
                                {hasChanges(diff) ? (
                                  <pre className="overflow-x-auto rounded-md border bg-background p-2 text-xs">
                                    {diff.map((l, i) => <div key={i} data-kind={l.kind} className={l.kind === "add" ? "bg-success/15" : l.kind === "del" ? "bg-destructive/15" : ""}>{l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  "}{l.text}</div>)}
                                  </pre>
                                ) : <p className="text-xs text-muted-foreground">No change in the text (only the model or settings differ).</p>}
                              </div>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        </TableFrame>
      </section>

      <Dialog isOpen={editor !== null} onClose={() => setEditor(null)} title="New version"
        footer={<><Button variant="outline" onClick={() => setEditor(null)}>Cancel</Button>
          <Button disabled={pending} onClick={() => editor && start(async () => {
            const r = await addVersion(prompt.id, editor);
            if (!r.ok) { setErr(r.error); return; }
            setEditor(null); setFlash({ kind: "success", text: r.message }); router.refresh();
          })}>Save new version</Button></>}>
        {editor && (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">This starts from the latest version. Saving creates the next version number; nothing goes live until you move a label.</p>
            <PromptEditor value={editor} onChange={setEditor} models={models} />
            {err && <p role="alert" className="text-sm text-[color:var(--destructive-text)]">{err}</p>}
          </div>
        )}
      </Dialog>

      <Dialog isOpen={confirmDelete} onClose={() => setConfirmDelete(false)} title={`Delete prompt ${prompt.slug}?`}
        footer={<><Button variant="outline" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="destructive" disabled={pending} onClick={() => start(async () => { const r = await deletePrompt(prompt.id); if (r.ok) router.push("/prompts"); else { setConfirmDelete(false); setFlash({ kind: "danger", text: r.error }); } })}>Delete prompt</Button></>}>
        <p className="text-sm">All versions and labels are removed. Requests that name this prompt will fail with &ldquo;prompt not found&rdquo;.</p>
      </Dialog>
    </div>
  );
}
