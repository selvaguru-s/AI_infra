"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { setTeacherModel } from "@/app/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { TableFrame, TextInput } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Switch } from "@gateway/ui/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { confirmedText, enableProblem, filterTeachers, TERMS_SENTENCE, type TeacherRow } from "@/lib/teacher-models";

/** Which public models customers may pick as the teacher that rewrites weak answers (Phase 5, F6). A model is on only after the operator confirms its provider's terms allow it. */
export function TeacherModelsView({ rows }: { rows: TeacherRow[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [flash, setFlash] = useState<Flash>(null);
  const [q, setQ] = useState("");
  const [on, setOn] = useState<TeacherRow | null>(null); // the model being switched on
  const [checked, setChecked] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const shown = filterTeachers(rows, q);
  const enabledCount = rows.filter((r) => r.enabled).length;

  const turnOff = (r: TeacherRow) => start(async () => {
    const res = await setTeacherModel(r.model, false, false);
    setFlash(res.ok ? { kind: "success", text: res.message ?? "Saved." } : { kind: "danger", text: res.error });
    router.refresh();
  });
  const turnOn = () => on && start(async () => {
    setErr(null);
    const bad = enableProblem(checked);
    if (bad) { setErr(bad); return; }
    const res = await setTeacherModel(on.model, true, true);
    if (res.ok) { setOn(null); setFlash({ kind: "success", text: res.message ?? "Saved." }); router.refresh(); } else setErr(res.error);
  });

  return (
    <section aria-labelledby="teachers-h" className="mx-auto mt-10 flex max-w-7xl flex-col gap-3" data-testid="teacher-models">
      <div>
        <h2 id="teachers-h" className="text-lg font-semibold tracking-tight">Teacher models</h2>
        <p className="max-w-3xl text-sm text-muted-foreground">
          When a customer builds a training dataset they can have weak answers rewritten by a stronger model. Training a model on another model&apos;s answers can be limited by the provider&apos;s terms,
          so nothing is offered until you switch it on and confirm you checked. {enabledCount === 0 ? "No model is on yet, so customers do not see the option." : `${enabledCount} on.`}
        </p>
      </div>
      <FlashAlert flash={flash} />
      <TextInput label="Search models" value={q} onChange={setQ} placeholder="gpt, claude, name…" className="max-w-xs" />
      <TableFrame>
        <Table aria-label="Teacher models">
          <TableHeader><TableRow><TableHead>Offered</TableHead><TableHead>Model</TableHead><TableHead>Terms</TableHead></TableRow></TableHeader>
          <TableBody>
            {shown.length === 0 && <TableRow><TableCell colSpan={3} className="text-muted-foreground">No public chat model matches.</TableCell></TableRow>}
            {shown.slice(0, 60).map((r) => (
              <TableRow key={r.model} data-testid="teacher-row" data-model={r.model} data-enabled={r.enabled}>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <Switch checked={r.enabled} disabled={pending} aria-label={`Offer ${r.model} as a teacher`} onCheckedChange={(v) => { if (v) { setErr(null); setChecked(false); setOn(r); } else turnOff(r); }} />
                    <span className="text-xs">{r.enabled ? "On" : "Off"}</span>
                  </div>
                </TableCell>
                <TableCell><div className="font-medium">{r.display_name}</div><div className="font-mono text-xs text-muted-foreground">{r.model}</div></TableCell>
                <TableCell className="text-sm text-muted-foreground">{r.enabled ? confirmedText(r) : r.terms_confirmed_at ? `${confirmedText(r)} (off now)` : "—"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>
      {shown.length > 60 && <p className="text-sm text-muted-foreground">Showing 60 of {shown.length}. Search to narrow the list.</p>}

      <Dialog isOpen={on !== null} onClose={() => setOn(null)} title={on ? `Offer ${on.model} as a teacher?` : ""}
        footer={<><Button variant="ghost" onClick={() => setOn(null)}>Cancel</Button><Button disabled={pending || !checked} onClick={turnOn}>Switch on</Button></>}>
        {on && (
          <div className="flex flex-col gap-3 text-sm">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <p>Customers will be able to pick this model to rewrite their weak answers. Those answers become training data for the customer&apos;s own model, and the customer pays for each call.</p>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 has-[:checked]:border-foreground">
              <input type="checkbox" className="mt-1" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              <span>{TERMS_SENTENCE}</span>
            </label>
          </div>
        )}
      </Dialog>
    </section>
  );
}
