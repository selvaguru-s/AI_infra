"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { saveBaseModel, setBaseModelEnabled } from "@/app/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { TableFrame, TextAreaInput, TextInput, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Switch } from "@gateway/ui/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { ACTION_WORD, baseModelToForm, emptyBaseModelForm, licenseState, sizeText, validateBaseModelForm, type BaseModel, type BaseModelChange, type BaseModelForm } from "@/lib/base-models";

export function BaseModelsView({ models, changes }: { models: BaseModel[]; changes: BaseModelChange[] }) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [dlg, setDlg] = useState<{ id: string | null; f: BaseModelForm } | null>(null);
  const [dlgErr, setDlgErr] = useState<string | null>(null); // an error belongs INSIDE the open dialog
  const set = (patch: Partial<BaseModelForm>) => dlg && setDlg({ ...dlg, f: { ...dlg.f, ...patch } });
  const today = new Date().toISOString().slice(0, 10);

  const toggle = (m: BaseModel, on: boolean) => start(async () => {
    const r = await setBaseModelEnabled(m.id, on);
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
    router.refresh();
  });
  const save = () => dlg && start(async () => {
    setDlgErr(null);
    const problem = validateBaseModelForm(dlg.f);
    if (problem) { setDlgErr(problem); return; }
    const r = await saveBaseModel(dlg.id, dlg.f);
    if (r.ok) { setDlg(null); setFlash({ kind: "success", text: r.message ?? "Saved." }); router.refresh(); } else setDlgErr(r.error);
  });

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4">
      <PageHeader title="Base models" description="Open-source models customers can ask us to fine-tune. A model is only offered once you switch it on, and you can only switch it on after you confirm its licence."
        actions={<Button onClick={() => { setDlgErr(null); setDlg({ id: null, f: emptyBaseModelForm }); }}>Add a model</Button>} />
      <FlashAlert flash={flash} />
      <TableFrame>
        <Table aria-label="Base models">
          <TableHeader>
            <TableRow>
              <TableHead>Offered</TableHead><TableHead>Model</TableHead><TableHead className="text-right">Size</TableHead><TableHead className="text-right">Context</TableHead>
              <TableHead className="text-right">Examples</TableHead><TableHead>Licence</TableHead><TableHead className="text-right">Training / 1k examples</TableHead>
              <TableHead className="text-right">Input / Output per 1M</TableHead><TableHead><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {models.length === 0 && <TableRow><TableCell colSpan={9} className="text-muted-foreground">No models yet. Add one.</TableCell></TableRow>}
            {models.map((m) => {
              const lic = licenseState(m);
              return (
                <TableRow key={m.id} data-testid="base-model-row" data-repo={m.hf_repo}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <Switch checked={m.enabled} disabled={pending} aria-label={`Offer ${m.display_name} to customers`} onCheckedChange={(v) => toggle(m, v)} />
                      <span className="text-xs">{m.enabled ? "On" : "Off"}</span>
                    </div>
                  </TableCell>
                  <TableCell><div className="font-medium">{m.display_name}</div><div className="text-xs text-muted-foreground">{m.hf_repo}</div></TableCell>
                  <TableCell className="text-right tabular-nums">{sizeText(m.params_b)}</TableCell>
                  <TableCell className="text-right tabular-nums">{m.context_length ? m.context_length.toLocaleString("en-US") : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{m.min_examples.toLocaleString("en-US")} to {m.max_examples.toLocaleString("en-US")}</TableCell>
                  <TableCell className="min-w-40 max-w-56 whitespace-normal break-words text-xs">
                    <Tone tone={lic.confirmed ? "good" : "warn"}>{lic.confirmed ? "Confirmed" : "Not confirmed"}</Tone>
                    <div className="mt-1 text-muted-foreground">{lic.text}</div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">${Number(m.train_price_usd_per_1k).toFixed(2)}</TableCell>
                  <TableCell className="text-right tabular-nums">${Number(m.input_price_per_1m).toFixed(2)} / ${Number(m.output_price_per_1m).toFixed(2)}</TableCell>
                  <TableCell><Button size="sm" variant="outline" aria-label={`Edit ${m.display_name}`} onClick={() => { setDlgErr(null); setDlg({ id: m.id, f: baseModelToForm(m) }); }}>Edit</Button></TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>

      <section aria-labelledby="bm-history">
        <h2 id="bm-history" className="mb-2 text-sm font-medium">Recent changes</h2>
        {changes.length === 0 ? <p className="text-sm text-muted-foreground">Nothing has changed yet.</p> : (
          <ul className="flex flex-col gap-1 text-sm" data-testid="base-model-history">
            {changes.slice(0, 12).map((c) => (
              <li key={c.id}><span className="text-muted-foreground">{c.at.slice(0, 16).replace("T", " ")} UTC</span> · <strong>{c.label}</strong> {ACTION_WORD[c.action]}{c.actor_email ? ` by ${c.actor_email}` : ""}</li>
            ))}
          </ul>
        )}
      </section>

      <Dialog isOpen={dlg !== null} onClose={() => setDlg(null)} title={dlg?.id ? "Edit base model" : "Add a base model"}
        footer={<><Button variant="ghost" onClick={() => setDlg(null)}>Cancel</Button><Button disabled={pending} onClick={save}>Save model</Button></>}>
        {dlg && (
          <div className="flex flex-col gap-4 text-sm">
            {dlgErr && <FlashAlert flash={{ kind: "danger", text: dlgErr }} />}
            <TextInput label="Hugging Face name" value={dlg.f.hfRepo} onChange={(v) => set({ hfRepo: v })} placeholder="Qwen/Qwen2.5-7B-Instruct" hint="Where the weights come from: owner/model, no spaces." />
            <TextInput label="Display name" value={dlg.f.displayName} onChange={(v) => set({ displayName: v })} placeholder="Qwen 2.5 7B Instruct" />
            <div className="grid gap-3 sm:grid-cols-3">
              <TextInput label="Family" value={dlg.f.family} onChange={(v) => set({ family: v })} placeholder="qwen" />
              <TextInput label="Parameters (billions)" value={dlg.f.paramsB} onChange={(v) => set({ paramsB: v })} inputMode="decimal" placeholder="7.6" />
              <TextInput label="Context (tokens)" value={dlg.f.contextLength} onChange={(v) => set({ contextLength: v.replace(/\D/g, "") })} inputMode="numeric" placeholder="32768" />
            </div>
            <TextInput label="Good for (words, comma separated)" value={dlg.f.goodFor} onChange={(v) => set({ goodFor: v })} placeholder="support, qa, extraction" />
            <div className="grid gap-3 sm:grid-cols-2">
              <TextInput label="Fewest examples" value={dlg.f.minExamples} onChange={(v) => set({ minExamples: v.replace(/\D/g, "") })} inputMode="numeric" />
              <TextInput label="Most examples" value={dlg.f.maxExamples} onChange={(v) => set({ maxExamples: v.replace(/\D/g, "") })} inputMode="numeric" />
            </div>
            <fieldset className="flex flex-col gap-3 rounded-lg border p-3">
              <legend className="px-1 font-medium">Licence (needed before you can switch the model on)</legend>
              <TextInput label="Licence name" value={dlg.f.license} onChange={(v) => set({ license: v })} placeholder="Apache-2.0" />
              <TextInput label="Link to the licence text (https)" value={dlg.f.licenseUrl} onChange={(v) => set({ licenseUrl: v })} placeholder="https://huggingface.co/…/blob/main/LICENSE" />
              <div className="flex items-end gap-2">
                <TextInput label="Date you checked it" type="date" value={dlg.f.licenseCheckedAt} onChange={(v) => set({ licenseCheckedAt: v })} />
                <Button type="button" variant="outline" onClick={() => set({ licenseCheckedAt: today })}>Today</Button>
              </div>
            </fieldset>
            <div className="grid gap-3 sm:grid-cols-3">
              <TextInput label="Training, USD per 1,000 examples" value={dlg.f.trainPrice} onChange={(v) => set({ trainPrice: v })} inputMode="decimal" />
              <TextInput label="Input, USD per 1M tokens" value={dlg.f.inputPrice} onChange={(v) => set({ inputPrice: v })} inputMode="decimal" />
              <TextInput label="Output, USD per 1M tokens" value={dlg.f.outputPrice} onChange={(v) => set({ outputPrice: v })} inputMode="decimal" />
            </div>
            <p className="text-muted-foreground">These prices are suggestions that start every quote. You can still change them for each customer request.</p>
            <TextAreaInput label="Your notes (customers never see these)" value={dlg.f.notes} onChange={(v) => set({ notes: v })} />
          </div>
        )}
      </Dialog>
    </div>
  );
}
