"use client";

import { useState, useTransition } from "react";
import { setTrainingCollection } from "@/app/(app)/training-actions";
import { TRAINING_TERMS_POINTS, TRAINING_TERMS_VERSION } from "@/lib/training-terms";
import { Dialog } from "@gateway/ui/components/dialog";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Label } from "@gateway/ui/components/ui/label";
import { Switch } from "@gateway/ui/components/ui/switch";

/** Settings > Training data (Phase 5, F1): the per-project collection switch. Turning it ON needs the data-use note to be accepted. */
export function TrainingSettingsCard({ projectName, collect, acceptedAt, canEdit }: { projectName: string; collect: boolean; acceptedAt: string | null; canEdit: boolean }) {
  const [on, setOn] = useState(collect);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();

  const change = (next: boolean) => {
    setFlash(null);
    if (next) { setErr(null); setOpen(true); return; }
    start(async () => {
      const r = await setTrainingCollection(false, TRAINING_TERMS_VERSION);
      if (r.ok) { setOn(false); setFlash({ kind: "success", text: r.message ?? "Saved." }); } else setFlash({ kind: "danger", text: r.error });
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Training data ({projectName})</CardTitle>
        <CardDescription>
          Copies of requests and answers are saved in the background after masking. Turning this off stops new copies; existing data stays until you delete it.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FlashAlert flash={flash} />
        <div className="flex items-start gap-3">
          <Switch id="training-collect" checked={on} onCheckedChange={change} disabled={!canEdit || pending} aria-label="Collect training data" className="mt-0.5" />
          <div className="flex flex-col gap-1">
            <Label htmlFor="training-collect">Collect training data: <span data-testid="training-state">{on ? "On" : "Off"}</span></Label>
            <p className="text-sm text-muted-foreground">
              {on ? "New successful chat requests of this project are copied for building training datasets." : "Nothing is collected from this project."}
              {on && acceptedAt ? ` Accepted on ${new Date(acceptedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}.` : ""}
              {!canEdit ? " Only owners and admins can change this." : ""}
            </p>
          </div>
        </div>
      </CardContent>
      <Dialog
        isOpen={open}
        onClose={() => setOpen(false)}
        title="Before you turn on training data"
        footer={<>
          <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          <Button disabled={pending} onClick={() => start(async () => {
            const r = await setTrainingCollection(true, TRAINING_TERMS_VERSION);
            if (r.ok) { setOn(true); setOpen(false); setFlash({ kind: "success", text: r.message ?? "Saved." }); } else setErr(r.error);
          })}>I accept, turn on</Button>
        </>}
      >
        <div className="flex flex-col gap-3">
          {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
          <ul className="list-disc space-y-2 pl-5 text-sm">{TRAINING_TERMS_POINTS.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      </Dialog>
    </Card>
  );
}
