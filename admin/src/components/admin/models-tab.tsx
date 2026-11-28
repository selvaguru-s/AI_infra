"use client";

import { useMemo, useState, useTransition } from "react";
import { saveModel, setModelEnabled } from "@/app/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { SimpleSelect, SwitchField, TableFrame, TextAreaInput, TextInput, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Checkbox } from "@gateway/ui/components/ui/checkbox";
import { Label } from "@gateway/ui/components/ui/label";
import { Switch } from "@gateway/ui/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { CAPABILITIES, MODALITIES, capabilityList, emptyModelForm, modelToForm, type AdminModel, type AdminRoute, type ModelForm } from "@/lib/catalog-admin";

const CAP_WORD: Record<string, string> = { chat: "Chat", streaming: "Streaming", tools: "Tools", vision: "Vision", json: "JSON", reasoning: "Reasoning", embeddings: "Embeddings" };

function CheckRow({ id, label, checked, onChange }: { id: string; label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      <Label htmlFor={id} className="font-normal">{label}</Label>
    </div>
  );
}

const toggle = (list: string[], v: string, on: boolean) => (on ? [...new Set([...list, v])] : list.filter((x) => x !== v));

const KIND_WORD: Record<string, string> = { chat: "Chat", embeddings: "Embeddings", audio: "Audio chat", image: "Image", video: "Video", stt: "Speech to text", tts: "Text to speech", realtime: "Realtime", rerank: "Rerank", ocr: "Document (OCR)" };

