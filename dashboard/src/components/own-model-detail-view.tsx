"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Check, Circle, CircleDot } from "lucide-react";
import { Dialog } from "@gateway/ui/components/dialog";
import { SimpleSelect, TextAreaInput } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { acceptOwnModelQuote, cancelOwnModelRequest, requestOwnModelVersion, setOwnModelRollout, stopOwnModelRollout } from "@/app/(app)/own-models-actions";
import { affordability, canAccept, canCancel, GOALS, asGoodPercent, gateSentence, GATE_TITLE, hasQuote, isFinal, isPaid, paidSentence, quoteSentence, STATUS_NOTE, STATUS_WORD, timelineSteps } from "@/lib/own-models";
import type { EventRow, RequestRow, TrainingDataset } from "@/lib/own-models-store";
import { canRollBack, modelNameOf, rolloutButtons, titleOf, versionFacts, versionVerdict, rolloutDoneMessage, rolloutSentence, shadowSentence, shadowUsage, VERDICT_WORD, type Gate, type Rollout, type Shadow, type ShadowExample, type VersionRow } from "@/lib/own-models";
import { savingsDetail, savingsHeadline, type Savings } from "@/lib/savings-own-model";

const WHO = { customer: "You", operator: "Our team", system: "System" } as const;

export function OwnModelDetailView({ request: r, events, canAccept: mayAccept, canCancel: mayCancel, savings, balanceMicro, gate, shadow, examples, rollout, scoreLine, canRoll, versions, older, datasets, mayAsk }: { request: RequestRow; events: EventRow[]; canAccept: boolean; canCancel: boolean; savings: Savings; balanceMicro: number | null; gate: Gate | null; shadow: Shadow | null; examples: ShadowExample[]; rollout: Rollout | null; scoreLine: string | null; canRoll: boolean; versions: VersionRow[]; older: string | null; datasets: TrainingDataset[]; mayAsk: boolean }) {
  const model = modelNameOf(r);
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [accept, setAccept] = useState(false);
  const [cancel, setCancel] = useState(false);
  const [full, setFull] = useState(false);
  const [nv, setNv] = useState<{ datasetId: string; note: string } | null>(null);   // the new-version dialog
  const [back, setBack] = useState(false);
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const steps = timelineSteps(r.status, events.map((e) => e.to_status));
  const afford = affordability(r.train_price_usd, balanceMicro);
  const paid = paidSentence(r);
  const goal = GOALS.find((g) => g[0] === r.goal)?.[1] ?? r.goal;
  const act = (fn: () => Promise<{ ok: boolean; message?: string; error?: string }>, close: () => void) => start(async () => {
    const res = await fn();
    if (res.ok) { close(); setFlash({ kind: "success", text: res.message ?? "Done." }); router.refresh(); } else setErr(res.error ?? "Something went wrong.");
  });

  const sendVersion = () => nv && start(async () => {
    setErr(null);
    if (!nv.datasetId) { setErr("Choose a training dataset."); return; }
    const res = await requestOwnModelVersion(r.id, nv.datasetId, nv.note);
    if (res.ok && res.id) router.push(`/own-models/${res.id}`); else if (!res.ok) setErr(res.error);
  });
  const step = (pct: number) => start(async () => {
    setFlash(null);
    const res = await setOwnModelRollout(r.id, pct);
    if (res.ok) { setFlash({ kind: "success", text: res.message ?? "Done." }); router.refresh(); } else setFlash({ kind: "danger", text: res.error });
  });

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <PageHeader title={titleOf(r)} description={<><Badge variant="outline" data-testid="request-status" data-status={r.status}>{STATUS_WORD[r.status]}</Badge> <span className="ml-1">{STATUS_NOTE[r.status]}</span> <Link href="/own-models" className="link ml-1">All own models</Link></>}
        actions={mayCancel && canCancel(r.status) ? <Button variant="outline" onClick={() => { setErr(null); setNote(""); setCancel(true); }}>Cancel request</Button> : undefined} />
      <FlashAlert flash={flash} />

      <ol aria-label="Progress" className="grid gap-2 sm:grid-cols-6" data-testid="timeline">
        {steps.map((s) => (
          <li key={s.step} data-state={s.state} className="flex items-center gap-2 rounded-lg border p-2 text-sm">
            {s.state === "done" ? <Check aria-hidden className="size-4" /> : s.state === "current" ? <CircleDot aria-hidden className="size-4" /> : <Circle aria-hidden className="size-4 text-muted-foreground" />}
            <span><span className="sr-only">{s.state === "done" ? "Done: " : s.state === "current" ? "Now: " : "Later: "}</span>{STATUS_WORD[s.step]}</span>
          </li>
        ))}
      </ol>

      {hasQuote(r) && (
        <Card data-testid="quote-card">
          <CardHeader><CardTitle>Our price</CardTitle><CardDescription>{quoteSentence(r)} <span data-testid="prices-final">These prices are final: nothing is added on top.</span></CardDescription></CardHeader>
          {(r.quote_note || paid || (mayAccept && canAccept(r.status))) && (
            <CardContent className="flex flex-col gap-3 text-sm">
              {r.quote_note && <p>{r.quote_note}</p>}
              {paid && <p data-testid="paid">{paid}</p>}
              {canAccept(r.status) && (mayAccept
                ? <div className="flex flex-col gap-2">
                  {afford.enough === false && <p data-testid="short-of-credit">You need {afford.price} of credit to accept this price and your balance is {afford.balance}. <Link className="underline" href="/billing">Top up on the Billing page</Link>, then come back.</p>}
                  <div><Button disabled={afford.enough === false} onClick={() => { setErr(null); setAccept(true); }}>Accept this price</Button></div>
                </div>
                : <p className="text-muted-foreground">Only owners and admins can accept a price.</p>)}
            </CardContent>
          )}
        </Card>
      )}

      {gate ? (
        <Card data-testid="gate">
          <CardHeader><CardTitle>Quality check</CardTitle><CardDescription>Before your model goes live it answers the examples we held back from training, next to {r.source_model}, and a judge scores both. The check is charged to your credit like any evaluation (we cap it at $2).</CardDescription></CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            <p><Badge variant="outline" data-testid="gate-status" data-status={gate.status}>{GATE_TITLE[gate.status]}</Badge></p>
            <p data-testid="gate-text">{gateSentence(gate)}</p>
          </CardContent>
        </Card>
      ) : null}

      {shadow && (r.status === "delivered" || r.status === "live") && (
        <Card data-testid="shadow">
          <CardHeader><CardTitle>Shadow test</CardTitle><CardDescription>A small share of your real requests is replayed against your model after the fact, and a judge compares its answer with the one {r.source_model} gave. Your live traffic is never touched.</CardDescription></CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <p data-testid="shadow-text">{shadowSentence(shadow)}</p>
            {shadow.judged > 0 && <p className="font-medium" data-testid="shadow-rate">{asGoodPercent(shadow)}% as good or better · {shadow.wins} better · {shadow.ties} about the same · {shadow.losses} worse</p>}
            {shadow.enabled && <p className="text-muted-foreground" data-testid="shadow-usage">{shadowUsage(shadow)}</p>}
            {examples.length > 0 && (
              <details>
                <summary className="cursor-pointer font-medium">Latest examples ({examples.length})</summary>
                <ul className="mt-2 flex flex-col gap-2" data-testid="shadow-examples">
                  {examples.map((e) => (
                    <li key={e.id} className="rounded-lg border p-3">
                      <div><span className="text-muted-foreground">Question: </span>{(e.question ?? "").slice(0, 300)}</div>
                      <div><span className="text-muted-foreground">{r.source_model} said: </span>{(e.original_answer ?? "").slice(0, 300)}</div>
                      <div><span className="text-muted-foreground">Your model said: </span>{e.own_answer ? e.own_answer.slice(0, 300) : <em>no answer ({e.error ?? "unknown"})</em>}</div>
                      <div><Badge variant="outline">{e.verdict ? VERDICT_WORD[e.verdict] : e.error ? "Not answered" : "Not judged"}</Badge></div>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </CardContent>
        </Card>
      )}

      {r.model_id && r.status === "live" && (
        <Card data-testid="own-model-live">
          <CardHeader><CardTitle>Your model is live</CardTitle><CardDescription>Call it by name from the API, the Playground and your apps, like any other model.</CardDescription></CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            <p><Link className="font-mono underline" href={`/models/${model}`}>{model}</Link></p>
            <p className="text-muted-foreground">If it cannot answer, <strong>{r.source_model}</strong> answers instead and that request is charged at {r.source_model}&apos;s normal price.</p>
          </CardContent>
        </Card>
      )}

      {rollout && r.model_id && r.status === "live" && (
        <Card data-testid="rollout">
          <CardHeader><CardTitle>Rollout</CardTitle><CardDescription>Move the requests for {r.source_model} to your model step by step. If your model cannot answer, {r.source_model} answers instead. While it runs, two quality monitors judge both models; they are charged to your credit (at most $1 a day each).</CardDescription></CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <p data-testid="rollout-text" data-state={rollout.state} data-pct={rollout.pct}>{rolloutSentence(rollout, older)}</p>
            {scoreLine && rollout.state === "running" && <p className="text-muted-foreground" data-testid="rollout-scores">{scoreLine}</p>}
            {canRoll ? (
              <div className="flex flex-wrap gap-2">
                {rolloutButtons(rollout).map((b) => (
                  <Button key={b.pct} variant={b.pct === 100 ? "default" : "outline"} disabled={pending || !b.enabled} data-testid={`rollout-${b.pct}`}
                    onClick={() => { setErr(null); if (b.pct === 100) setFull(true); else step(b.pct); }}>{b.pct === 100 ? "Send all requests (100%)" : `Send ${b.pct}%`}</Button>
                ))}
                {canRollBack(rollout) && <Button variant="outline" disabled={pending} data-testid="rollout-back" onClick={() => { setErr(null); setBack(true); }}>Roll back</Button>}
              </div>
            ) : <p className="text-muted-foreground">Only owners, admins and developers can change the rollout.</p>}
            {canRoll && rollout.state === "none" && <p className="text-muted-foreground">Rolling back takes effect within about a minute.</p>}
          </CardContent>
        </Card>
      )}

      {versions.length > 1 && (
        <Card data-testid="versions">
          <CardHeader><CardTitle>Versions</CardTitle><CardDescription>Every version of {r.name} next to the others. A new version is checked on the same held-back examples as the one before it, so the scores can be compared.</CardDescription></CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <ul className="grid gap-3 sm:grid-cols-2">
              {versions.map((v) => {
                const f = versionFacts(v);
                return (
                  <li key={v.id} data-testid="version" data-version={v.version} data-status={v.status} className="flex flex-col gap-1 rounded-lg border p-3">
                    <p className="font-medium">{v.id === r.id ? <>{f.name} <span className="text-muted-foreground">(this page)</span></> : <Link className="underline" href={`/own-models/${v.id}`}>{f.name}</Link>} <Badge variant="outline">{f.status}</Badge></p>
                    <dl className="grid gap-x-3 gap-y-1">
                      <div><dt className="inline text-muted-foreground">Trained on: </dt><dd className="inline">{f.dataset}</dd></div>
                      <div><dt className="inline text-muted-foreground">Quality check: </dt><dd className="inline" data-testid="version-check">{f.check}</dd></div>
                      <div><dt className="inline text-muted-foreground">Shadow test: </dt><dd className="inline">{f.shadow}</dd></div>
                      <div><dt className="inline text-muted-foreground">Serving: </dt><dd className="inline" data-testid="version-serving">{f.rollout}</dd></div>
                    </dl>
                  </li>
                );
              })}
            </ul>
            {(() => { const latest = versions[versions.length - 1]; const t = latest ? versionVerdict(latest) : null; return t ? <p data-testid="version-verdict">{t}</p> : null; })()}
          </CardContent>
        </Card>
      )}

      {mayAsk && (
        <Card data-testid="new-version">
          <CardHeader><CardTitle>A new version</CardTitle><CardDescription>Train {r.name} again on newer data. It is a new request: we send a price first, and {model} keeps answering until the new version is live. The base model, the model it replaces and the goal stay the same.</CardDescription></CardHeader>
          <CardContent>
            {datasets.length > 0
              ? <Button variant="outline" onClick={() => { setErr(null); setNv({ datasetId: (datasets.find((d) => d.name === r.dataset_name) ?? datasets[0]).id, note: "" }); }}>Request a new version</Button>
              : <p className="text-sm text-muted-foreground">Build a new training dataset on the <Link className="underline" href="/training">Training data page</Link> first: it picks up what was collected since {model}.</p>}
          </CardContent>
        </Card>
      )}

      {!isFinal(r.status) && (
        <Card data-testid="savings">
          <CardHeader><CardTitle>What it could save</CardTitle><CardDescription>Your last 30 days on {r.source_model}, priced on {hasQuote(r) ? "our quote" : "the base model"}. An estimate: it assumes the same traffic.</CardDescription></CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm"><p className="font-medium">{savingsHeadline(savings)}</p>{savingsDetail(savings) && <p className="text-muted-foreground">{savingsDetail(savings)}</p>}</CardContent>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle>What you asked for</CardTitle></CardHeader>
        <CardContent>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div><dt className="text-muted-foreground">Training dataset</dt><dd>{r.dataset_id ? <Link className="underline" href={`/datasets/${r.dataset_id}`}>{r.dataset_name} v{r.dataset_version}</Link> : `${r.dataset_name} v${r.dataset_version}`}: {r.train_examples.toLocaleString("en-US")} for training, {r.held_out_examples.toLocaleString("en-US")} held back for testing</dd></div>
            <div><dt className="text-muted-foreground">Base model</dt><dd>{r.base_model_label} <span className="text-muted-foreground">({r.base_model_repo})</span></dd></div>
            <div><dt className="text-muted-foreground">It will replace</dt><dd>{r.source_model} (it also answers if the new model is unavailable)</dd></div>
            <div><dt className="text-muted-foreground">Goal</dt><dd>{goal}</dd></div>
            {r.note && <div className="sm:col-span-2"><dt className="text-muted-foreground">Your note</dt><dd>{r.note}</dd></div>}
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>History</CardTitle></CardHeader>
        <CardContent>
          <ul className="flex flex-col gap-2 text-sm" data-testid="history">
            {[...events].reverse().map((e) => (
              <li key={e.id}><time className="text-muted-foreground" dateTime={e.created_at}>{e.created_at.slice(0, 16).replace("T", " ")} UTC</time> · <strong>{WHO[e.actor_kind]}</strong>: {STATUS_WORD[e.to_status]}{e.note ? <> — <em>{e.note}</em></> : null}</li>
            ))}
          </ul>
        </CardContent>
      </Card>

      <Dialog isOpen={nv !== null} onClose={() => setNv(null)} title={`Request a new version of ${r.name}`}
        footer={<><Button variant="ghost" onClick={() => setNv(null)}>Cancel</Button><Button disabled={pending} onClick={sendVersion}>Send request</Button></>}>
        {nv && (
          <div className="flex flex-col gap-3 text-sm">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <SimpleSelect label="Training dataset" value={nv.datasetId} onChange={(v) => setNv({ ...nv, datasetId: v })} items={datasets.map((d) => [d.id, `${d.name} v${d.version}: ${d.stats.trainExamples.toLocaleString("en-US")} for training, ${d.stats.heldOut.toLocaleString("en-US")} held back`] as const)} />
            <p>The dataset is locked once you send the request. The base model ({r.base_model_label}), the model it replaces ({r.source_model}) and the goal are copied from {model}.</p>
            <TextAreaInput label="Note for us (optional)" value={nv.note} onChange={(v) => setNv({ ...nv, note: v })} />
          </div>
        )}
      </Dialog>
      <Dialog isOpen={full} onClose={() => setFull(false)} title="Send all requests to your model?"
        footer={<><Button variant="ghost" onClick={() => setFull(false)}>Not yet</Button><Button disabled={pending} onClick={() => act(() => setOwnModelRollout(r.id, 100), () => setFull(false))}>Send all requests</Button></>}>
        <div className="flex flex-col gap-3 text-sm">
          {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
          <p>{rollout ? rolloutDoneMessage(100, rollout.requested, rollout.model ?? model, older ?? undefined) : ""}</p>
          <p>The trial ends and its two monitors are paused. If your model cannot answer, {r.source_model} still answers instead. You can roll back at any time; it takes effect within about a minute.</p>
        </div>
      </Dialog>
      <Dialog isOpen={back} onClose={() => setBack(false)} title="Roll back?"
        footer={<><Button variant="ghost" onClick={() => setBack(false)}>Keep it</Button><Button variant="destructive" disabled={pending} onClick={() => act(() => stopOwnModelRollout(r.id), () => setBack(false))}>Roll back</Button></>}>
        <div className="flex flex-col gap-3 text-sm">
          {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
          <p>Every request for {r.source_model} goes back to {older ?? r.source_model} within about a minute. The rule that sent requests to {model} is deleted and the trial is closed. Your model stays live and can be rolled out again.</p>
        </div>
      </Dialog>
      <Dialog isOpen={accept} onClose={() => setAccept(false)} title="Accept this price?"
        footer={<><Button variant="ghost" onClick={() => setAccept(false)}>Cancel</Button><Button disabled={pending} onClick={() => act(() => acceptOwnModelQuote(r.id), () => setAccept(false))}>Accept price</Button></>}>
        <div className="flex flex-col gap-3 text-sm">
          {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
          <p>{quoteSentence(r)}</p>
          <p>By accepting you agree to this price and ask us to start training <strong>{r.name}</strong>. After training we check the model on examples we held back from training; that check is charged to your credit (we cap it at $2).</p>
          <p data-testid="charge-note"><strong>{afford.price} is taken from your credit now</strong>{afford.balance ? ` (your balance is ${afford.balance})` : ""}. You get all of it back if you cancel before training starts, or if we decline the request or the training does not work out.</p>
        </div>
      </Dialog>
      <Dialog isOpen={cancel} onClose={() => setCancel(false)} title="Cancel this request?"
        footer={<><Button variant="ghost" onClick={() => setCancel(false)}>Keep it</Button><Button variant="destructive" disabled={pending} onClick={() => act(() => cancelOwnModelRequest(r.id, note), () => setCancel(false))}>Cancel request</Button></>}>
        <div className="flex flex-col gap-3 text-sm">
          {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
          <p>{isPaid(r) ? `The ${afford.price} you paid is refunded to your credit in full. ` : ""}Nothing has been trained yet, so nothing is lost. Your dataset stays as it is (it was locked when you asked; make a new version of it to change it).</p>
          <TextAreaInput label="Why? (optional)" value={note} onChange={setNote} />
        </div>
      </Dialog>
    </div>
  );
}
