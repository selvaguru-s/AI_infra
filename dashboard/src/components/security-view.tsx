"use client";

import { useState, useTransition } from "react";
import { ShieldCheck } from "lucide-react";
import { saveSecurityPolicy } from "@/app/(app)/security-actions";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { SimpleSelect } from "@gateway/ui/components/form";
import { Alert, AlertDescription, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Label } from "@gateway/ui/components/ui/label";
import { Checkbox } from "@gateway/ui/components/ui/checkbox";
import { Switch } from "@gateway/ui/components/ui/switch";
import { Textarea } from "@gateway/ui/components/ui/textarea";
import { SecurityRulesCard } from "@/components/security-rules-card";
import { SecurityJudgeCard } from "@/components/security-judge-card";
import { SecuritySchemaCard } from "@/components/security-schema-card";
import type { JudgeSettings } from "@/lib/security-judge";
import type { RuleRow, SchemaState } from "@/lib/security-rules";
import {
  buildPolicy, entryMode, parseToolNames, setToolList, toolListProblem, toolNamesText, whyToolListsDiffer, regionChoices, routingSummary, setNoTraining, toggleRegion, whyRoutingDiffers, FAIL_LABEL, GUARDRAIL_TEXT, guardrailName, isEnforced, MODE_HINT, MODE_LABEL, onModes, samePolicy, setField, setMode, STAGE_LABEL, summary, whyDifferent,
  type CatalogItem, type Fail, type Mode, type Policy, type Stage,
} from "@/lib/security-policy";

/** Phase 4 G3: the Security page. Two cards with the same editor: the organization's baseline, and the current project's own settings. */
export function SecurityView({ judge, knownRegions, catalog, orgName, project, orgPolicy, projectPolicy, effective, orgRules, projectRules, schema, canEditOrg, canEditProject, error }: {
  judge: JudgeSettings; knownRegions: string[]; catalog: CatalogItem[]; orgName: string; project: { name: string } | null; orgPolicy: Policy; projectPolicy: Policy; effective: Policy; orgRules: RuleRow[]; projectRules: RuleRow[]; schema: SchemaState;
  canEditOrg: boolean; canEditProject: boolean; error: string | null;
}) {
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <PageHeader title="Security" description="Choose which checks protect your requests and answers, for the whole organization and for one project. A project can be stricter than the organization, never looser." />
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      <Alert>
        <ShieldCheck aria-hidden />
        <AlertTitle>Start by watching</AlertTitle>
        <AlertDescription>
          Every guardrail below has a working check. Begin with “Watch only” and look at what it finds on the Security events before you choose “Refuse the request”.
          Changes reach the gateway within a minute.
        </AlertDescription>
      </Alert>
      <PolicyCard
        scope="org" title={`Organization baseline: ${orgName}`} description="Applies to every project. Projects can add to it, but cannot switch off or lower anything set here."
        catalog={catalog} knownRegions={knownRegions} saved={orgPolicy} effective={null} canEdit={canEditOrg} />
      <SecurityJudgeCard initial={judge} canEdit={canEditOrg} />
      <SecurityRulesCard scope="org" rows={orgRules} canEdit={canEditOrg} />
      {project ? (
        <>
        <PolicyCard
          scope="project" title={`This project: ${project.name}`} description="Extra settings for this project only. What actually applies is the stricter of this and the organization baseline."
          catalog={catalog} knownRegions={knownRegions} saved={projectPolicy} effective={effective} canEdit={canEditProject} />
          <SecurityRulesCard scope="project" rows={projectRules} canEdit={canEditProject} />
          <SecuritySchemaCard key={project.name} initial={schema} canEdit={canEditProject} />
        </>
      ) : (
        <Card><CardHeader><CardTitle>This project</CardTitle><CardDescription>Select a project (top bar) to set rules for just that project.</CardDescription></CardHeader></Card>
      )}
    </div>
  );
}

