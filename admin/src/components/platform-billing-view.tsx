"use client";

import { useState, useTransition } from "react";
import { grantCredit, saveOrgPricing, savePlatformSettings, saveModelScore, type PlatformSettings } from "@/app/actions";
import Link from "next/link";
import { money } from "@/lib/money";
import { Dialog } from "@gateway/ui/components/dialog";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { CatalogCheckCard } from "@/components/catalog-check-card";
import { PageHeader } from "@gateway/ui/components/page-header";
import { SimpleSelect, SwitchField, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";

export type OrgRow = { org_id: string; org_name: string; markup_pct: number | null; byok_fee_pct: number | null; enforced: boolean | null; balance_micro: number };

function Num({ label, value, onChange, hint }: { label: string; value: string; onChange: (v: string) => void; hint?: string }) {
  return <TextInput label={label} value={value} onChange={onChange} inputMode="decimal" hint={hint} className="w-44" />;
}

export function PlatformBillingView({ settings, orgs, scores, providerNames }: { settings: PlatformSettings; orgs: OrgRow[]; scores: ScoreRow[]; providerNames: Record<string, string> }) {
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
      <PageHeader title="Platform pricing" description="Operator settings. They apply to every organization unless it has its own override."
        actions={<Button asChild variant="outline" size="sm"><Link href="/catalog">Catalog: providers and offers</Link></Button>} />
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

      <CatalogCheckCard names={providerNames} />
      <section aria-labelledby="prices-h" className="flex flex-col gap-1">
        <h2 id="prices-h" className="text-lg font-semibold tracking-tight">Model prices</h2>
        <p className="text-sm text-muted-foreground">
          What each provider charges us now lives with the offers: open <Link className="underline" href="/catalog">Catalog</Link> to see every price, mark it as checked, add a provider or change the failover order.
        </p>
      </section>
      <ModelScores scores={scores} />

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

export type ScoreRow = { model: string; display_name: string; task: string; quality: number | string; verified: boolean; note: string | null; updated_at: string };

/** Our baseline quality (0..1) of each model for each task. Placeholders are listed first; each organization's own score blends with this one. */
function ModelScores({ scores }: { scores: ScoreRow[] }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [show, setShow] = useState<"unverified" | "all">("unverified");
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<{ r: ScoreRow; quality: string; note: string } | null>(null);
  const unverified = scores.filter((r) => !r.verified).length;
  const needle = q.trim().toLowerCase();
  const list = scores.filter((r) => (show === "all" || !r.verified) && (!needle || `${r.display_name} ${r.model} ${r.task}`.toLowerCase().includes(needle))).slice(0, 200);

  return (
    <section className="flex flex-col gap-3" aria-labelledby="scores-h" data-testid="model-scores">
      <div>
        <h2 id="scores-h" className="text-lg font-semibold tracking-tight">Model quality scores</h2>
        <p className="text-sm text-muted-foreground">
          Our baseline quality (0 to 1) of each model for each task. An organization&apos;s own results blend with it: Q = (n·Qtenant + 50·Qbaseline) / (n + 50).{" "}
          {unverified > 0 ? `${unverified} of ${scores.length} scores are placeholders estimated from the model's tier, not measurements: replace them with measured values.` : "Every score has been checked."}
        </p>
      </div>
      <FlashAlert flash={flash} />
      <div className="flex flex-wrap items-end gap-2">
        <TextInput label="Search scores" value={q} onChange={setQ} placeholder="gpt-6, code, qa…" className="w-64" />
        <SimpleSelect label="Show scores" value={show} onChange={(v) => setShow(v as "unverified" | "all")} items={[["unverified", `Not verified (${unverified})`], ["all", `All scores (${scores.length})`]]} className="w-52" />
      </div>
      <TableFrame>
        <Table aria-label="Model quality scores">
          <TableHeader>
            <TableRow><TableHead>Model</TableHead><TableHead>Task</TableHead><TableHead className="text-right">Quality</TableHead><TableHead>Status</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {list.length === 0 && <TableRow><TableCell colSpan={5} className="text-muted-foreground">{show === "unverified" ? "Every score is verified." : "No scores match."}</TableCell></TableRow>}
            {list.map((r) => (
              <TableRow key={`${r.model}|${r.task}`} data-testid="score-row" data-model={r.model} data-task={r.task} data-quality={Number(r.quality)}>
                <TableCell><div className="font-medium">{r.display_name}</div><div className="font-mono text-xs text-muted-foreground">{r.model}</div></TableCell>
                <TableCell>{r.task}</TableCell>
                <TableCell className="text-right font-mono">{Number(r.quality).toFixed(2)}</TableCell>
                <TableCell>{r.verified ? <Tone tone="good">Verified</Tone> : <Tone tone="warn">Not verified</Tone>}</TableCell>
                <TableCell className="text-right"><Button size="sm" variant="outline" onClick={() => setEdit({ r, quality: String(Number(r.quality)), note: r.verified ? r.note ?? "" : "" })}>Edit score</Button></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>
      <Dialog isOpen={!!edit} onClose={() => setEdit(null)} title={`Score for ${edit?.r.display_name ?? ""}: ${edit?.r.task ?? ""}`}>
        {edit && (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">A number between 0 and 1 (the average judge score on a task of this kind). Saving marks it as verified.</p>
            <TextInput label="Quality" value={edit.quality} onChange={(v) => setEdit({ ...edit, quality: v })} inputMode="decimal" />
            <TextInput label="Note (where the number comes from)" value={edit.note} onChange={(v) => setEdit({ ...edit, note: v })} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEdit(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => start(async () => {
                const r = await saveModelScore(edit.r.model, edit.r.task, Number(edit.quality), edit.note);
                setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
                if (r.ok) setEdit(null);
              })}>Save score</Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
