"use client";

import { useState, useTransition } from "react";
import { saveSecurityJudge } from "@/app/(app)/security-actions";
import { TextInput } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Label } from "@gateway/ui/components/ui/label";
import { Switch } from "@gateway/ui/components/ui/switch";
import { judgeProblem, sameJudge, type JudgeSettings } from "@/lib/security-judge";

/** Phase 4 G18: the second opinion on borderline findings (organization level). Off until an owner or admin switches it on; it costs money, so it has a daily budget. */
export function SecurityJudgeCard({ initial, canEdit }: { initial: JudgeSettings; canEdit: boolean }) {
  const [saved, setSaved] = useState(initial);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [budget, setBudget] = useState(String(initial.budgetUsd));
  const [model, setModel] = useState(initial.model);
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const draft: JudgeSettings = { enabled, budgetUsd: Number(budget), model };
  const dirty = !sameJudge(saved, draft);
  const save = () => start(async () => {
    const problem = judgeProblem(budget, model);
    if (problem) { setFlash({ kind: "danger", text: problem }); return; }
    const r = await saveSecurityJudge(enabled, budget, model);
    if (r.ok) setSaved({ enabled, budgetUsd: Number(budget), model: model.trim() });
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
  });
  return (
    <Card data-testid="judge-card">
      <CardHeader>
        <CardTitle>Second opinion on borderline findings</CardTitle>
        <CardDescription>
          A guardrail that only watches sometimes finds something it is not sure about. With this on, a language model reads just that short piece of text (up to 2,000 characters, never the
          whole request) and says whether it looks like a real finding. Its answer appears next to the finding on the Review findings page. It never refuses or changes anything.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FlashAlert flash={flash} />
        <div className="flex items-start gap-3">
          <Switch id="judge-on" aria-label="Second opinion on borderline findings: on or off" checked={enabled} disabled={!canEdit || pending} className="mt-0.5" onCheckedChange={setEnabled} />
          <div className="flex flex-col gap-1">
            <Label htmlFor="judge-on">Ask a model for a second opinion</Label>
            <p className="text-sm text-muted-foreground">Off by default. It costs money and sends a short piece of the borderline text to the model you choose, through your own key.</p>
          </div>
          <span className="ml-auto text-sm text-muted-foreground" aria-hidden>{enabled ? "On" : "Off"}</span>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <TextInput label="Daily budget (US dollars)" value={budget} onChange={setBudget} inputMode="decimal" disabled={!canEdit || pending} hint="Billed to your credit like any request. When the day's budget is used up it stops until the next day (UTC)." />
          <TextInput label="Model (optional)" value={model} onChange={setModel} disabled={!canEdit || pending} placeholder="gpt-5-mini" hint="A model your organization can call. Empty uses the platform default." />
        </div>
        <p className="text-xs text-muted-foreground">
          What it covers: the prompt injection and harmful-content guardrails, when they are set to “Watch only”, for findings between “worth recording” and “sure enough to refuse”. It reads at most two
          pieces of text per request. A guardrail set to “Refuse the request” does not use it. The model can be wrong, and text it reads may try to talk it into an answer: treat it as a hint for
          your review, not a verdict.
        </p>
        {canEdit ? (
          <div className="flex gap-3">
            <Button onClick={save} disabled={!dirty || pending}>{pending ? "Saving…" : "Save"}</Button>
            {dirty && !pending && <Button variant="ghost" onClick={() => { setEnabled(saved.enabled); setBudget(String(saved.budgetUsd)); setModel(saved.model); setFlash(null); }}>Discard changes</Button>}
          </div>
        ) : <p className="text-sm text-muted-foreground">Only owners and admins can change this.</p>}
      </CardContent>
    </Card>
  );
}