function PolicyCard({ scope, title, description, catalog, knownRegions, saved, effective, canEdit }: {
  scope: "org" | "project"; title: string; description: string; catalog: CatalogItem[]; knownRegions: string[]; saved: Policy; effective: Policy | null; canEdit: boolean;
}) {
  const [base, setBase] = useState(saved); // what is stored now (moves forward after a successful save)
  const [draft, setDraft] = useState(saved);
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const dirty = !samePolicy(base, draft);
  const [rev, setRev] = useState(0); // bumps when the draft is reset from outside, so the tool list boxes show the restored text
  const listProblem = toolListProblem(draft);
  const tag = scope === "org" ? "org" : "project";
  const save = () => start(async () => {
    const r = await saveSecurityPolicy(scope, buildPolicy(draft));
    if (r.ok) setBase(draft);
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
  });
  return (
    <Card data-testid={`policy-${tag}`}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
        <p className="text-sm text-muted-foreground" data-testid={`summary-${tag}`}>{summary(base)}{routingSummary(base) ? ` Requests go to: ${routingSummary(base)}.` : ""}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FlashAlert flash={flash} />
        <ul className="flex flex-col divide-y">
          {catalog.map((item) => (
            <GuardrailRow key={item.id} item={item} tag={tag} draft={draft} onChange={setDraft} disabled={!canEdit || pending}
              why={effective ? whyDifferent(item.id, draft, effective) : null} toolWhy={effective ? whyToolListsDiffer(draft, effective) : null} rev={rev} />
          ))}
        </ul>
        <div className="flex items-start gap-3 border-t pt-4">
          <Switch id={`hold-${tag}`} aria-label="Check streamed answers before showing them" checked={draft.holdBack} disabled={!canEdit || pending}
            onCheckedChange={(v) => setDraft({ ...draft, holdBack: v })} className="mt-0.5" />
          <div className="flex flex-col gap-1">
            <Label htmlFor={`hold-${tag}`}>Check streamed answers before showing them</Label>
            <p className="text-sm text-muted-foreground">
              Holds a streamed answer back until the text so far has been checked, so what a guardrail set to “Refuse the request” would refuse is never shown: the answer is stopped with a clear message instead. The first words appear a fraction of a second late (about 0.1 s in our test); the rest of the answer is not slowed down. It covers the checks that run on patterns (secrets, personal data patterns, harmful-content phrases, dangerous tool calls, system prompt leaks, links to unknown sites). The name and toxicity models and the “Hide the match” setting still only watch a streamed answer. Only the first 128 KB of an answer are held.
            </p>
          </div>
          <span className="ml-auto text-sm text-muted-foreground" aria-hidden>{draft.holdBack ? "On" : "Off"}</span>
        </div>
        <RoutingSection tag={tag} draft={draft} onChange={setDraft} disabled={!canEdit || pending} knownRegions={knownRegions} why={effective ? whyRoutingDiffers(draft, effective) : null} />
        {!canEdit && <p className="text-sm text-muted-foreground">Only owners and admins can change this.</p>}
      </CardContent>
      <CardFooter className="gap-3">
        <Button onClick={save} disabled={!canEdit || !dirty || pending || !!listProblem}>{pending ? "Saving…" : "Save"}</Button>
        {dirty && !pending && <Button variant="ghost" onClick={() => { setDraft(base); setFlash(null); setRev((n) => n + 1); }}>Discard changes</Button>}
        {listProblem && <p className="text-sm text-destructive" role="alert" data-testid={`tool-problem-${tag}`}>{listProblem}</p>}
      </CardFooter>
    </Card>
  );
}

function GuardrailRow({ item, tag, draft, onChange, disabled, why, toolWhy, rev }: {
  item: CatalogItem; tag: string; draft: Policy; onChange: (p: Policy) => void; disabled: boolean; why: string | null; toolWhy: string | null; rev: number;
}) {
  const name = guardrailName(item.id);
  const mode = entryMode(draft, item.id);
  const on = mode !== "off";
  const modes = onModes(item);
  const entry = draft.guardrails[item.id];
  const stages = item.stages.filter((s): s is Stage => s === "in" || s === "out" || s === "both");
  const inline = mode === "mask" || mode === "block";
  return (
    <li className="flex flex-col gap-3 py-4 first:pt-0" data-testid={`guardrail-${item.id}`}>
      <div className="flex items-start gap-3">
        <Switch id={`g-${tag}-${item.id}`} aria-label={`${name}: on or off`} checked={on} disabled={disabled} className="mt-0.5"
          onCheckedChange={(v) => onChange(setMode(draft, item.id, v ? (entry && entry.mode !== "off" ? entry.mode : modes[0]) : "off"))} />
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor={`g-${tag}-${item.id}`} className="font-medium">{name}</Label>
            {!isEnforced(item.id) && <Badge variant="outline">Not active yet</Badge>}
          </div>
          <p className="text-sm text-muted-foreground">{GUARDRAIL_TEXT[item.id]?.what ?? "A check the gateway can run."}</p>
          {why && <p className="text-sm" data-testid={`why-${item.id}`}>{why}</p>}
          {on && GUARDRAIL_TEXT[item.id]?.note && <p className="text-xs text-muted-foreground" data-testid={`note-${item.id}`}>{GUARDRAIL_TEXT[item.id].note}</p>}
        </div>
        <span className="ml-auto text-sm text-muted-foreground" aria-hidden>{on ? "On" : "Off"}</span>
      </div>
      {on && (
        <div className="grid gap-3 pl-0 sm:grid-cols-3 sm:pl-12">
          <div className="flex flex-col gap-1">
            <SimpleSelect label={`${name}: what to do`} showLabel value={mode} onChange={(v) => onChange(setMode(draft, item.id, v as Mode))} disabled={disabled}
              items={modes.map((m) => [m, MODE_LABEL[m]] as const)} />
            <p className="text-xs text-muted-foreground">{MODE_HINT[mode]}</p>
          </div>
          {stages.length > 1 && (
            <SimpleSelect label={`${name}: where to look`} showLabel value={entry?.stage ?? item.default_stage} disabled={disabled}
              onChange={(v) => onChange(setField(draft, item.id, "stage", v as Stage))} items={stages.map((s) => [s, STAGE_LABEL[s]] as const)} />
          )}
          {inline && (
            <SimpleSelect label={`${name}: if the check cannot run`} showLabel value={entry?.fail ?? "open"} disabled={disabled}
              onChange={(v) => onChange(setField(draft, item.id, "fail", v as Fail))} items={(["open", "closed"] as const).map((f) => [f, FAIL_LABEL[f]] as const)} />
          )}
        </div>
      )}
      {on && item.id === "tool_abuse" && (
        <div className="grid gap-3 sm:grid-cols-2 sm:pl-12" data-testid={`tool-lists-${tag}`}>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`tl-deny-${tag}-${rev}`}>Tools to refuse by name</Label>
            <Textarea id={`tl-deny-${tag}-${rev}`} key={`deny-${rev}`} rows={3} disabled={disabled} defaultValue={toolNamesText(entry?.deny)} placeholder={"send_email\ndelete_account"}
              onChange={(e) => onChange(setToolList(draft, "deny", parseToolNames(e.target.value)))} />
            <p className="text-xs text-muted-foreground">One name per line. A call to any of these is a finding, whatever its arguments.</p>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`tl-allow-${tag}-${rev}`}>Only these tools are allowed (optional)</Label>
            <Textarea id={`tl-allow-${tag}-${rev}`} key={`allow-${rev}`} rows={3} disabled={disabled} defaultValue={toolNamesText(entry?.allow)} placeholder={"search\nread_file"}
              onChange={(e) => onChange(setToolList(draft, "allow", parseToolNames(e.target.value)))} />
            <p className="text-xs text-muted-foreground">Leave empty to allow any tool. When you list names, a call to any other tool is a finding. Names must match exactly. A project can only narrow your organization&apos;s list.</p>
          </div>
          {toolWhy && <p className="text-sm sm:col-span-2" data-testid={`why-tool-lists-${tag}`}>{toolWhy}</p>}
        </div>
      )}
    </li>
  );
}

