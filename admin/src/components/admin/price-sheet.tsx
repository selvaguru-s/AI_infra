"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useTransition, type KeyboardEvent } from "react";
import { savePlatformSettings, savePrices, type PlatformSettings } from "@/app/actions";
import { ProviderBadge } from "@/components/admin/provider-badge";
import { SimpleSelect, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Checkbox } from "@gateway/ui/components/ui/checkbox";
import { Input } from "@gateway/ui/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import {
  changedPriceRows, customerPriceText, filterOffers, isTokenRoute, priceEditOf, priceEditProblem,
  type AdminModel, type AdminRoute, type OfferFilter, type PriceEdit, type Provider,
} from "@/lib/catalog-admin";

const SHOW = 300; // rows drawn at once; the filters narrow the list
type Col = "input" | "output" | "cached";
const COLS: Col[] = ["input", "output", "cached"];
const COL_LABEL: Record<Col, string> = { input: "Input price", output: "Output price", cached: "Cache read price" };

/** One sheet for every provider price (USD per 1M tokens, before markup) and the platform markup customers pay on top. Edits are held until Save changes. */
export function PriceSheet({ routes, models, providers, settings }: { routes: AdminRoute[]; models: AdminModel[]; providers: Provider[]; settings: PlatformSettings }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [filter, setFilter] = useState<OfferFilter>({ q: "", provider: "", state: "all" });
  const [edits, setEdits] = useState<Record<string, PriceEdit>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({}); // rows the last save could not write
  const [markup, setMarkup] = useState(String(settings.markup));
  const [byok, setByok] = useState(String(settings.byok));
  const cells = useRef(new Map<string, HTMLInputElement>());

  const tokenRoutes = useMemo(() => routes.filter(isTokenRoute), [routes]);
  const otherUnits = routes.length - tokenRoutes.length;
  const byProvider = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const modelName = useMemo(() => new Map(models.map((m) => [m.public_name, m.display_name])), [models]);
  const shown = useMemo(
    () => [...filterOffers(tokenRoutes, filter, modelName)].sort((a, b) => a.model.localeCompare(b.model) || a.priority - b.priority),
    [tokenRoutes, filter, modelName],
  );
  const unverified = tokenRoutes.filter((r) => r.verified_at === null).length;

  const editOf = (r: AdminRoute): PriceEdit => edits[r.id] ?? priceEditOf(r);
  const changed = useMemo(() => changedPriceRows(tokenRoutes, new Map(Object.entries(edits))), [tokenRoutes, edits]);
  const changedIds = useMemo(() => new Set(changed.map((c) => c.route.id)), [changed]);
  const problems = useMemo(() => {
    const out: Record<string, string> = {};
    for (const r of tokenRoutes) {
      const e = edits[r.id];
      const p = e ? priceEditProblem(e) : null;
      if (p) out[r.id] = p;
    }
    return out;
  }, [tokenRoutes, edits]);
  const hasProblem = Object.keys(problems).length > 0;
  const markupNum = markup.trim() === "" ? NaN : Number(markup);

  // an unsaved sheet is easy to lose by accident: ask before the page is closed
  useEffect(() => {
    if (changed.length === 0) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changed.length]);

  const setField = (r: AdminRoute, patch: Partial<PriceEdit>) => setEdits((all) => ({ ...all, [r.id]: { ...(all[r.id] ?? priceEditOf(r)), ...patch } }));
  const revertCell = (r: AdminRoute, col: Col) => setEdits((all) => {
    const cur = all[r.id];
    if (!cur) return all;
    const next = { ...cur, [col]: priceEditOf(r)[col] };
    return { ...all, [r.id]: next };
  });
  const focusCell = (rowIndex: number, col: Col) => {
    const row = shown[rowIndex];
    if (row) cells.current.get(`${row.id}:${col}`)?.focus();
  };
  const onCellKey = (e: KeyboardEvent<HTMLInputElement>, r: AdminRoute, rowIndex: number, col: Col) => {
    if (e.key === "Enter" || e.key === "ArrowDown") { e.preventDefault(); focusCell(Math.min(rowIndex + 1, shown.length - 1), col); }
    else if (e.key === "ArrowUp") { e.preventDefault(); focusCell(Math.max(rowIndex - 1, 0), col); }
    else if (e.key === "Escape") { e.preventDefault(); revertCell(r, col); }
  };

  const save = () => {
    setFlash(null);
    start(async () => {
      const res = await savePrices(changed.map((c) => ({ id: c.route.id, patch: c.patch })));
      if (!res.ok) { setFlash({ kind: "danger", text: res.error }); return; }
      const failed: Record<string, string> = {};
      const done = new Set<string>();
      for (const r of res.results) { if (r.ok) done.add(r.id); else failed[r.id] = r.error ?? "Could not save this row."; }
      setRowErrors(failed);
      setEdits((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !done.has(id))));
      setFlash({ kind: Object.keys(failed).length === 0 ? "success" : "danger", text: res.message });
    });
  };
  const discard = () => { setEdits({}); setRowErrors({}); setFlash(null); };
  const checkChanged = () => setEdits((all) => {
    const next = { ...all };
    for (const c of changed) next[c.route.id] = { ...c.edit, verified: true };
    return next;
  });
  const saveMarkup = () => {
    setFlash(null);
    start(async () => {
      const r = await savePlatformSettings({ markup: Number(markup), byok: Number(byok), free: settings.free, min: settings.min, max: settings.max, enforce: settings.enforce });
      setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
    });
  };
  const markupDirty = markup !== String(settings.markup) || byok !== String(settings.byok);

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-6">
      <PageHeader title="Prices"
        description="Every model offer on one sheet. Prices are what the provider charges us, in USD per 1M tokens, before markup. Change as many as you like, then save them together."
        actions={<Button asChild variant="outline" size="sm"><Link href="/catalog">Catalog: add offers, order, switch on or off</Link></Button>} />
      <FlashAlert flash={flash} />

      <Card>
        <CardHeader><CardTitle>Markup</CardTitle></CardHeader>
        <CardContent className="flex flex-wrap items-end gap-4">
          <TextInput label="Markup (%)" value={markup} onChange={setMarkup} inputMode="decimal" hint="on provider cost, our keys" className="w-44" />
          <TextInput label="Own-key fee (%)" value={byok} onChange={setByok} inputMode="decimal" hint="on provider cost, BYOK" className="w-44" />
          <div className="flex flex-col gap-1.5">
            <Button disabled={pending || !markupDirty} onClick={saveMarkup}>Save markup</Button>
          </div>
          <p className="max-w-md text-sm text-muted-foreground">
            The default for every organization without its own override (those are set on <Link href="/pricing" className="underline underline-offset-2">Pricing</Link>). The &quot;Customer&quot; columns below show what customers pay at this markup. Gateways pick up a new markup within 30 seconds.
          </p>
        </CardContent>
      </Card>

      <section className="flex flex-col gap-3" aria-labelledby="sheet-h">
        <div>
          <h2 id="sheet-h" className="text-lg font-semibold tracking-tight">Provider prices</h2>
          <p className="max-w-3xl text-sm text-muted-foreground">
            {unverified > 0 ? `${unverified} ${unverified === 1 ? "price is" : "prices are"} still a placeholder or unchecked. ` : "Every price has been checked. "}
            Tick <b>Checked</b> once you have compared a price with the provider&apos;s own price list. Enter or the arrow keys move between rows; Escape puts a cell back.
            {otherUnits > 0 ? ` ${otherUnits} ${otherUnits === 1 ? "offer is" : "offers are"} priced per image, second, hour or 1K characters and cannot be edited here yet.` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <TextInput label="Search offers" value={filter.q} onChange={(v) => setFilter({ ...filter, q: v })} placeholder="gpt, grok, llama…" className="w-60" />
          <SimpleSelect label="Provider" showLabel value={filter.provider} onChange={(v) => setFilter({ ...filter, provider: v })} items={[["", "All providers"], ...providers.map((p) => [p.id, p.display_name] as const)]} className="w-52" />
          <SimpleSelect label="Show" showLabel value={filter.state} onChange={(v) => setFilter({ ...filter, state: v as OfferFilter["state"] })}
            items={[["all", `All (${tokenRoutes.length})`], ["unverified", `Price not checked (${unverified})`], ["noprice", "No price (0)"], ["on", "On"], ["off", "Off"]]} className="w-52" />
        </div>

        <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/40 px-3 py-2" role="group" aria-label="Unsaved changes">
          <p className="text-sm" aria-live="polite">
            {changed.length === 0 ? "No changes yet." : <><b>{changed.length}</b> {changed.length === 1 ? "row" : "rows"} changed, not saved.</>}
            {hasProblem && <span className="text-destructive"> Fix the marked prices to save.</span>}
          </p>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={pending || changed.length === 0} onClick={checkChanged}>Mark changed rows as checked</Button>
            <Button variant="outline" size="sm" disabled={pending || (changed.length === 0 && Object.keys(edits).length === 0)} onClick={discard}>Discard changes</Button>
            <Button size="sm" disabled={pending || changed.length === 0 || hasProblem} onClick={save}>Save changes</Button>
          </div>
        </div>

        <TableFrame>
          <Table aria-label="Provider prices">
            <TableHeader>
              <TableRow>
                <TableHead>Model</TableHead><TableHead>Provider</TableHead>
                <TableHead className="text-right">Input</TableHead><TableHead className="text-right">Output</TableHead><TableHead className="text-right">Cache read</TableHead>
                <TableHead className="text-right">Customer input</TableHead><TableHead className="text-right">Customer output</TableHead>
                <TableHead>Checked</TableHead><TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.length === 0 && <TableRow><TableCell colSpan={9} className="text-muted-foreground">No offers match.</TableCell></TableRow>}
              {shown.slice(0, SHOW).map((r, rowIndex) => {
                const e = editOf(r);
                const p = byProvider.get(r.provider);
                const name = modelName.get(r.model) ?? r.model;
                const isChanged = changedIds.has(r.id);
                const problem = problems[r.id] ?? rowErrors[r.id];
                const customer = (v: string) => (v.trim() === "" || !Number.isFinite(Number(v)) || !Number.isFinite(markupNum) ? "—" : `$${customerPriceText(Number(v), markupNum)}`);
                return (
                  <TableRow key={r.id} data-offer={`${r.provider}/${r.model}`} className={isChanged ? "bg-muted/50" : undefined}>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{name}</span>
                        {isChanged && <Tone tone="warn">Changed</Tone>}
                      </div>
                      <div className="font-mono text-xs text-muted-foreground">{r.model}</div>
                      {problem && <p id={`err-${r.id}`} role="alert" className="mt-1 max-w-xs text-xs text-destructive">{problem}</p>}
                    </TableCell>
                    <TableCell><div className="flex items-center gap-2"><ProviderBadge badge={p?.badge ?? "?"} /><div><div>{p?.display_name ?? r.provider}</div><div className="text-xs text-muted-foreground">{r.region}</div></div></div></TableCell>
                    {COLS.map((col) => (
                      <TableCell key={col} className="text-right">
                        <Input
                          ref={(el) => { if (el) cells.current.set(`${r.id}:${col}`, el); else cells.current.delete(`${r.id}:${col}`); }}
                          value={e[col]} inputMode="decimal" autoComplete="off"
                          aria-label={`${COL_LABEL[col]}, ${name} on ${p?.display_name ?? r.provider}, deployment ${r.provider_model_id}`}
                          aria-invalid={problems[r.id] ? true : undefined} aria-describedby={problem ? `err-${r.id}` : undefined}
                          placeholder={col === "cached" ? "none" : undefined}
                          onChange={(ev) => setField(r, { [col]: ev.target.value })}
                          onKeyDown={(ev) => onCellKey(ev, r, rowIndex, col)}
                          className="ml-auto h-8 w-28 text-right font-mono text-sm" />
                      </TableCell>
                    ))}
                    <TableCell className="text-right font-mono text-sm text-muted-foreground">{customer(e.input)}</TableCell>
                    <TableCell className="text-right font-mono text-sm text-muted-foreground">{customer(e.output)}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <Checkbox checked={e.verified} onCheckedChange={(v) => setField(r, { verified: v === true })} aria-label={`Price checked, ${name} on ${p?.display_name ?? r.provider}, deployment ${r.provider_model_id}`} />
                        <span className="text-sm" aria-hidden="true">{e.verified ? "Checked" : "Not checked"}</span>
                      </div>
                    </TableCell>
                    <TableCell className="text-sm">
                      {r.enabled ? <Tone tone="good">On</Tone> : <Tone tone="warn">Off</Tone>}
                      {r.deployed_at === null && <div className="mt-1 text-xs text-muted-foreground">Not deployed yet</div>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableFrame>
        {shown.length > SHOW && <p className="text-sm text-muted-foreground">Showing the first {SHOW} of {shown.length}. Use the filters to narrow the list.</p>}
      </section>
    </div>
  );
}
