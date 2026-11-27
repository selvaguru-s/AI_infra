"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { deliverOwnModel, moveOwnModel, quoteOwnModel } from "@/app/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { SimpleSelect, TextAreaInput, TextInput } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { canDeliver, canQuote, deliverDefaults, deliverProblem, MOVES, quoteProblem, type DeliverForm, type MoveTo, type QuoteForm, type RequestStatus } from "@/lib/own-models";

/** The operator's buttons on a request: price it, decline it, start training, mark it failed. Errors show inside the open dialog. */
export function OwnModelActions({ id, name, status, prefill, hasQuote, servers }: { id: string; name: string; status: RequestStatus; prefill: QuoteForm; hasQuote: boolean; servers: { id: string; display_name: string; enabled: boolean }[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [flash, setFlash] = useState<Flash>(null);
  const [quote, setQuote] = useState<QuoteForm | null>(null);
  const [move, setMove] = useState<{ to: MoveTo; label: string; refunds: boolean; note: string } | null>(null);
  const [deliver, setDeliver] = useState<DeliverForm | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const done = (message: string | undefined, close: () => void) => { close(); setFlash({ kind: "success", text: message ?? "Done." }); router.refresh(); };
  const send = () => quote && start(async () => {
    setErr(null);
    const p = quoteProblem(quote);
    if (!p.ok) { setErr(p.error); return; }
    const r = await quoteOwnModel(id, quote);
    if (r.ok) done(r.message, () => setQuote(null)); else setErr(r.error);
  });
  const sendDeliver = () => deliver && start(async () => {
    setErr(null);
    const p = deliverProblem(deliver, servers);
    if (p) { setErr(p); return; }
    const r = await deliverOwnModel(id, deliver.provider, deliver.adapter, deliver.note);
    if (r.ok) done(r.message, () => setDeliver(null)); else setErr(r.error);
  });
  const go = (to: MoveTo, note: string, close: () => void) => start(async () => {
    setErr(null);
    const r = await moveOwnModel(id, to, note);
    if (r.ok) done(r.message, close); else setErr(r.error);
  });
  const moves = MOVES[status];
  if (!canQuote(status) && !canDeliver(status) && moves.length === 0) return null;
  return (
    <div className="flex flex-col gap-3" data-testid="operator-actions">
      <FlashAlert flash={flash} />
      <div className="flex flex-wrap gap-2">
        {canQuote(status) && <Button onClick={() => { setErr(null); setQuote(prefill); }}>{hasQuote ? "Change the price" : "Send a price"}</Button>}
        {canDeliver(status) && <Button onClick={() => { setErr(null); setDeliver(deliverDefaults(name, servers)); }}>Deliver the model</Button>}
        {moves.map((m) => !m.needsNote
          ? <Button key={m.to} variant="outline" disabled={pending} onClick={() => start(async () => { const r = await moveOwnModel(id, m.to, ""); setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error }); router.refresh(); })}>{m.label}</Button>
          : <Button key={m.to} variant="outline" onClick={() => { setErr(null); setMove({ to: m.to, label: m.label, refunds: m.refunds, note: "" }); }}>{m.label}</Button>)}
      </div>

      <Dialog isOpen={quote !== null} onClose={() => setQuote(null)} title={`Price for ${name}`}
        footer={<><Button variant="ghost" onClick={() => setQuote(null)}>Cancel</Button><Button disabled={pending} onClick={send}>Send price</Button></>}>
        {quote && (
          <div className="flex flex-col gap-4 text-sm">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <p>The customer sees this price and decides. Nothing is charged until they accept; then the training price is taken from their credit.</p>
            <TextInput label="Training price, USD (charged once)" value={quote.train} onChange={(v) => setQuote({ ...quote, train: v })} inputMode="decimal" />
            <div className="grid gap-3 sm:grid-cols-2">
              <TextInput label="Input, USD per 1M tokens" value={quote.input} onChange={(v) => setQuote({ ...quote, input: v })} inputMode="decimal" />
              <TextInput label="Output, USD per 1M tokens" value={quote.output} onChange={(v) => setQuote({ ...quote, output: v })} inputMode="decimal" />
            </div>
            <TextAreaInput label="Note for the customer (optional)" value={quote.note} onChange={(v) => setQuote({ ...quote, note: v })} />
          </div>
        )}
      </Dialog>

      <Dialog isOpen={deliver !== null} onClose={() => setDeliver(null)} title={`Deliver ${name}`}
        footer={<><Button variant="ghost" onClick={() => setDeliver(null)}>Cancel</Button><Button disabled={pending} onClick={sendDeliver}>Deliver</Button></>}>
        {deliver && (
          <div className="flex flex-col gap-4 text-sm">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <p>This creates the customer&apos;s model <strong>{name}-v1</strong> with one route on your server, at the prices of the accepted quote. The model stays switched off until you press Go live.</p>
            <SimpleSelect label="Self-hosted server" showLabel value={deliver.provider} onChange={(v) => setDeliver({ ...deliver, provider: v })}
              items={[["", "Choose a server"], ...servers.filter((p) => p.enabled).map((p) => [p.id, `${p.display_name} (${p.id})`] as const)]} />
            <TextInput label="Name the server uses for this model" value={deliver.adapter} onChange={(v) => setDeliver({ ...deliver, adapter: v })} autoComplete="off" spellCheck={false}
              hint="The vLLM --lora-modules name (or the model name it serves). Using the model's own name makes responses show the name the customer called." />
            <TextAreaInput label="Note for the customer (optional)" value={deliver.note} onChange={(v) => setDeliver({ ...deliver, note: v })} />
          </div>
        )}
      </Dialog>

      <Dialog isOpen={move !== null} onClose={() => setMove(null)} title={move ? `${move.label}: ${name}` : ""}
        footer={<><Button variant="ghost" onClick={() => setMove(null)}>Keep it</Button>
          <Button variant="destructive" disabled={pending || !move?.note.trim()} onClick={() => move && go(move.to, move.note, () => setMove(null))}>{move?.label}</Button></>}>
        {move && (
          <div className="flex flex-col gap-3 text-sm">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <p>{move.refunds ? "If the customer paid, the whole training price goes back to their credit now." : "The customer has not paid anything."} They see your note.</p>
            <TextAreaInput label="Reason (the customer reads this)" value={move.note} onChange={(v) => setMove({ ...move, note: v })} />
          </div>
        )}
      </Dialog>
    </div>
  );
}
