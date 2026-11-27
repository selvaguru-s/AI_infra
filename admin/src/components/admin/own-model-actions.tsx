"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { deliverOwnModel, moveOwnModel, overrideOwnModelGate, quoteOwnModel, rerunOwnModelGate, setOwnModelShadow, setOwnModelTolerance, stopOwnModelRollout } from "@/app/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { SimpleSelect, TextAreaInput, TextInput } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Switch } from "@gateway/ui/components/ui/switch";
import { canDeliver, canQuote, canRerun, deliverDefaults, deliverProblem, gateOpen, MOVES, overrideProblem, quoteProblem, shadowProblem, toleranceProblem, type DeliverForm, type Gate, type MoveTo, type QuoteForm, type RequestStatus } from "@/lib/own-models";

/** The operator's buttons on a request: price it, decline it, start training, mark it failed. Errors show inside the open dialog. */
export function OwnModelActions({ id, name, status, prefill, hasQuote, servers, judges, sourceModel, gate, tolerance, shadow, rolloutOn, version }: { id: string; name: string; status: RequestStatus; prefill: QuoteForm; hasQuote: boolean; servers: { id: string; display_name: string; enabled: boolean }[]; judges: string[]; sourceModel: string; gate: Gate | null; tolerance: number; shadow: { enabled: boolean; rate: number | string; daily_cap: number } | null; rolloutOn: boolean; version: number }) {
  const modelName = `${name}-v${version}`;
  const router = useRouter();
  const [pending, start] = useTransition();
  const [flash, setFlash] = useState<Flash>(null);
  const [quote, setQuote] = useState<QuoteForm | null>(null);
  const [move, setMove] = useState<{ to: MoveTo; label: string; refunds: boolean; note: string } | null>(null);
  const [deliver, setDeliver] = useState<DeliverForm | null>(null);
  const [override, setOverride] = useState<string | null>(null);   // the reason being typed
  const [sh, setSh] = useState<{ enabled: boolean; rate: string; cap: string } | null>(null); // the shadow settings being edited
  const [stopNote, setStopNote] = useState<string | null>(null);   // the note being typed when stopping a rollout
  const [tol, setTol] = useState<string | null>(null);              // the allowed difference being typed (positive)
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
    const r = await deliverOwnModel(id, deliver.provider, deliver.adapter, deliver.note, deliver.judge || sourceModel);
    if (r.ok) done(r.message, () => setDeliver(null)); else setErr(r.error);
  });
  const sendOverride = () => override !== null && start(async () => {
    setErr(null);
    const bad = overrideProblem(override);
    if (bad) { setErr(bad); return; }
    const o = await overrideOwnModelGate(id, override);
    if (!o.ok) { setErr(o.error); return; }
    const l = await moveOwnModel(id, "live", "");
    if (l.ok) done(l.message, () => setOverride(null)); else setErr(l.error);
  });
  const sendShadow = () => sh && start(async () => {
    setErr(null);
    const bad = shadowProblem(sh.rate, sh.cap);
    if (!bad.ok) { setErr(bad.error); return; }
    const r = await setOwnModelShadow(id, sh.enabled, sh.rate, sh.cap);
    if (r.ok) done(r.message, () => setSh(null)); else setErr(r.error);
  });
  const sendStop = () => stopNote !== null && start(async () => {
    setErr(null);
    if (stopNote.length > 300) { setErr("The note is at most 300 characters."); return; }
    const r = await stopOwnModelRollout(id, stopNote);
    if (r.ok) done(r.message, () => setStopNote(null)); else setErr(r.error);
  });
  const sendTol = () => tol !== null && start(async () => {
    setErr(null);
    const t = toleranceProblem(tol);
    if (!t.ok) { setErr(t.error); return; }
    const r = await setOwnModelTolerance(id, tol);
    if (r.ok) done(r.message, () => setTol(null)); else setErr(r.error);
  });
  const go = (to: MoveTo, note: string, close: () => void) => start(async () => {
    setErr(null);
    const r = await moveOwnModel(id, to, note);
    if (r.ok) done(r.message, close); else setErr(r.error);
  });
  const open = gateOpen(gate);
  const moves = MOVES[status].filter((m) => m.to !== "live" || open);   // Go live is only offered when the check passed or was released by hand
  const showGate = status === "delivered";
  const showShadow = shadow !== null && (status === "training" || status === "delivered" || status === "live");
  if (!canQuote(status) && !canDeliver(status) && moves.length === 0 && !showGate && !showShadow && !rolloutOn) return null;
  return (
    <div className="flex flex-col gap-3" data-testid="operator-actions">
      <FlashAlert flash={flash} />
      <div className="flex flex-wrap gap-2">
        {canQuote(status) && <Button onClick={() => { setErr(null); setQuote(prefill); }}>{hasQuote ? "Change the price" : "Send a price"}</Button>}
        {showGate && !open && <Button onClick={() => { setErr(null); setOverride(""); }}>Release without a passing check</Button>}
        {showGate && canRerun(gate, status) && <Button variant="outline" disabled={pending} onClick={() => start(async () => { const r = await rerunOwnModelGate(id); setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error }); router.refresh(); })}>Run the check again</Button>}
        {showShadow && <Button variant="outline" onClick={() => { setErr(null); setSh({ enabled: shadow!.enabled, rate: String(Number((Number(shadow!.rate) * 100).toFixed(2))), cap: String(shadow!.daily_cap) }); }}>Shadow test settings</Button>}
        {rolloutOn && <Button variant="outline" onClick={() => { setErr(null); setStopNote(""); }}>Stop the rollout</Button>}
        {(showGate || status === "training") && <Button variant="outline" onClick={() => { setErr(null); setTol(String(Math.abs(tolerance))); }}>Change the allowed difference</Button>}
        {canDeliver(status) && <Button onClick={() => { setErr(null); setDeliver(deliverDefaults(name, servers, version)); }}>Deliver the model</Button>}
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
            <p>This creates the customer&apos;s model <strong>{modelName}</strong> with one route on your server, at the prices of the accepted quote. The model stays switched off until you press Go live.</p>
            <SimpleSelect label="Self-hosted server" showLabel value={deliver.provider} onChange={(v) => setDeliver({ ...deliver, provider: v })}
              items={[["", "Choose a server"], ...servers.filter((p) => p.enabled).map((p) => [p.id, `${p.display_name} (${p.id})`] as const)]} />
            <TextInput label="Name the server uses for this model" value={deliver.adapter} onChange={(v) => setDeliver({ ...deliver, adapter: v })} autoComplete="off" spellCheck={false}
              hint="The vLLM --lora-modules name (or the model name it serves). Using the model's own name makes responses show the name the customer called." />
            <SimpleSelect label="Judge model (scores the quality check)" showLabel value={deliver.judge || sourceModel} onChange={(v) => setDeliver({ ...deliver, judge: v })}
              items={(judges.includes(sourceModel) ? judges : [sourceModel, ...judges]).map((m) => [m, m] as const)} />
            <p className="text-muted-foreground">The check sends the customer&apos;s held-back examples to the new model and to {sourceModel}, and the judge scores both. It is charged to the customer&apos;s credit (we cap it at $2). Going live needs it to pass.</p>
            <TextAreaInput label="Note for the customer (optional)" value={deliver.note} onChange={(v) => setDeliver({ ...deliver, note: v })} />
          </div>
        )}
      </Dialog>

      <Dialog isOpen={override !== null} onClose={() => setOverride(null)} title={`Release ${name} without a passing check?`}
        footer={<><Button variant="ghost" onClick={() => setOverride(null)}>Cancel</Button><Button disabled={pending} onClick={sendOverride}>Release and go live</Button></>}>
        {override !== null && (
          <div className="flex flex-col gap-3 text-sm">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <p>{gate ? `The check says: ${gate.reason}.` : "There is no check result."} The customer can use the model right away. Your reason is kept in the audit log; the customer only sees that it was released after a review.</p>
            <TextAreaInput label="Reason (at least 10 characters)" value={override} onChange={setOverride} />
          </div>
        )}
      </Dialog>

      <Dialog isOpen={sh !== null} onClose={() => setSh(null)} title="Shadow test settings"
        footer={<><Button variant="ghost" onClick={() => setSh(null)}>Cancel</Button><Button disabled={pending} onClick={sendShadow}>Save</Button></>}>
        {sh && (
          <div className="flex flex-col gap-3 text-sm">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <p>A background worker replays a share of the project&apos;s collected {sourceModel} requests against this model and has a judge compare the answers. It never touches live traffic. The calls are charged to the customer&apos;s credit, up to the daily cap.</p>
            <div className="flex items-center gap-2">
              <Switch checked={sh.enabled} aria-label="Shadow test" onCheckedChange={(v) => setSh({ ...sh, enabled: v })} />
              <span>{sh.enabled ? "On" : "Off"}</span>
            </div>
            <TextInput label="Share of requests to replay, in percent" value={sh.rate} onChange={(v) => setSh({ ...sh, rate: v })} inputMode="decimal" className="w-40" />
            <TextInput label="Most replays a day" value={sh.cap} onChange={(v) => setSh({ ...sh, cap: v.replace(/\D/g, "") })} inputMode="numeric" className="w-40" />
          </div>
        )}
      </Dialog>

      <Dialog isOpen={stopNote !== null} onClose={() => setStopNote(null)} title={`Stop the rollout of ${name}?`}
        footer={<><Button variant="ghost" onClick={() => setStopNote(null)}>Keep it</Button><Button variant="destructive" disabled={pending} onClick={sendStop}>Stop the rollout</Button></>}>
        {stopNote !== null && (
          <div className="flex flex-col gap-3 text-sm">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <p>Every rule that sends requests to {modelName} is deleted, including any the customer made by hand, and their trial is closed. Requests go back to {sourceModel} within about a minute. The model itself stays live.</p>
            <TextAreaInput label="Note for the customer's records (optional, at most 300 characters)" value={stopNote} onChange={setStopNote} />
          </div>
        )}
      </Dialog>

      <Dialog isOpen={tol !== null} onClose={() => setTol(null)} title="Allowed difference"
        footer={<><Button variant="ghost" onClick={() => setTol(null)}>Cancel</Button><Button disabled={pending} onClick={sendTol}>Save</Button></>}>
        {tol !== null && (
          <div className="flex flex-col gap-3 text-sm">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <p>How far below {sourceModel} the new model may score and still pass. 0.05 means a score of 0.85 passes against 0.90. 0 means it must be at least as good.</p>
            <TextInput label="Allowed difference (0 to 1)" value={tol} onChange={setTol} inputMode="decimal" className="w-40" />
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
