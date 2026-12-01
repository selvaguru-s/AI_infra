"use client";

import { useState, useTransition } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { deleteSecurityRule, saveSecurityRule } from "@/app/(app)/security-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { SimpleSelect, TextAreaInput, TextInput } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Switch } from "@gateway/ui/components/ui/switch";
import {
  EMPTY_RULE, parseRule, RULE_ACTION_HINT, RULE_ACTION_LABEL, RULE_STAGE_LABEL, ruleProblem, toInput, wordsPreview,
  type Rule, type RuleAction, type RuleInput, type RuleRow, type RuleStage,
} from "@/lib/security-rules";

/** Phase 4 G13a: topic and keyword rules of the organization (scope "org") or of the current project (scope "project"). Writes go through database functions. */
export function SecurityRulesCard({ scope, rows, canEdit }: { scope: "org" | "project"; rows: RuleRow[]; canEdit: boolean }) {
  const rules = rows.map(parseRule).filter((r): r is Rule => r !== null);
  const tag = scope;
  const [flash, setFlash] = useState<Flash>(null);
  const [dlg, setDlg] = useState<{ id: string | null; input: RuleInput } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [del, setDel] = useState<Rule | null>(null);
  const [pending, start] = useTransition();
  const set = (patch: Partial<RuleInput>) => dlg && setDlg({ ...dlg, input: { ...dlg.input, ...patch } });
  const open = (id: string | null, input: RuleInput) => { setErr(null); setDlg({ id, input }); };
  const save = () => dlg && start(async () => {
    const problem = ruleProblem(dlg.input);
    if (problem) { setErr(problem); return; }
    const r = await saveSecurityRule(scope, dlg.id, dlg.input);
    if (r.ok) { setDlg(null); setFlash({ kind: "success", text: r.message ?? "Saved." }); } else setErr(r.error);
  });
  const toggle = (rule: Rule, enabled: boolean) => start(async () => {
    const r = await saveSecurityRule(scope, rule.id, { ...toInput(rule), enabled });
    setFlash(r.ok ? { kind: "success", text: enabled ? "Rule switched on." : "Rule switched off." } : { kind: "danger", text: r.error });
  });
  return (
    <Card data-testid={`rules-${tag}`}>
      <CardHeader>
        <CardTitle>{scope === "org" ? "Topic and keyword rules for the organization" : "Topic and keyword rules for this project"}</CardTitle>
        <CardDescription>
          Words and phrases you do not want asked or answered, such as a competitor, a topic your product does not cover, or a promise your team does not make.
          {scope === "org" ? " They apply to every project." : " They add to the organization's rules and cannot remove them."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FlashAlert flash={flash} />
        {rules.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid={`rules-empty-${tag}`}>No rules yet.</p>
        ) : (
          <ul className="flex flex-col divide-y">
            {rules.map((rule) => (
              <li key={rule.id} className="flex flex-wrap items-center gap-3 py-3 first:pt-0" data-testid={`rule-${rule.id}`}>
                <Switch aria-label={`${rule.name}: on or off`} checked={rule.enabled} disabled={!canEdit || pending} onCheckedChange={(v) => toggle(rule, v)} />
                <span className="w-8 text-sm text-muted-foreground" aria-hidden>{rule.enabled ? "On" : "Off"}</span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-medium">{rule.name}</span>
                  <span className="text-sm text-muted-foreground break-words">{wordsPreview(rule.words)}</span>
                </div>
                <Badge variant="outline">{RULE_STAGE_LABEL[rule.stage]}</Badge>
                <Badge variant="outline">{RULE_ACTION_LABEL[rule.action]}</Badge>
                {canEdit && (
                  <div className="flex gap-1">
                    <Button variant="ghost" size="icon" aria-label={`Edit rule ${rule.name}`} disabled={pending} onClick={() => open(rule.id, toInput(rule))}><Pencil aria-hidden /></Button>
                    <Button variant="ghost" size="icon" aria-label={`Delete rule ${rule.name}`} disabled={pending} onClick={() => { setErr(null); setDel(rule); }}><Trash2 aria-hidden /></Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">
          A rule finds the words you list, whole words only and ignoring capitals. It does not understand the topic: someone who says “digital coins” gets past a rule about “crypto”
          unless that phrase is in the list. It looks at the newest message and at non-streamed answers; a streamed answer is only watched, unless “Check streamed answers
          before showing them” is on and the rule refuses.
        </p>
        {canEdit ? (
          <div><Button variant="outline" onClick={() => open(null, EMPTY_RULE)} disabled={pending}><Plus aria-hidden /> Add a rule</Button></div>
        ) : (
          <p className="text-sm text-muted-foreground">Only owners and admins can change this.</p>
        )}
      </CardContent>

      <Dialog isOpen={dlg !== null} onClose={() => setDlg(null)} title={dlg?.id ? "Edit rule" : "New rule"}
        footer={<><Button variant="ghost" onClick={() => setDlg(null)}>Cancel</Button><Button disabled={pending} onClick={save}>{pending ? "Saving…" : "Save rule"}</Button></>}>
        {dlg && (
          <div className="flex flex-col gap-4">
            {err && <FlashAlert flash={{ kind: "danger", text: err }} />}
            <TextInput label="Name" value={dlg.input.name} onChange={(v) => set({ name: v })} placeholder="No crypto talk" hint="Shown to your team and in the error a person gets, so keep it plain." />
            <TextAreaInput label="Words or phrases (one per line, or separated by commas)" value={dlg.input.words} onChange={(v) => set({ words: v })} rows={4} placeholder={"bitcoin\ncrypto currency"} />
            <SimpleSelect label="Where to look" showLabel value={dlg.input.stage} onChange={(v) => set({ stage: v as RuleStage, action: v !== "out" && dlg.input.action === "replace" ? "flag" : dlg.input.action })}
              items={(["both", "in", "out"] as const).map((s) => [s, RULE_STAGE_LABEL[s]] as const)} />
            <div className="flex flex-col gap-1">
              <SimpleSelect label="What to do" showLabel value={dlg.input.action} onChange={(v) => set({ action: v as RuleAction, stage: v === "replace" ? "out" : dlg.input.stage })}
                items={(["flag", "block", "replace"] as const).map((a) => [a, RULE_ACTION_LABEL[a]] as const)} />
              <p className="text-xs text-muted-foreground">{RULE_ACTION_HINT[dlg.input.action]}</p>
            </div>
            {dlg.input.action === "replace" && (
              <TextAreaInput label="Answer with this sentence instead" value={dlg.input.reply} onChange={(v) => set({ reply: v })} rows={3} placeholder="Please ask our sales team about prices." />
            )}
          </div>
        )}
      </Dialog>

      <Dialog isOpen={del !== null} onClose={() => setDel(null)} title="Delete this rule?"
        footer={<><Button variant="ghost" onClick={() => setDel(null)}>Cancel</Button>
          <Button variant="destructive" disabled={pending} onClick={() => del && start(async () => {
            const r = await deleteSecurityRule(del.id);
            if (r.ok) { setDel(null); setFlash({ kind: "success", text: r.message ?? "Deleted." }); } else setErr(r.error);
          })}>Delete rule</Button></>}>
        {del && <div className="flex flex-col gap-3">{err && <FlashAlert flash={{ kind: "danger", text: err }} />}<p className="text-sm">“{del.name}” stops applying right away (gateways pick that up within a minute).</p></div>}
      </Dialog>
    </Card>
  );
}
