"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { FileText } from "lucide-react";
import { createPrompt } from "@/app/(app)/prompts-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { EmptyState } from "@/components/empty-state";
import { TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { emptyVersion, PromptEditor } from "@/components/prompt-editor";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";

export type PromptListRow = { id: string; slug: string; description: string | null; updated_at: string; latest: number; labels: Record<string, number> };

export function PromptsView({ prompts, models, project, canManage }: { prompts: PromptListRow[]; models: string[]; project: { id: string; name: string } | null; canManage: boolean }) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [version, setVersion] = useState(emptyVersion());
  const [err, setErr] = useState<string | null>(null);

  if (!project) {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">Prompts</h1>
        <p className="mt-2 text-sm text-muted-foreground">Prompts belong to a project. <Link href="/projects" className="link">Create a project</Link> first.</p>
      </div>
    );
  }

  const save = () => start(async () => {
    const r = await createPrompt(slug, description, version);
    if (!r.ok) { setErr(r.error); return; }
    setOpen(false);
    router.push(`/prompts/${r.slug}`);
  });

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader
        title="Prompts"
        description={<>Keep the text your app sends to a model here, with a history of every change. Your code sends the prompt&rsquo;s name and the gateway fills in the details, so you can improve a prompt without deploying code. Showing project <b className="text-foreground">{project.name}</b>.</>}
        actions={canManage ? <Button onClick={() => { setErr(null); setSlug(""); setDescription(""); setVersion(emptyVersion()); setOpen(true); }}>New prompt</Button> : undefined}
      />
      <FlashAlert flash={flash} />
      <TableFrame>
        <Table aria-label="Prompts">
          <TableHeader>
            <TableRow><TableHead>Prompt</TableHead><TableHead>Latest</TableHead><TableHead>Live labels</TableHead><TableHead>Updated</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {prompts.length === 0 && (
              <TableRow><TableCell colSpan={4}><EmptyState icon={FileText} title="No prompts yet" hint="Create one to version the instructions your app sends to a model." /></TableCell></TableRow>
            )}
            {prompts.map((p) => (
              <TableRow key={p.id} data-testid="prompt-row" data-slug={p.slug}>
                <TableCell className="font-medium"><Link href={`/prompts/${p.slug}`} className="link"><code>{p.slug}</code></Link>{p.description && <div className="text-xs font-normal text-muted-foreground">{p.description}</div>}</TableCell>
                <TableCell>v{p.latest}</TableCell>
                <TableCell>{Object.entries(p.labels).length ? <span className="flex flex-wrap gap-1.5">{Object.entries(p.labels).map(([l, v]) => <Tone key={l}>{l} → v{v}</Tone>)}</span> : <span className="text-muted-foreground">None</span>}</TableCell>
                <TableCell className="text-muted-foreground">{new Date(p.updated_at).toLocaleString()}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>

      <Dialog isOpen={open} onClose={() => setOpen(false)} title="New prompt"
        footer={<><Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button><Button onClick={save} disabled={pending}>Create prompt</Button></>}>
        <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <TextInput label="Name" value={slug} onChange={setSlug} placeholder="support-reply" hint="Lowercase letters, numbers, - and _. Your code sends this name." />
          <TextInput label="Description (optional)" value={description} onChange={setDescription} maxLength={500} />
          <PromptEditor value={version} onChange={setVersion} models={models} />
          {err && <p role="alert" className="text-sm text-[color:var(--destructive-text)]">{err}</p>}
          <button type="submit" hidden />
        </form>
      </Dialog>
    </div>
  );
}
