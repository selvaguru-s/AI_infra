"use client";

import { useMemo, useState, useTransition } from "react";
import { saveAlias } from "@/app/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { SimpleSelect, TableFrame, TextInput } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Switch } from "@gateway/ui/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import type { AdminModel } from "@/lib/catalog-admin";

type Alias = { alias: string; model: string; enabled: boolean };

export function AliasesTab({ aliases, models }: { aliases: Alias[]; models: AdminModel[] }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [form, setForm] = useState<{ isNew: boolean; alias: string; model: string; enabled: boolean } | null>(null);
  const [dlgErr, setDlgErr] = useState<string | null>(null); // errors appear inside the open dialog
  const names = useMemo(() => new Map(models.map((m) => [m.public_name, m.display_name])), [models]);

  const run = (fn: () => ReturnType<typeof saveAlias>, after?: () => void, inDialog = false) =>
    start(async () => {
      setDlgErr(null);
      const r = await fn();
      if (r.ok) { setFlash({ kind: "success", text: r.message ?? "Saved." }); after?.(); }
      else if (inDialog) setDlgErr(r.error);
      else setFlash({ kind: "danger", text: r.error });
    });
  const openForm = (v: typeof form) => { setDlgErr(null); setForm(v); };

  return (
    <section className="flex flex-col gap-3" aria-labelledby="aliases-h">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="aliases-h" className="text-lg font-semibold tracking-tight">Aliases</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Other names that reach a model, for example <span className="font-mono">claude-sonnet-5.5</span> for <span className="font-mono">claude-sonnet-5-5</span>. A real model name always wins over an alias.
            An alias is switched off, never deleted.
          </p>
        </div>
        <Button onClick={() => openForm({ isNew: true, alias: "", model: "", enabled: true })}>Add alias</Button>
      </div>
      <FlashAlert flash={flash} />
      <TableFrame>
        <Table aria-label="Aliases">
          <TableHeader><TableRow><TableHead>Alias</TableHead><TableHead>Points to</TableHead><TableHead>Status</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
          <TableBody>
            {aliases.length === 0 && <TableRow><TableCell colSpan={4} className="text-muted-foreground">No aliases yet.</TableCell></TableRow>}
            {aliases.map((a) => (
              <TableRow key={a.alias}>
                <TableCell className="font-mono text-sm">{a.alias}</TableCell>
                <TableCell><div className="font-medium">{names.get(a.model) ?? a.model}</div><div className="font-mono text-xs text-muted-foreground">{a.model}</div></TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <Switch checked={a.enabled} aria-label={a.enabled ? `Alias ${a.alias} is on` : `Alias ${a.alias} is off`} onCheckedChange={(v) => { if (!pending) run(() => saveAlias(false, a.alias, a.model, v)); }} />
                    <span className="text-sm" aria-hidden="true">{a.enabled ? "On" : "Off"}</span>
                  </div>
                </TableCell>
                <TableCell className="text-right"><Button size="sm" variant="outline" aria-label={`Edit alias ${a.alias}`} onClick={() => openForm({ isNew: false, alias: a.alias, model: a.model, enabled: a.enabled })}>Edit</Button></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>

      <Dialog isOpen={!!form} onClose={() => openForm(null)} title={form?.isNew ? "Add an alias" : `Edit alias ${form?.alias ?? ""}`}>
        {form && (
          <div className="flex flex-col gap-4">
            <FlashAlert flash={dlgErr ? { kind: "danger", text: dlgErr } : null} />
            <TextInput label="Alias" value={form.alias} onChange={(v) => setForm({ ...form, alias: v })} disabled={!form.isNew} autoComplete="off" spellCheck={false}
              hint={form.isNew ? "Lowercase letters, digits, . _ and - (no slashes). It cannot be changed later." : "The alias cannot be changed."} />
            <SimpleSelect label="Points to" showLabel value={form.model} onChange={(v) => setForm({ ...form, model: v })} items={[["", "Choose a model…"], ...models.map((m) => [m.public_name, `${m.display_name} (${m.public_name})`] as const)]} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => openForm(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => run(() => saveAlias(form.isNew, form.alias, form.model, form.enabled), () => openForm(null), true)}>{form.isNew ? "Add alias" : "Save"}</Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
