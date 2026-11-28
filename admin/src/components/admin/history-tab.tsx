"use client";

import { useMemo, useState, useTransition } from "react";
import { listChanges, undoChange } from "@/app/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { SimpleSelect, TableFrame, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { actionWord, canUndo, changedFields, orderText, type Change } from "@/lib/catalog-admin";

const PAGE = 50;
const ENTITY_WORD: Record<Change["entity"], string> = { provider: "Provider", model: "Model", route: "Offer", alias: "Alias" };

function Details({ c }: { c: Change }) {
  if (c.action === "reorder") return <span className="text-sm">{orderText(c.before)} <span aria-hidden>→</span><span className="sr-only">to</span> {orderText(c.after)}</span>;
  if (c.action === "insert") return <span className="text-sm text-muted-foreground">Created</span>;
  const f = changedFields(c);
  if (f.length === 0) return <span className="text-sm text-muted-foreground">{c.action === "enable" || c.action === "disable" ? actionWord(c.action) : "No visible change"}</span>;
  const first = f.slice(0, 3), rest = f.slice(3);
  const line = (x: (typeof f)[number]) => <li key={x.field}><span className="font-medium">{x.field}:</span> {x.from} <span aria-hidden>→</span><span className="sr-only">to</span> {x.to}</li>;
  return (
    <div className="text-sm">
      <ul className="flex flex-col gap-0.5">{first.map(line)}</ul>
      {rest.length > 0 && <details className="mt-1"><summary className="cursor-pointer text-muted-foreground">{rest.length} more</summary><ul className="mt-1 flex flex-col gap-0.5">{rest.map(line)}</ul></details>}
    </div>
  );
}

/** Newest change first: who changed what, with the old and new values, and an Undo that the database refuses when the row changed again afterwards. */
export function HistoryTab({ initial }: { initial: Change[] }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [older, setOlder] = useState<Change[]>([]);
  const [done, setDone] = useState(initial.length < PAGE);
  const [entity, setEntity] = useState("");
  const [undo, setUndo] = useState<Change | null>(null);
  const [dlgErr, setDlgErr] = useState<string | null>(null); // errors appear inside the open dialog

  const all = useMemo(() => {
    const seen = new Set<number>();
    return [...initial, ...older].filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true))).sort((a, b) => b.id - a.id);
  }, [initial, older]);
  const shown = entity === "" ? all : all.filter((c) => c.entity === entity);
  const openUndo = (c: Change | null) => { setDlgErr(null); setUndo(c); };

  const more = () =>
    start(async () => {
      const last = all[all.length - 1];
      if (!last) return;
      const r = await listChanges(last.id);
      if (!r.ok) { setFlash({ kind: "danger", text: r.error }); return; }
      setOlder((o) => [...o, ...r.changes]);
      if (r.changes.length < PAGE) setDone(true);
    });

  const doUndo = (c: Change) =>
    start(async () => {
      setDlgErr(null);
      const r = await undoChange(c.id);
      if (r.ok) { setFlash({ kind: "success", text: r.message ?? "Undone." }); openUndo(null); } else setDlgErr(r.error);
    });

  return (
    <section className="flex flex-col gap-3" aria-labelledby="history-h">
      <div>
        <h2 id="history-h" className="text-lg font-semibold tracking-tight">History</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Every change to providers, models, offers and aliases: who made it and what it was before. Undo puts the old values back. It is refused while the item has been changed again since: undo the newer change first.
          Undoing the creation of something switches it off.
        </p>
      </div>
      <FlashAlert flash={flash} />
      <div className="flex flex-wrap items-end gap-2">
        <SimpleSelect label="Show" showLabel value={entity} onChange={setEntity} items={[["", "Everything"], ["provider", "Providers"], ["model", "Models"], ["route", "Offers"], ["alias", "Aliases"]]} className="w-48" />
      </div>
      <TableFrame>
        <Table aria-label="History">
          <TableHeader>
            <TableRow><TableHead>When</TableHead><TableHead>Who</TableHead><TableHead>What</TableHead><TableHead>Change</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {shown.length === 0 && <TableRow><TableCell colSpan={5} className="text-muted-foreground">No changes yet.</TableCell></TableRow>}
            {shown.map((c) => {
              const ok = canUndo(all, c);
              return (
                <TableRow key={c.id}>
                  <TableCell className="whitespace-nowrap text-sm"><time dateTime={c.at}>{new Date(c.at).toLocaleString()}</time></TableCell>
                  <TableCell className="text-sm">{c.actor_email ?? <span className="text-muted-foreground">system</span>}</TableCell>
                  <TableCell>
                    <div className="text-sm"><span className="text-muted-foreground">{ENTITY_WORD[c.entity]}</span> <span className="font-medium">{c.label}</span></div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                      <Tone tone={c.action === "disable" ? "warn" : c.action === "insert" || c.action === "enable" ? "good" : "neutral"}>{actionWord(c.action)}</Tone>
                      {c.note && <span className="text-xs text-muted-foreground">{c.note}</span>}
                    </div>
                  </TableCell>
                  <TableCell className="min-w-48 max-w-md whitespace-normal break-words"><Details c={c} /></TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="outline" disabled={!ok || pending} aria-label={`Undo change ${c.id}: ${c.label}`} title={ok ? undefined : "This item was changed again after this edit: undo the newer change first."} onClick={() => openUndo(c)}>Undo</Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>
      {!done && <div><Button variant="outline" disabled={pending} onClick={more}>Load older changes</Button></div>}

      <Dialog isOpen={!!undo} onClose={() => openUndo(null)} title="Undo this change?">
        {undo && (
          <div className="flex flex-col gap-4">
            <FlashAlert flash={dlgErr ? { kind: "danger", text: dlgErr } : null} />
            <p className="text-sm"><span className="text-muted-foreground">{ENTITY_WORD[undo.entity]}</span> <span className="font-medium">{undo.label}</span>: {actionWord(undo.action).toLowerCase()} by {undo.actor_email ?? "the system"}.</p>
            <div className="rounded-lg border p-3"><Details c={undo} /></div>
            <p className="text-sm text-muted-foreground">
              {undo.action === "insert" ? "It will be switched off (nothing is deleted)." : "The old values come back. Gateways pick this up within about a minute."}
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => openUndo(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => doUndo(undo)}>Undo</Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
