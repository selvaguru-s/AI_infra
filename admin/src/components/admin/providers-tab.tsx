"use client";

import { useState, useTransition } from "react";
import { saveProvider, setProviderEnabled } from "@/app/actions";
import { ProviderBadge } from "@/components/admin/provider-badge";
import { Dialog } from "@gateway/ui/components/dialog";
import { SwitchField, TableFrame, TextAreaInput, TextInput, Tone } from "@gateway/ui/components/form";
import { Switch } from "@gateway/ui/components/ui/switch";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { emptyProviderForm, envNames, providerToForm, type Provider, type ProviderForm } from "@/lib/catalog-admin";

type Counts = Record<string, { total: number; on: number }>;

export function ProvidersTab({ providers, counts }: { providers: Provider[]; counts: Counts }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [form, setForm] = useState<{ isNew: boolean; f: ProviderForm } | null>(null);
  const [off, setOff] = useState<Provider | null>(null);
  const [dlgErr, setDlgErr] = useState<string | null>(null); // an error belongs INSIDE the open dialog: the page behind a modal is hidden from people and screen readers

  const run = (fn: () => ReturnType<typeof saveProvider>, after?: () => void, inDialog = false) =>
    start(async () => {
      setDlgErr(null);
      const r = await fn();
      if (r.ok) { setFlash({ kind: "success", text: r.message ?? "Saved." }); after?.(); }
      else if (inDialog) setDlgErr(r.error);
      else setFlash({ kind: "danger", text: r.error });
    });
  const openForm = (v: { isNew: boolean; f: ProviderForm } | null) => { setDlgErr(null); setForm(v); };
  const openOff = (v: Provider | null) => { setDlgErr(null); setOff(v); };

  return (
    <section className="flex flex-col gap-3" aria-labelledby="providers-h">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="providers-h" className="text-lg font-semibold tracking-tight">Providers</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Each Azure resource or region is a provider here, and so is each self-hosted server (vLLM) that serves customers' own models. Switching one off hides its offers and stops serving them.
            Give a new provider its key and endpoint in the gateway environment (for example AZURE_&lt;ID&gt;_API_KEY and AZURE_&lt;ID&gt;_BASE_URL, or SELFHOST_&lt;NAME&gt;_API_KEY and SELFHOST_&lt;NAME&gt;_BASE_URL); the gateway picks it up within about a minute.
          </p>
        </div>
        <Button onClick={() => openForm({ isNew: true, f: emptyProviderForm() })}>Add provider</Button>
      </div>
      <FlashAlert flash={flash} />
      <TableFrame>
        <Table aria-label="Providers">
          <TableHeader>
            <TableRow>
              <TableHead>Provider</TableHead><TableHead>Gateway</TableHead><TableHead className="text-right">Offers</TableHead><TableHead>Status</TableHead><TableHead>Website</TableHead>
              <TableHead><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {providers.map((p) => {
              const c = counts[p.id] ?? { total: 0, on: 0 };
              return (
                <TableRow key={p.id}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <ProviderBadge badge={p.badge} />
                      <div><div className="font-medium">{p.display_name}</div><div className="font-mono text-xs text-muted-foreground">{p.id}</div></div>
                    </div>
                  </TableCell>
                  <TableCell>{p.adapter === "selfhost" ? <Tone tone="good">Self-hosted (vLLM)</Tone> : p.kind === "built-in" ? <Tone tone="good">Built in</Tone> : <Tone tone="warn">No gateway code yet</Tone>}</TableCell>
                  <TableCell className="text-right font-mono">{p.adapter === "selfhost" ? <span title="Customers' own models only">own models</span> : `${c.on} of ${c.total}`}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <Switch checked={p.enabled} aria-label={p.enabled ? `${p.display_name} is on` : `${p.display_name} is off`}
                        onCheckedChange={(v) => { if (pending) return; if (!v) openOff(p); else run(() => setProviderEnabled(p.id, true)); }} />
                      <span className="text-sm" aria-hidden="true">{p.enabled ? "On" : "Off"}</span>
                    </div>
                  </TableCell>
                  <TableCell className="max-w-48 truncate text-sm text-muted-foreground">{p.website ?? "—"}</TableCell>
                  <TableCell className="text-right"><Button size="sm" variant="outline" aria-label={`Edit ${p.display_name}`} onClick={() => openForm({ isNew: false, f: providerToForm(p) })}>Edit</Button></TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>

      <Dialog isOpen={!!form} onClose={() => openForm(null)} title={form?.isNew ? "Add a provider" : `Edit ${form?.f.displayName ?? "provider"}`}>
        {form && (
          <div className="flex flex-col gap-4">
            <FlashAlert flash={dlgErr ? { kind: "danger", text: dlgErr } : null} />
            {form.isNew && (
              <fieldset className="flex flex-col gap-2">
                <legend className="text-sm font-medium">Type</legend>
                {([["azure", "Azure resource", "Serves the public catalog."], ["selfhost", "Self-hosted (vLLM)", "Your own GPU server. It serves customers' own models only, never the public catalog."]] as const).map(([v, label, hint]) => (
                  <label key={v} className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm has-[:checked]:border-foreground">
                    <input type="radio" name="provider-type" className="mt-1" checked={form.f.type === v} onChange={() => setForm({ ...form, f: { ...form.f, type: v, id: v === "selfhost" && !form.f.id ? "selfhost-" : form.f.id } })} />
                    <span className="flex flex-col"><span className="font-medium">{label}</span><span className="text-muted-foreground">{hint}</span></span>
                  </label>
                ))}
              </fieldset>
            )}
            <TextInput label="Id" value={form.f.id} onChange={(v) => setForm({ ...form, f: { ...form.f, id: v } })} disabled={!form.isNew} autoComplete="off" spellCheck={false}
              hint={form.isNew ? (form.f.type === "selfhost" ? "Starts with selfhost- (for example selfhost-gpu1). It cannot be changed later." : "Lowercase letters, digits, - and _. It cannot be changed later.") : "The id cannot be changed."} />
            {form.f.id.trim() !== "" && (
              <p className="text-sm text-muted-foreground" data-testid="env-names">
                Gateway environment: <code>{envNames(form.f.id).key}</code> (the key) and <code>{envNames(form.f.id).url}</code> (the endpoint{form.f.type === "selfhost" ? ", for example http://gpu1:8000" : ""}).
              </p>
            )}
            <TextInput label="Name" value={form.f.displayName} onChange={(v) => setForm({ ...form, f: { ...form.f, displayName: v } })} maxLength={60} />
            <TextInput label="Badge" value={form.f.badge} onChange={(v) => setForm({ ...form, f: { ...form.f, badge: v } })} maxLength={3} className="w-32" hint="1 to 3 letters shown instead of a logo. Empty = the first letters of the name." />
            <TextInput label="Website" value={form.f.website} onChange={(v) => setForm({ ...form, f: { ...form.f, website: v } })} placeholder="https://" autoComplete="off" />
            <TextInput label="List order" value={form.f.sort} onChange={(v) => setForm({ ...form, f: { ...form.f, sort: v } })} inputMode="numeric" className="w-32" hint="Smaller numbers come first." />
            <TextAreaInput label="Notes (optional)" value={form.f.notes} onChange={(v) => setForm({ ...form, f: { ...form.f, notes: v } })} maxLength={500} rows={2} />
            <SwitchField label="On" checked={form.f.enabled} onChange={(v) => setForm({ ...form, f: { ...form.f, enabled: v } })} description="Off hides the provider's offers and stops serving them." />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => openForm(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => run(() => saveProvider(form.isNew, form.f), () => openForm(null), true)}>{form.isNew ? "Add provider" : "Save"}</Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog isOpen={!!off} onClose={() => openOff(null)} title={`Switch off ${off?.display_name ?? ""}?`}>
        {off && (
          <div className="flex flex-col gap-4">
            <FlashAlert flash={dlgErr ? { kind: "danger", text: dlgErr } : null} />
            <p className="text-sm">
              {(counts[off.id]?.on ?? 0) === 0 ? "It has no offers that are on." : `${counts[off.id]?.on} offer${counts[off.id]?.on === 1 ? " will" : "s will"} stop being served.`}{" "}
              Gateways pick this up within about a minute. Customers can still reach these models through their other providers. You can switch it back on at any time; nothing is deleted.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => openOff(null)}>Keep it on</Button>
              <Button variant="destructive" disabled={pending} onClick={() => run(() => setProviderEnabled(off.id, false), () => openOff(null), true)}>Switch off</Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
