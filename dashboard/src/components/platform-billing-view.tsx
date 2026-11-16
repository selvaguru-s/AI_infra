"use client";

import { useState, useTransition } from "react";
import { grantCredit, saveOrgPricing, savePlatformSettings, saveRoutePrice, type PlatformSettings } from "@/app/(app)/actions";
import { money } from "@/components/billing-view";
import { Dialog } from "@/components/dialog";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { SimpleSelect, SwitchField, TableFrame, TextInput, Tone } from "@/components/form";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type RouteRow = { public_name: string; display_name: string; provider: string; provider_model_id: string; priority: number; input_price: number; output_price: number; cached_input_price: number | null; verified: boolean; verified_at: string | null };
const PROVIDER: Record<string, string> = { "azure-openai": "Azure OpenAI", openai: "OpenAI", anthropic: "Anthropic", google: "Google Gemini", deepseek: "DeepSeek" };
export type OrgRow = { org_id: string; org_name: string; markup_pct: number | null; byok_fee_pct: number | null; enforced: boolean | null; balance_micro: number };

function Num({ label, value, onChange, hint }: { label: string; value: string; onChange: (v: string) => void; hint?: string }) {
  return <TextInput label={label} value={value} onChange={onChange} inputMode="decimal" hint={hint} className="w-44" />;
}

