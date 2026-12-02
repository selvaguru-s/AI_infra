"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { BellOff, Check, Flag, Undo2 } from "lucide-react";
import { Dialog } from "@gateway/ui/components/dialog";
import { removeLabel, removeSuppression, reportMissed, reviewFinding, silenceFinding } from "@/app/(app)/security-review-actions";
import { PageHeader } from "@gateway/ui/components/page-header";
import { SimpleSelect, TableFrame, TextInput } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Alert, AlertDescription } from "@gateway/ui/components/ui/alert";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { DAYS_LABEL, EVENT_DAYS, OUTCOME_LABEL, typeLabel, type EventDays, type Outcome } from "@/lib/security-events-shape";
import { countLabels, findingId, OPINION_LABEL, REPORTABLE, splitFinding, VERDICT_LABEL, type LabelRow, type Suggestion, type Verdict } from "@/lib/security-review";
import type { FindingRow, SilencedRow } from "@/lib/security-review-store";

type Row = { id: string; verdict: Verdict; labelId: string };
const keyOf = (f: FindingRow) => findingId({ requestId: f.request_id, guardrail: f.guardrail, finding: f.finding, stage: f.stage });
const link = (days: number, guardrail: string | null) => `/security/review?days=${days}${guardrail ? `&guardrail=${guardrail}` : ""}`;

