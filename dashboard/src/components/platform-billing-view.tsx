"use client";

import { useState, useTransition } from "react";
import { Button, Card, Input, Label, Switch, Table, TextField } from "@heroui/react";
import { grantCredit, saveOrgPricing, savePlatformSettings, type PlatformSettings } from "@/app/(app)/actions";
import { money } from "@/components/billing-view";
import { Dialog } from "@/components/dialog";
import { FlashAlert, type Flash } from "@/components/notice";

export type OrgRow = { org_id: string; org_name: string; markup_pct: number | null; byok_fee_pct: number | null; enforced: boolean | null; balance_micro: number };

function Num({ label, value, onChange, hint }: { label: string; value: string; onChange: (v: string) => void; hint?: string }) {
  return (<TextField value={value} onChange={onChange} className="w-44"><Label>{label}</Label><Input inputMode="decimal" />{hint && <span className="text-xs text-muted">{hint}</span>}</TextField>);
}

export function PlatformBillingView({ settings, orgs }: { settings: PlatformSettings; orgs: OrgRow[] }) {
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
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">Platform pricing</h1>
        <p className="text-sm text-muted">Operator settings. They apply to every organization unless it has its own override.</p>
      </div>
      <FlashAlert flash={flash} />
      <Card>
        <Card.Header><Card.Title>Defaults</Card.Title></Card.Header>
        <Card.Content className="flex flex-col gap-4">
          <div className="flex flex-wrap gap-4">
            <Num label="Markup (%)" value={s.markup} onChange={(v) => setS({ ...s, markup: v })} hint="on provider cost, our keys" />
            <Num label="Own-key fee (%)" value={s.byok} onChange={(v) => setS({ ...s, byok: v })} hint="on provider cost, BYOK" />
            <Num label="Welcome credit ($)" value={s.free} onChange={(v) => setS({ ...s, free: v })} hint="new organizations" />
            <Num label="Minimum top-up ($)" value={s.min} onChange={(v) => setS({ ...s, min: v })} />
            <Num label="Maximum top-up ($)" value={s.max} onChange={(v) => setS({ ...s, max: v })} />
          </div>
          <Switch isSelected={s.enforce} onChange={(v) => setS({ ...s, enforce: v })}><Switch.Control><Switch.Thumb /></Switch.Control><Switch.Content><Label>Require credit for new organizations</Label></Switch.Content></Switch>
          <div><Button isDisabled={pending} onPress={() => run(() => savePlatformSettings({ markup: Number(s.markup), byok: Number(s.byok), free: Number(s.free), min: Number(s.min), max: Number(s.max), enforce: s.enforce }))}>Save defaults</Button></div>
        </Card.Content>
      </Card>

      <Card>
        <Card.Header><Card.Title>Organizations</Card.Title></Card.Header>
        <Card.Content>
          <Table.Root>
            <Table.ScrollContainer>
              <Table.Content aria-label="Organizations">
                <Table.Header><Table.Column isRowHeader>Organization</Table.Column><Table.Column>Balance</Table.Column><Table.Column>Markup</Table.Column><Table.Column>Own-key fee</Table.Column><Table.Column>Credit required</Table.Column><Table.Column>{" "}</Table.Column></Table.Header>
                <Table.Body>
                  {orgs.map((o) => (
                    <Table.Row key={o.org_id} id={o.org_id}>
                      <Table.Cell>{o.org_name}</Table.Cell>
                      <Table.Cell>{money(Number(o.balance_micro))}</Table.Cell>
                      <Table.Cell>{o.markup_pct === null ? "default" : `${o.markup_pct}%`}</Table.Cell>
                      <Table.Cell>{o.byok_fee_pct === null ? "default" : `${o.byok_fee_pct}%`}</Table.Cell>
                      <Table.Cell>{o.enforced ? "yes" : "no"}</Table.Cell>
                      <Table.Cell className="flex gap-2">
                        <Button size="sm" variant="secondary" onPress={() => setEdit({ org: o, markup: o.markup_pct === null ? "" : String(o.markup_pct), byok: o.byok_fee_pct === null ? "" : String(o.byok_fee_pct), enforced: !!o.enforced })}>Pricing</Button>
                        <Button size="sm" variant="secondary" onPress={() => setGrant({ org: o, usd: "", note: "" })}>Adjust credit</Button>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table.Root>
        </Card.Content>
      </Card>

      <Dialog isOpen={!!edit} onClose={() => setEdit(null)} title={`Pricing for ${edit?.org.org_name ?? ""}`}>
        {edit && (
          <div className="flex flex-col gap-3">
            <Num label="Markup (%)" value={edit.markup} onChange={(v) => setEdit({ ...edit, markup: v })} hint="empty = platform default" />
            <Num label="Own-key fee (%)" value={edit.byok} onChange={(v) => setEdit({ ...edit, byok: v })} hint="empty = platform default" />
            <Switch isSelected={edit.enforced} onChange={(v) => setEdit({ ...edit, enforced: v })}><Switch.Control><Switch.Thumb /></Switch.Control><Switch.Content><Label>Require credit</Label></Switch.Content></Switch>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onPress={() => setEdit(null)}>Cancel</Button>
              <Button isDisabled={pending} onPress={() => run(() => saveOrgPricing(edit.org.org_id, opt(edit.markup), opt(edit.byok), edit.enforced), () => setEdit(null))}>Save</Button>
            </div>
          </div>
        )}
      </Dialog>
      <Dialog isOpen={!!grant} onClose={() => setGrant(null)} title={`Adjust credit for ${grant?.org.org_name ?? ""}`}>
        {grant && (
          <div className="flex flex-col gap-3">
            <Num label="Amount ($, negative removes)" value={grant.usd} onChange={(v) => setGrant({ ...grant, usd: v })} />
            <TextField value={grant.note} onChange={(v) => setGrant({ ...grant, note: v })}><Label>Note</Label><Input placeholder="Why (shown in the customer's history)" /></TextField>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onPress={() => setGrant(null)}>Cancel</Button>
              <Button isDisabled={pending} onPress={() => run(() => grantCredit(grant.org.org_id, Number(grant.usd), grant.note), () => setGrant(null))}>Apply</Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
