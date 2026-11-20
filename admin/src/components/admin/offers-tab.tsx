"use client";

import { useMemo, useState, useTransition } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { reorderOffers, saveOffer, setOfferEnabled } from "@/app/actions";
import { ProviderBadge } from "@/components/admin/provider-badge";
import { Dialog } from "@gateway/ui/components/dialog";
import { SimpleSelect, SwitchField, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { Switch } from "@gateway/ui/components/ui/switch";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Checkbox } from "@gateway/ui/components/ui/checkbox";
import { Label } from "@gateway/ui/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import {
  emptyOfferForm, filterOffers, moveId, offersByModel, offerToForm, orderLabel, priceText, type AdminModel, type AdminRoute, type OfferFilter, type OfferForm, type Provider,
} from "@/lib/catalog-admin";

const SHOW = 300; // rows drawn at once; the filters narrow the list

export function OffersTab({ routes, models, providers }: { routes: AdminRoute[]; models: AdminModel[]; providers: Provider[] }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [filter, setFilter] = useState<OfferFilter>({ q: "", provider: "", state: "all" });
  const [form, setForm] = useState<{ id: string | null; f: OfferForm } | null>(null);
  const [orderFor, setOrderFor] = useState<{ model: string; ids: string[] } | null>(null);
  const [dlgErr, setDlgErr] = useState<string | null>(null); // errors appear inside the open dialog (the page behind a modal is hidden from people and screen readers)

  const byProvider = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const modelName = useMemo(() => new Map(models.map((m) => [m.public_name, m.display_name])), [models]);
  const groups = useMemo(() => offersByModel(routes), [routes]);
  const shown = useMemo(() => {
    const list = filterOffers(routes, filter, modelName);
    return [...list].sort((a, b) => a.model.localeCompare(b.model) || a.priority - b.priority);
  }, [routes, filter, modelName]);
  const unverified = routes.filter((r) => r.verified_at === null).length;

  const run = (fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, after?: () => void, inDialog = false) =>
    start(async () => {
      setDlgErr(null);
      const r = await fn();
      if (r.ok) { setFlash({ kind: "success", text: r.message ?? "Saved." }); after?.(); }
      else if (inDialog) setDlgErr(r.error);
      else setFlash({ kind: "danger", text: r.error });
    });
  const openForm = (v: { id: string | null; f: OfferForm } | null) => { setDlgErr(null); setForm(v); };
  const openOrder = (v: { model: string; ids: string[] } | null) => { setDlgErr(null); setOrderFor(v); };

  const nameOf = (id: string) => byProvider.get(id)?.display_name ?? id;
  const editing = form?.id ? routes.find((r) => r.id === form.id) : null;

  return (
    <section className="flex flex-col gap-3" aria-labelledby="offers-h">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="offers-h" className="text-lg font-semibold tracking-tight">Offers</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            One row per model and provider: the provider&apos;s own model id, what it charges us (USD per 1M tokens, before markup), and where it sits in the failover order.
            {unverified > 0 ? ` ${unverified} ${unverified === 1 ? "price is" : "prices are"} still a placeholder.` : " Every price has been checked."}
          </p>
        </div>
        <Button onClick={() => openForm({ id: null, f: emptyOfferForm() })}>Add offer</Button>
      </div>
      <FlashAlert flash={flash} />
      <div className="flex flex-wrap items-end gap-2">
        <TextInput label="Search offers" value={filter.q} onChange={(v) => setFilter({ ...filter, q: v })} placeholder="gpt, claude, nova…" className="w-60" />
        <SimpleSelect label="Provider" showLabel value={filter.provider} onChange={(v) => setFilter({ ...filter, provider: v })} items={[["", "All providers"], ...providers.map((p) => [p.id, p.display_name] as const)]} className="w-52" />
        <SimpleSelect label="Show" showLabel value={filter.state} onChange={(v) => setFilter({ ...filter, state: v as OfferFilter["state"] })}
          items={[["all", `All (${routes.length})`], ["on", "On"], ["off", "Off"], ["unverified", `Price not checked (${unverified})`]]} className="w-52" />
      </div>
      <TableFrame>
        <Table aria-label="Offers">
          <TableHeader>
            <TableRow>
              <TableHead>Model</TableHead><TableHead>Provider</TableHead><TableHead>Provider&apos;s model id</TableHead>
              <TableHead className="text-right">Input</TableHead><TableHead className="text-right">Output</TableHead><TableHead className="text-right">Cache read</TableHead>
              <TableHead>Order</TableHead><TableHead>Price</TableHead><TableHead>Status</TableHead><TableHead><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.length === 0 && <TableRow><TableCell colSpan={10} className="text-muted-foreground">No offers match.</TableCell></TableRow>}
            {shown.slice(0, SHOW).map((r) => {
              const p = byProvider.get(r.provider);
              const siblings = groups.get(r.model) ?? [];
              return (
                <TableRow key={r.id}>
                  <TableCell><div className="font-medium">{modelName.get(r.model) ?? r.model}</div><div className="font-mono text-xs text-muted-foreground">{r.model}</div></TableCell>
                  <TableCell><div className="flex items-center gap-2"><ProviderBadge badge={p?.badge ?? "?"} /><div><div>{nameOf(r.provider)}</div><div className="text-xs text-muted-foreground">{r.region}</div></div></div></TableCell>
                  <TableCell className="font-mono text-xs">{r.provider_model_id}</TableCell>
                  <TableCell className="text-right font-mono">{priceText(r.input_price)}</TableCell>
                  <TableCell className="text-right font-mono">{priceText(r.output_price)}</TableCell>
                  <TableCell className="text-right font-mono">{priceText(r.cached_input_price)}</TableCell>
                  <TableCell className="whitespace-nowrap text-sm">{orderLabel(r, siblings)}</TableCell>
                  <TableCell>{r.verified_at ? <Tone tone="good">Checked</Tone> : <Tone tone="warn">Not checked</Tone>}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <Switch checked={r.enabled} aria-label={r.enabled ? `${nameOf(r.provider)} offer for ${r.model} is on` : `${nameOf(r.provider)} offer for ${r.model} is off`}
                        onCheckedChange={(v) => { if (!pending) run(() => setOfferEnabled(r.id, v)); }} />
                      <span className="text-sm" aria-hidden="true">{r.enabled ? "On" : "Off"}</span>
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right">
                    <Button size="sm" variant="outline" aria-label={`Edit ${nameOf(r.provider)} offer for ${r.model}`} onClick={() => openForm({ id: r.id, f: offerToForm(r) })}>Edit</Button>{" "}
                    {siblings.length > 1 && <Button size="sm" variant="outline" aria-label={`Change the provider order of ${r.model}`} onClick={() => openOrder({ model: r.model, ids: siblings.map((s) => s.id) })}>Order</Button>}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>
      {shown.length > SHOW && <p className="text-sm text-muted-foreground">Showing the first {SHOW} of {shown.length}. Use the filters to narrow the list.</p>}

      <Dialog isOpen={!!form} onClose={() => openForm(null)} title={form?.id ? `Edit offer: ${editing ? `${nameOf(editing.provider)} · ${editing.model}` : ""}` : "Add an offer"}>
        {form && (
          <div className="flex flex-col gap-4">
            <FlashAlert flash={dlgErr ? { kind: "danger", text: dlgErr } : null} />
            {form.id === null ? (
              <>
                <SimpleSelect label="Model" showLabel value={form.f.model} onChange={(v) => setForm({ ...form, f: { ...form.f, model: v } })} items={[["", "Choose a model…"], ...models.map((m) => [m.public_name, `${m.display_name} (${m.public_name})`] as const)]} />
                <SimpleSelect label="Provider" showLabel value={form.f.provider} onChange={(v) => setForm({ ...form, f: { ...form.f, provider: v } })} items={[["", "Choose a provider…"], ...providers.map((p) => [p.id, p.display_name] as const)]} />
              </>
            ) : (
              <p className="text-sm text-muted-foreground">The model and the provider of an offer cannot change. To move a model to another provider, add a new offer and switch this one off.</p>
            )}
            <TextInput label="Provider's model id" value={form.f.providerModelId} onChange={(v) => setForm({ ...form, f: { ...form.f, providerModelId: v } })} autoComplete="off" spellCheck={false}
              hint="What the provider calls this model: an OpenAI model name, an Azure deployment name, a Bedrock id such as us.amazon.nova-pro-v1:0." />
            <div className="grid gap-3 sm:grid-cols-3">
              <TextInput label="Input price" value={form.f.input} onChange={(v) => setForm({ ...form, f: { ...form.f, input: v } })} inputMode="decimal" />
              <TextInput label="Output price" value={form.f.output} onChange={(v) => setForm({ ...form, f: { ...form.f, output: v } })} inputMode="decimal" />
              <TextInput label="Cache read price" value={form.f.cached} onChange={(v) => setForm({ ...form, f: { ...form.f, cached: v } })} inputMode="decimal" hint="Optional" />
            </div>
            <p className="-mt-2 text-xs text-muted-foreground">USD per 1M tokens, as the provider charges us (customers pay this plus their markup).</p>
            <TextInput label="Region" value={form.f.region} onChange={(v) => setForm({ ...form, f: { ...form.f, region: v } })} className="w-44" hint="For example global, us or eu." />
            <SwitchField label="This provider may train on the data" checked={form.f.trainsOnData} onChange={(v) => setForm({ ...form, f: { ...form.f, trainsOnData: v } })} />
            <div className="flex items-start gap-3">
              <Checkbox id="offer-verified" checked={form.f.verified} onCheckedChange={(v) => setForm({ ...form, f: { ...form.f, verified: v === true } })} className="mt-0.5" />
              <div className="flex flex-col gap-1">
                <Label htmlFor="offer-verified">I checked these prices against the provider&apos;s price list</Label>
                <p className="text-sm text-muted-foreground">A price you change is shown as &quot;Not checked&quot; unless you tick this.</p>
              </div>
            </div>
            <SwitchField label="On" checked={form.f.enabled} onChange={(v) => setForm({ ...form, f: { ...form.f, enabled: v } })} description="Off keeps the offer but stops serving it." />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => openForm(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => run(() => saveOffer(form.id, form.f), () => openForm(null), true)}>{form.id ? "Save" : "Add offer"}</Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog isOpen={!!orderFor} onClose={() => openOrder(null)} title={`Provider order for ${orderFor?.model ?? ""}`}>
        {orderFor && (
          <div className="flex flex-col gap-4">
            <FlashAlert flash={dlgErr ? { kind: "danger", text: dlgErr } : null} />
            <p className="text-sm text-muted-foreground">The first provider is tried first. If it fails or is overloaded, the gateway moves to the next. Offers that are off are skipped wherever they sit.</p>
            <ol className="flex flex-col gap-2">
              {orderFor.ids.map((id, i) => {
                const r = routes.find((x) => x.id === id)!;
                return (
                  <li key={id} className="flex items-center gap-2 rounded-lg border p-2">
                    <span className="w-6 text-center font-mono text-sm text-muted-foreground">{i + 1}</span>
                    <ProviderBadge badge={byProvider.get(r.provider)?.badge ?? "?"} />
                    <div className="min-w-0 flex-1"><div className="text-sm font-medium">{nameOf(r.provider)}{r.enabled ? "" : " (off)"}</div><div className="truncate font-mono text-xs text-muted-foreground">{r.provider_model_id}</div></div>
                    <Button size="icon" variant="outline" aria-label={`Move ${nameOf(r.provider)} up`} disabled={i === 0} onClick={() => setOrderFor({ ...orderFor, ids: moveId(orderFor.ids, id, -1) })}><ArrowUp aria-hidden /></Button>
                    <Button size="icon" variant="outline" aria-label={`Move ${nameOf(r.provider)} down`} disabled={i === orderFor.ids.length - 1} onClick={() => setOrderFor({ ...orderFor, ids: moveId(orderFor.ids, id, 1) })}><ArrowDown aria-hidden /></Button>
                  </li>
                );
              })}
            </ol>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => openOrder(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => run(() => reorderOffers(orderFor.model, orderFor.ids), () => openOrder(null), true)}>Save order</Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