/** Phase 4 G16: go through what the guardrails found and say whether it was right. Labels keep kinds, stages, scores and who judged, never request text. */
export function SecurityReviewView({ silenced: silencedIn, findings, labels, suggestions, days, guardrail }: {
  silenced: SilencedRow[]; findings: FindingRow[] | null; labels: LabelRow[]; suggestions: { guardrail: string; current: number; s: Suggestion }[]; days: EventDays; guardrail: string | null;
}) {
  const initial = new Map<string, Row>();
  for (const l of labels) if (l.verdict !== "false_negative") initial.set(findingId({ requestId: l.request_id, guardrail: l.guardrail, finding: l.finding, stage: l.stage }), { id: l.id, verdict: l.verdict as Verdict, labelId: l.id });
  const [marks, setMarks] = useState(initial);
  const [misses, setMisses] = useState(labels.filter((l) => l.verdict === "false_negative"));
  const [flash, setFlash] = useState<Flash>(null);
  const [onlyOpen, setOnlyOpen] = useState(true);
  const [touched, setTouched] = useState<Set<string>>(new Set()); // rows reviewed in this visit stay in the list, so a misclick can be taken back
  const [pending, start] = useTransition();
  const [silenced, setSilenced] = useState(silencedIn);
  const [dlg, setDlg] = useState<{ f: FindingRow; scope: "project" | "org"; days: string } | null>(null);
  const [dlgErr, setDlgErr] = useState<string | null>(null);
  const counts = countLabels([...marks.values(), ...misses.map(() => ({ verdict: "false_negative" }))]);
  const shown = (findings ?? []).filter((f) => !onlyOpen || !marks.has(keyOf(f)) || touched.has(keyOf(f)));

  const mark = (f: FindingRow, verdict: "confirmed" | "false_positive") => start(async () => {
    const r = await reviewFinding({ requestId: f.request_id, guardrail: f.guardrail, finding: f.finding, stage: f.stage }, verdict, "");
    if (r.ok) { setMarks(new Map(marks).set(keyOf(f), { id: r.id ?? "", verdict, labelId: r.id ?? "" })); setTouched(new Set(touched).add(keyOf(f))); }
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
  });
  const undo = (f: FindingRow) => start(async () => {
    const m = marks.get(keyOf(f));
    if (!m) return;
    const r = await removeLabel(m.labelId);
    if (r.ok) { const n = new Map(marks); n.delete(keyOf(f)); setMarks(n); }
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Removed." } : { kind: "danger", text: r.error });
  });

  const silence = () => dlg && start(async () => {
    const r = await silenceFinding({ requestId: dlg.f.request_id, guardrail: dlg.f.guardrail, finding: dlg.f.finding, stage: dlg.f.stage }, dlg.scope, dlg.days === "none" ? null : Number(dlg.days), "");
    if (!r.ok) { setDlgErr(r.error); return; }
    setSilenced([{ id: r.id ?? "local-" + dlg.f.chunk_hash, project_id: null, guardrail: dlg.f.guardrail, label: dlg.f.finding, note: "", created_at: new Date().toISOString(), expires_at: dlg.days === "none" ? null : new Date(Date.now() + Number(dlg.days) * 86_400_000).toISOString() }, ...silenced]);
    setDlg(null); setFlash({ kind: "success", text: r.message ?? "Done." });
  });
  const unsilence = (id: string) => start(async () => {
    const r = await removeSuppression(id);
    if (r.ok) setSilenced(silenced.filter((s) => s.id !== id));
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Removed." } : { kind: "danger", text: r.error });
  });

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <PageHeader title="Review findings" description="Say whether what a guardrail found was right. Your answers are kept as labelled examples (the kind, the side, the score and who judged, never the text of a request) and used to suggest better thresholds." />
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Choose what to show">
        {EVENT_DAYS.map((d) => (
          <Button key={d} asChild size="sm" variant={days === d ? "default" : "outline"}><Link href={link(d, guardrail)} aria-current={days === d ? "true" : undefined}>{DAYS_LABEL[d]}</Link></Button>
        ))}
        <span className="mx-1 h-5 w-px bg-border" aria-hidden />
        <Button asChild size="sm" variant={guardrail === null ? "default" : "outline"}><Link href={link(days, null)}>All guardrails</Link></Button>
        {["secrets", "pii", "injection", "harm"].map((g) => (
          <Button key={g} asChild size="sm" variant={guardrail === g ? "default" : "outline"}><Link href={link(days, g)} aria-current={guardrail === g ? "true" : undefined}>{typeLabel(g)}</Link></Button>
        ))}
        <Button asChild size="sm" variant="ghost" className="ml-auto"><Link href="/security/events">Security events</Link></Button>
      </div>
      <p className="text-sm" data-testid="label-counts">
        Reviewed so far: <strong>{counts.confirmed}</strong> correct, <strong>{counts.falsePositive}</strong> false {counts.falsePositive === 1 ? "alarm" : "alarms"}, <strong>{counts.missed}</strong> missed.
      </p>
      <FlashAlert flash={flash} />

      <Card>
        <CardHeader>
          <CardTitle>Findings to review</CardTitle>
          <CardDescription>The newest first. Findings that only could not be checked are not listed.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} /> Only findings I have not reviewed</label>
          {findings === null ? (
            <Alert variant="destructive"><AlertDescription>The findings could not be loaded right now. Try again in a moment.</AlertDescription></Alert>
          ) : shown.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="no-findings">{findings.length === 0 ? "Nothing was found in this time." : "Everything in this list has been reviewed."}</p>
          ) : (
            <TableFrame>
              <Table data-testid="findings-table">
                <TableHeader><TableRow><TableHead>When</TableHead><TableHead>Guardrail</TableHead><TableHead>Found</TableHead><TableHead>What happened</TableHead><TableHead className="text-right">Score</TableHead><TableHead>Request</TableHead><TableHead>Your verdict</TableHead></TableRow></TableHeader>
                <TableBody>
                  {shown.map((f) => {
                    const m = marks.get(keyOf(f));
                    return (
                      <TableRow key={keyOf(f)} data-testid="finding">
                        <TableCell className="font-mono text-xs whitespace-nowrap">{f.at.slice(0, 16).replace("T", " ")}</TableCell>
                        <TableCell>{typeLabel(f.guardrail)}</TableCell>
                        <TableCell className="break-all">{splitFinding(f.finding).base}<span className="text-xs text-muted-foreground"> · {f.stage === "in" ? "question" : "answer"}</span>
                          {splitFinding(f.finding).opinion && <Badge variant="outline" className="ml-2 whitespace-normal" data-testid="opinion">{OPINION_LABEL[splitFinding(f.finding).opinion!]}</Badge>}</TableCell>
                        <TableCell>{OUTCOME_LABEL[f.action as Outcome] ?? f.action}</TableCell>
                        <TableCell className="text-right font-mono">{f.source === "model" ? Number(f.score).toFixed(2) : "—"}</TableCell>
                        <TableCell className="font-mono text-xs break-all">{f.request_id}</TableCell>
                        <TableCell>
                          {m ? (
                            <div className="flex items-center gap-2">
                              <Badge variant="outline" data-testid="verdict">{VERDICT_LABEL[m.verdict]}</Badge>
                              <Button variant="ghost" size="sm" disabled={pending} onClick={() => undo(f)} aria-label={`Take back the verdict on ${f.finding} in ${f.request_id}`}><Undo2 aria-hidden /> Undo</Button>
                            </div>
                          ) : (
                            <div className="flex flex-wrap gap-2">
                              <Button variant="outline" size="sm" disabled={pending} onClick={() => mark(f, "confirmed")} aria-label={`Mark ${f.finding} in ${f.request_id} as correct`}><Check aria-hidden /> Correct</Button>
                              <Button variant="outline" size="sm" disabled={pending} onClick={() => mark(f, "false_positive")} aria-label={`Mark ${f.finding} in ${f.request_id} as a false alarm`}><Flag aria-hidden /> False alarm</Button>
                              {f.chunk_hash && (f.guardrail === "injection" || f.guardrail === "harm") && (
                                <Button variant="outline" size="sm" disabled={pending} onClick={() => { setDlgErr(null); setDlg({ f, scope: "project", days: "none" }); }} aria-label={`Never flag this again: ${f.finding} in ${f.request_id}`}><BellOff aria-hidden /> Never flag this again</Button>
                              )}
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableFrame>
          )}
        </CardContent>
      </Card>

      <Card data-testid="silenced">
        <CardHeader>
          <CardTitle>Silenced findings</CardTitle>
          <CardDescription>Texts you told the gateway never to flag again, for prompt injection and harmful content. We keep a one-way fingerprint of the text, never the text. A different text, or the same text with a word changed, is still checked.</CardDescription>
        </CardHeader>
        <CardContent>
          {silenced.length === 0 ? <p className="text-sm text-muted-foreground" data-testid="silenced-empty">Nothing is silenced.</p> : (
            <TableFrame>
              <Table data-testid="silenced-table">
                <TableHeader><TableRow><TableHead>Guardrail</TableHead><TableHead>Found</TableHead><TableHead>Applies to</TableHead><TableHead>Until</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                <TableBody>
                  {silenced.map((s) => (
                    <TableRow key={s.id} data-testid="silenced-row">
                      <TableCell>{typeLabel(s.guardrail)}</TableCell>
                      <TableCell className="break-all">{splitFinding(s.label).base}</TableCell>
                      <TableCell>{s.project_id ? "One project" : "Every project"}</TableCell>
                      <TableCell className="whitespace-nowrap">{s.expires_at ? s.expires_at.slice(0, 10) : "No end date"}</TableCell>
                      <TableCell className="text-right"><Button variant="ghost" size="sm" disabled={pending} onClick={() => unsilence(s.id)} aria-label={`Flag again: ${s.label}`}>Flag again</Button></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableFrame>
          )}
        </CardContent>
      </Card>

      <Dialog isOpen={dlg !== null} onClose={() => setDlg(null)} title="Never flag this again?"
        footer={<><Button variant="ghost" onClick={() => setDlg(null)}>Cancel</Button><Button disabled={pending} onClick={silence}>{pending ? "Saving…" : "Never flag this again"}</Button></>}>
        {dlg && (
          <div className="flex flex-col gap-4">
            {dlgErr && <FlashAlert flash={{ kind: "danger", text: dlgErr }} />}
            <p className="text-sm">The text behind this finding of {typeLabel(dlg.f.guardrail).toLowerCase()} will no longer be flagged, counted or refused. Any other text is still checked.</p>
            <SimpleSelect label="Where" showLabel value={dlg.scope} onChange={(v) => setDlg({ ...dlg, scope: v as "project" | "org" })} items={[["project", "This project only"], ["org", "Every project of the organization"]]} />
            <SimpleSelect label="For how long" showLabel value={dlg.days} onChange={(v) => setDlg({ ...dlg, days: v })} items={[["none", "No end date"], ["30", "30 days"], ["90", "90 days"]]} />
          </div>
        )}
      </Dialog>

      <MissedCard misses={misses} onSaved={(l) => setMisses([l, ...misses])} onRemoved={(id) => setMisses(misses.filter((m) => m.id !== id))} setFlash={setFlash} />

      <Card data-testid="suggestions">
        <CardHeader>
          <CardTitle>Suggested thresholds</CardTitle>
          <CardDescription>Worked out from the scores of findings you marked, for the guardrails that use a model. It only ever suggests raising a threshold, because only findings that scored high enough are recorded. Nothing changes until you decide.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {suggestions.map(({ guardrail: g, current, s }) => (
            <div key={g} data-testid={`suggestion-${g}`} className="flex flex-col gap-1">
              <div className="font-medium">{typeLabel(g)} <span className="font-normal text-muted-foreground">(threshold now {current.toFixed(2)})</span></div>
              {s.enough ? <p className="text-sm">{s.text}</p> : <p className="text-sm text-muted-foreground">Needs at least {s.need} findings marked correct and {s.need} marked as false alarms from the model (so far {s.confirmed} and {s.falsePositive}).</p>}
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

function MissedCard({ misses, onSaved, onRemoved, setFlash }: { misses: LabelRow[]; onSaved: (l: LabelRow) => void; onRemoved: (id: string) => void; setFlash: (f: Flash) => void }) {
  const [req, setReq] = useState("");
  const [g, setG] = useState<string>("secrets");
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const save = () => start(async () => {
    setErr(null);
    const r = await reportMissed(req, g, note);
    if (r.ok) {
      onSaved({ id: `local-${req}-${g}`, request_id: req.trim(), guardrail: g, finding: "", source: "", stage: "in", action: "", score: null, verdict: "false_negative", note: note.trim(), created_at: new Date().toISOString() });
      setReq(""); setNote(""); setFlash({ kind: "success", text: r.message ?? "Saved." });
    } else setErr(r.error);
  });
  return (
    <Card data-testid="missed">
      <CardHeader><CardTitle>Report something a guardrail missed</CardTitle><CardDescription>Copy the request id from the Logs page, and choose the guardrail that should have caught it.</CardDescription></CardHeader>
      <CardContent className="flex flex-col gap-4">
        {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
        <div className="grid gap-3 sm:grid-cols-2">
          <TextInput label="Request id" value={req} onChange={setReq} placeholder="req_…" />
          <SimpleSelect label="Which guardrail should have caught it" showLabel value={g} onChange={setG} items={REPORTABLE.map((x) => [x, typeLabel(x)] as const)} />
        </div>
        <TextInput label="Note (optional, no personal data)" value={note} onChange={setNote} maxLength={500} />
        <div><Button onClick={save} disabled={pending || req.trim() === ""}>{pending ? "Saving…" : "Report as missed"}</Button></div>
        {misses.length > 0 && (
          <ul className="flex flex-col gap-1 text-sm" data-testid="missed-list">
            {misses.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-2"><span className="font-mono text-xs break-all">{m.request_id}</span><Badge variant="outline">{typeLabel(m.guardrail)}</Badge>
                {m.note && <span className="text-muted-foreground">{m.note}</span>}
                {!m.id.startsWith("local-") && <Button variant="ghost" size="sm" aria-label={`Remove the report for ${m.request_id}`} onClick={() => start(async () => { const r = await removeLabel(m.id); if (r.ok) onRemoved(m.id); else setErr(r.error); })}>Remove</Button>}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