export function ModelsTab({ models, routes }: { models: AdminModel[]; routes: AdminRoute[] }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [q, setQ] = useState("");
  const [show, setShow] = useState<"all" | "on" | "off">("all");
  const [form, setForm] = useState<{ isNew: boolean; f: ModelForm } | null>(null);
  const [off, setOff] = useState<AdminModel | null>(null);
  const [dlgErr, setDlgErr] = useState<string | null>(null); // errors appear inside the open dialog

  const counts = useMemo(() => {
    const c: Record<string, { total: number; on: number }> = {};
    for (const r of routes) { const x = (c[r.model] ??= { total: 0, on: 0 }); x.total += 1; if (r.enabled) x.on += 1; }
    return c;
  }, [routes]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return models.filter((m) => (show === "all" || (show === "on") === m.enabled) && (!needle || `${m.public_name} ${m.display_name} ${m.vendor ?? ""} ${m.family ?? ""}`.toLowerCase().includes(needle)));
  }, [models, q, show]);

  const run = (fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, after?: () => void, inDialog = false) =>
    start(async () => {
      setDlgErr(null);
      const r = await fn();
      if (r.ok) { setFlash({ kind: "success", text: r.message ?? "Saved." }); after?.(); }
      else if (inDialog) setDlgErr(r.error);
      else setFlash({ kind: "danger", text: r.error });
    });
  const openForm = (v: { isNew: boolean; f: ModelForm } | null) => { setDlgErr(null); setForm(v); };
  const openOff = (v: AdminModel | null) => { setDlgErr(null); setOff(v); };
  const set = (patch: Partial<ModelForm>) => form && setForm({ ...form, f: { ...form.f, ...patch } });

  return (
    <section className="flex flex-col gap-3" aria-labelledby="models-h">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="models-h" className="text-lg font-semibold tracking-tight">Models</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            What customers see about a model: name, sizes and abilities. Which provider serves it, and at what price, is set on the Offers tab. A model with no offer that is on cannot be used.
          </p>
        </div>
        <Button onClick={() => openForm({ isNew: true, f: emptyModelForm() })}>Add model</Button>
      </div>
      <FlashAlert flash={flash} />
      <div className="flex flex-wrap items-end gap-2">
        <TextInput label="Search models" value={q} onChange={setQ} placeholder="gpt, grok, llama…" className="w-60" />
        <SimpleSelect label="Show" showLabel value={show} onChange={(v) => setShow(v as typeof show)} items={[["all", `All (${models.length})`], ["on", "On"], ["off", "Off"]]} className="w-44" />
      </div>
      <TableFrame>
        <Table aria-label="Models">
          <TableHeader>
            <TableRow>
              <TableHead>Model</TableHead><TableHead>Vendor</TableHead><TableHead>Type</TableHead><TableHead className="text-right">Context</TableHead><TableHead>Abilities</TableHead><TableHead>Stage</TableHead>
              <TableHead className="text-right">Offers on</TableHead><TableHead>Status</TableHead><TableHead><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.length === 0 && <TableRow><TableCell colSpan={9} className="text-muted-foreground">No models match.</TableCell></TableRow>}
            {shown.map((m) => {
              const c = counts[m.public_name] ?? { total: 0, on: 0 };
              return (
                <TableRow key={m.id}>
                  <TableCell><div className="font-medium">{m.display_name}</div><div className="font-mono text-xs text-muted-foreground">{m.public_name}</div></TableCell>
                  <TableCell>{m.vendor ?? "—"}</TableCell>
                  <TableCell className="whitespace-nowrap">{KIND_WORD[m.kind ?? "chat"] ?? m.kind}{m.kind && m.kind !== "chat" && m.kind !== "embeddings" ? <span className="block text-xs text-muted-foreground">not served yet</span> : null}</TableCell>
                  <TableCell className="text-right font-mono">{m.context_length.toLocaleString("en-US")}</TableCell>
                  <TableCell className="min-w-40 max-w-56 whitespace-normal break-words text-sm">{capabilityList(m).map((x) => CAP_WORD[x] ?? x).join(", ") || "—"}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {m.status === "deprecated" ? <Tone tone="bad">Deprecated</Tone> : m.lifecycle === "preview" ? <Tone tone="warn">Preview</Tone> : <Tone tone="good">Available</Tone>}
                  </TableCell>
                  <TableCell className="text-right font-mono">{c.on} of {c.total}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <Switch checked={m.enabled} aria-label={m.enabled ? `${m.public_name} is on` : `${m.public_name} is off`}
                        onCheckedChange={(v) => { if (pending) return; if (!v) openOff(m); else run(() => setModelEnabled(m.public_name, true)); }} />
                      <span className="text-sm" aria-hidden="true">{m.enabled ? "On" : "Off"}</span>
                    </div>
                  </TableCell>
                  <TableCell className="text-right"><Button size="sm" variant="outline" aria-label={`Edit ${m.public_name}`} onClick={() => openForm({ isNew: false, f: modelToForm(m) })}>Edit</Button></TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>

      <Dialog isOpen={!!form} onClose={() => openForm(null)} title={form?.isNew ? "Add a model" : `Edit ${form?.f.name ?? "model"}`}>
        {form && (
          <div className="flex flex-col gap-4">
            <FlashAlert flash={dlgErr ? { kind: "danger", text: dlgErr } : null} />
            <TextInput label="Name" value={form.f.name} onChange={(v) => set({ name: v })} disabled={!form.isNew} autoComplete="off" spellCheck={false}
              hint={form.isNew ? "What customers write as the model. Lowercase letters, digits, . _ and -. It cannot be changed later." : "The name cannot be changed."} />
            <TextInput label="Display name" value={form.f.displayName} onChange={(v) => set({ displayName: v })} maxLength={100} />
            <div className="grid gap-3 sm:grid-cols-2">
              <TextInput label="Vendor" value={form.f.vendor} onChange={(v) => set({ vendor: v })} hint="Who made the model, for example OpenAI." />
              <TextInput label="Family" value={form.f.family} onChange={(v) => set({ family: v })} hint="For example gpt or llama." />
            </div>
            <TextAreaInput label="Description" value={form.f.description} onChange={(v) => set({ description: v })} rows={3} maxLength={1000} />
            <div className="grid gap-3 sm:grid-cols-3">
              <TextInput label="Context size" value={form.f.context} onChange={(v) => set({ context: v })} inputMode="numeric" hint="Tokens in one request." />
              <TextInput label="Maximum input" value={form.f.maxInput} onChange={(v) => set({ maxInput: v })} inputMode="numeric" hint="Optional" />
              <TextInput label="Maximum output" value={form.f.maxOutput} onChange={(v) => set({ maxOutput: v })} inputMode="numeric" hint="Optional" />
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <TextInput label="Release date" value={form.f.released} onChange={(v) => set({ released: v })} placeholder="2026-03-31" />
              <TextInput label="Knowledge cutoff" value={form.f.cutoff} onChange={(v) => set({ cutoff: v })} placeholder="2025-12-01" />
              <TextInput label="Version" value={form.f.version} onChange={(v) => set({ version: v })} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <SimpleSelect label="Stage" showLabel value={form.f.lifecycle} onChange={(v) => set({ lifecycle: v as ModelForm["lifecycle"] })} items={[["ga", "Available"], ["preview", "Preview"]]} />
              <SimpleSelect label="Status" showLabel value={form.f.status} onChange={(v) => set({ status: v as ModelForm["status"] })} items={[["active", "Active"], ["deprecated", "Deprecated"]]} />
            </div>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-sm font-medium">Abilities</legend>
              <div className="grid gap-2 sm:grid-cols-3">
                {CAPABILITIES.map((c) => <CheckRow key={c} id={`cap-${c}`} label={CAP_WORD[c]} checked={!!form.f.capabilities[c]} onChange={(v) => set({ capabilities: { ...form.f.capabilities, [c]: v } })} />)}
              </div>
            </fieldset>
            <div className="grid gap-4 sm:grid-cols-2">
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1 text-sm font-medium">Accepts</legend>
                {MODALITIES.map((m) => <CheckRow key={m} id={`in-${m}`} label={m} checked={form.f.inputs.includes(m)} onChange={(v) => set({ inputs: toggle(form.f.inputs, m, v) })} />)}
              </fieldset>
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1 text-sm font-medium">Produces</legend>
                {MODALITIES.map((m) => <CheckRow key={m} id={`out-${m}`} label={m} checked={form.f.outputs.includes(m)} onChange={(v) => set({ outputs: toggle(form.f.outputs, m, v) })} />)}
              </fieldset>
            </div>
            <SwitchField label="On" checked={form.f.enabled} onChange={(v) => set({ enabled: v })} description="Off hides the model and stops serving it; its offers are kept." />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => openForm(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => run(() => saveModel(form.isNew, form.f), () => openForm(null), true)}>{form.isNew ? "Add model" : "Save"}</Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog isOpen={!!off} onClose={() => openOff(null)} title={`Switch off ${off?.display_name ?? ""}?`}>
        {off && (
          <div className="flex flex-col gap-4">
            <FlashAlert flash={dlgErr ? { kind: "danger", text: dlgErr } : null} />
            <p className="text-sm">
              Customers can no longer use <span className="font-mono">{off.public_name}</span> and it disappears from the Models page within about a minute. Requests that name it get a &quot;model not found&quot; error.
              Its offers and aliases are kept, and you can switch it back on at any time.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => openOff(null)}>Keep it on</Button>
              <Button variant="destructive" disabled={pending} onClick={() => run(() => setModelEnabled(off.public_name, false), () => openOff(null), true)}>Switch off</Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