export function PlatformBillingView({ settings, orgs, routes }: { settings: PlatformSettings; orgs: OrgRow[]; routes: RouteRow[] }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [s, setS] = useState({ markup: String(settings.markup), byok: String(settings.byok), free: String(settings.free), min: String(settings.min), max: String(settings.max), enforce: settings.enforce });
  const [edit, setEdit] = useState<{ org: OrgRow; markup: string; byok: string; enforced: boolean } | null>(null);
  const [grant, setGrant] = useState<{ org: OrgRow; usd: string; note: string } | null>(null);

  const run = (fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, after?: () => void) =>
    start(async () => {
      const r = await fn();
      setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error });
      if (r.ok) after?.();
    });
  const opt = (v: string) => (v.trim() === "" ? null : Number(v));

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <PageHeader title="Platform pricing" description="Operator settings. They apply to every organization unless it has its own override." />
      <FlashAlert flash={flash} />
      <Card>
        <CardHeader><CardTitle>Defaults</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-5">
          <div className="flex flex-wrap gap-4">
            <Num label="Markup (%)" value={s.markup} onChange={(v) => setS({ ...s, markup: v })} hint="on provider cost, our keys" />
            <Num label="Own-key fee (%)" value={s.byok} onChange={(v) => setS({ ...s, byok: v })} hint="on provider cost, BYOK" />
            <Num label="Welcome credit ($)" value={s.free} onChange={(v) => setS({ ...s, free: v })} hint="new organizations" />
            <Num label="Minimum top-up ($)" value={s.min} onChange={(v) => setS({ ...s, min: v })} />
            <Num label="Maximum top-up ($)" value={s.max} onChange={(v) => setS({ ...s, max: v })} />
          </div>
          <SwitchField label="Require credit for new organizations" checked={s.enforce} onChange={(v) => setS({ ...s, enforce: v })} />
          <div><Button disabled={pending} onClick={() => run(() => savePlatformSettings({ markup: Number(s.markup), byok: Number(s.byok), free: Number(s.free), min: Number(s.min), max: Number(s.max), enforce: s.enforce }))}>Save defaults</Button></div>
        </CardContent>
      </Card>

      <section className="flex flex-col gap-3" aria-labelledby="orgs-h">
        <h2 id="orgs-h" className="text-lg font-semibold tracking-tight">Organizations</h2>
        <TableFrame>
          <Table aria-label="Organizations">
            <TableHeader><TableRow><TableHead>Organization</TableHead><TableHead className="text-right">Balance</TableHead><TableHead>Markup</TableHead><TableHead>Own-key fee</TableHead><TableHead>Credit required</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
            <TableBody>
                  {orgs.map((o) => (
                    <TableRow key={o.org_id}>
                      <TableCell className="font-medium">{o.org_name}</TableCell>
                      <TableCell className="text-right font-mono">{money(Number(o.balance_micro))}</TableCell>
                      <TableCell>{o.markup_pct === null ? "default" : `${o.markup_pct}%`}</TableCell>
                      <TableCell>{o.byok_fee_pct === null ? "default" : `${o.byok_fee_pct}%`}</TableCell>
                      <TableCell>{o.enforced ? "yes" : "no"}</TableCell>
                      <TableCell className="flex justify-end gap-2">
                        <Button size="sm" variant="outline" onClick={() => setEdit({ org: o, markup: o.markup_pct === null ? "" : String(o.markup_pct), byok: o.byok_fee_pct === null ? "" : String(o.byok_fee_pct), enforced: !!o.enforced })}>Pricing</Button>
                        <Button size="sm" variant="outline" onClick={() => setGrant({ org: o, usd: "", note: "" })}>Adjust credit</Button>
                      </TableCell>
                    </TableRow>
                  ))}
            </TableBody>
          </Table>
        </TableFrame>
      </section>

      <ModelPrices routes={routes} />

      <Dialog isOpen={!!edit} onClose={() => setEdit(null)} title={`Pricing for ${edit?.org.org_name ?? ""}`}>
        {edit && (
          <div className="flex flex-col gap-3">
            <Num label="Markup (%)" value={edit.markup} onChange={(v) => setEdit({ ...edit, markup: v })} hint="empty = platform default" />
            <Num label="Own-key fee (%)" value={edit.byok} onChange={(v) => setEdit({ ...edit, byok: v })} hint="empty = platform default" />
            <SwitchField label="Require credit" checked={edit.enforced} onChange={(v) => setEdit({ ...edit, enforced: v })} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEdit(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => run(() => saveOrgPricing(edit.org.org_id, opt(edit.markup), opt(edit.byok), edit.enforced), () => setEdit(null))}>Save</Button>
            </div>
          </div>
        )}
      </Dialog>
      <Dialog isOpen={!!grant} onClose={() => setGrant(null)} title={`Adjust credit for ${grant?.org.org_name ?? ""}`}>
        {grant && (
          <div className="flex flex-col gap-3">
            <Num label="Amount ($, negative removes)" value={grant.usd} onChange={(v) => setGrant({ ...grant, usd: v })} />
            <TextInput label="Note" value={grant.note} onChange={(v) => setGrant({ ...grant, note: v })} placeholder="Why (shown in the customer's history)" />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setGrant(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => run(() => grantCredit(grant.org.org_id, Number(grant.usd), grant.note), () => setGrant(null))}>Apply</Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}

/** Provider prices (our cost, before markup) per model and provider. Unverified placeholders are listed first. */
function ModelPrices({ routes }: { routes: RouteRow[] }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [show, setShow] = useState<"unverified" | "all">("unverified");
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<{ r: RouteRow; input: string; output: string; cached: string } | null>(null);
  const unverified = routes.filter((r) => !r.verified).length;
  const needle = q.trim().toLowerCase();
  const list = routes.filter((r) => (show === "all" || !r.verified) && (!needle || `${r.display_name} ${r.public_name} ${r.provider}`.toLowerCase().includes(needle)));
  const num = (v: string) => (v.trim() === "" ? null : Number(v));

  return (
    <section className="flex flex-col gap-3" aria-labelledby="prices-h">
      <div>
        <h2 id="prices-h" className="text-lg font-semibold tracking-tight">Model prices</h2>
        <p className="text-sm text-muted-foreground">
          What each provider charges us, in USD per 1M tokens (customers pay this plus their markup).{" "}
          {unverified > 0 ? `${unverified} ${unverified === 1 ? "price is a placeholder" : "prices are placeholders"}: copy the real prices from the Azure portal (or the provider's price page) and save them here.` : "Every price has been checked."}
        </p>
      </div>
      <FlashAlert flash={flash} />
      <div className="flex flex-wrap items-end gap-2">
        <TextInput label="Search models" value={q} onChange={setQ} placeholder="gpt-6, grok, kimi…" className="w-64" />
        <SimpleSelect label="Show" value={show} onChange={(v) => setShow(v as "unverified" | "all")} items={[["unverified", `Not verified (${unverified})`], ["all", `All prices (${routes.length})`]]} className="w-52" />
      </div>
      <TableFrame>
        <Table aria-label="Model prices">
          <TableHeader>
            <TableRow><TableHead>Model</TableHead><TableHead>Provider</TableHead><TableHead className="text-right">Input</TableHead><TableHead className="text-right">Output</TableHead><TableHead className="text-right">Cache read</TableHead><TableHead>Price</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {list.length === 0 && <TableRow><TableCell colSpan={7} className="text-muted-foreground">{show === "unverified" ? "Every price is verified." : "No models match."}</TableCell></TableRow>}
            {list.map((r) => (
              <TableRow key={`${r.public_name}|${r.provider}`}>
                <TableCell><div className="font-medium">{r.display_name}</div><div className="font-mono text-xs text-muted-foreground">{r.public_name}</div></TableCell>
                <TableCell>{PROVIDER[r.provider] ?? r.provider}<div className="font-mono text-xs text-muted-foreground">{r.provider_model_id}{r.priority > 1 ? ` · fallback #${r.priority - 1}` : ""}</div></TableCell>
                <TableCell className="text-right font-mono">${Number(r.input_price)}</TableCell>
                <TableCell className="text-right font-mono">${Number(r.output_price)}</TableCell>
                <TableCell className="text-right font-mono">{r.cached_input_price === null ? "—" : `$${Number(r.cached_input_price)}`}</TableCell>
                <TableCell>{r.verified ? <Tone tone="good">Verified</Tone> : <Tone tone="warn">Not verified</Tone>}</TableCell>
                <TableCell className="text-right">
                  <Button size="sm" variant="outline" onClick={() => setEdit({ r, input: String(Number(r.input_price)), output: String(Number(r.output_price)), cached: r.cached_input_price === null ? "" : String(Number(r.cached_input_price)) })}>Edit price</Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>

      <Dialog isOpen={!!edit} onClose={() => setEdit(null)} title={`Price for ${edit?.r.display_name ?? ""} on ${edit ? PROVIDER[edit.r.provider] ?? edit.r.provider : ""}`}>
        {edit && (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">USD per 1M tokens, as the provider charges us. Saving marks the price as verified.</p>
            <TextInput label="Input price" value={edit.input} onChange={(v) => setEdit({ ...edit, input: v })} inputMode="decimal" />
            <TextInput label="Output price" value={edit.output} onChange={(v) => setEdit({ ...edit, output: v })} inputMode="decimal" />
            <TextInput label="Cached input price (optional)" value={edit.cached} onChange={(v) => setEdit({ ...edit, cached: v })} inputMode="decimal" />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEdit(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => start(async () => {
                const r = await saveRoutePrice(edit.r.public_name, edit.r.provider, Number(edit.input), Number(edit.output), num(edit.cached));
                setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
                if (r.ok) setEdit(null);
              })}>Save price</Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