/** Phase 4 G14: where requests may be sent. Two settings the database merges so a project is never looser than the organization. */
function RoutingSection({ tag, draft, onChange, disabled, knownRegions, why }: {
  tag: string; draft: Policy; onChange: (p: Policy) => void; disabled: boolean; knownRegions: string[]; why: string | null;
}) {
  const regions = draft.routing?.regions ?? [];
  const choices = regionChoices(knownRegions, regions);
  return (
    <div className="flex flex-col gap-4 border-t pt-4" data-testid={`routing-${tag}`}>
      <div className="flex flex-col gap-1">
        <h3 className="font-medium">Where requests may be sent</h3>
        <p className="text-sm text-muted-foreground">
          A model can be offered by several providers. These settings leave out the providers you do not want, for every model, including the fallbacks. If nothing is left for a model,
          the request is refused with a clear error instead of going somewhere you did not choose. They go by what our catalog says about each provider, which we keep up to date but you
          should confirm for anything your contracts depend on.
        </p>
        {why && <p className="text-sm" data-testid={`why-routing-${tag}`}>{why}</p>}
      </div>
      <div className="flex items-start gap-3">
        <Switch id={`rt-train-${tag}`} aria-label="Never use a provider that may train on your data" checked={draft.routing?.noTraining ?? false} disabled={disabled} className="mt-0.5"
          onCheckedChange={(v) => onChange(setNoTraining(draft, v))} />
        <div className="flex flex-col gap-1">
          <Label htmlFor={`rt-train-${tag}`}>Never use a provider that may train on your data</Label>
          <p className="text-sm text-muted-foreground">Skips every route our catalog marks as training on customer data.</p>
        </div>
        <span className="ml-auto text-sm text-muted-foreground" aria-hidden>{draft.routing?.noTraining ? "On" : "Off"}</span>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium">Only use these regions <span className="font-normal text-muted-foreground">(none ticked = any region)</span></legend>
        {choices.length === 0 ? <p className="text-sm text-muted-foreground">The catalog has no regions to choose from yet.</p> : (
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            {choices.map((r) => (
              <div key={r} className="flex items-center gap-2">
                <Checkbox id={`rt-${tag}-${r}`} checked={regions.includes(r)} disabled={disabled} aria-label={`Region ${r}`} onCheckedChange={(v) => onChange(toggleRegion(draft, r, v === true))} />
                <Label htmlFor={`rt-${tag}-${r}`} className="font-normal">{r}</Label>
              </div>
            ))}
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          “global” means the provider may process requests anywhere. Most models are offered as “global” today, so ticking only another region can leave a model with no route.
          Your own trained models run on our own machines and are not held to a region.
        </p>
      </fieldset>
    </div>
  );
}
