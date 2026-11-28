"use client";

import { useState, useTransition } from "react";
import { Split } from "lucide-react";
import { RoutingDetail } from "@/components/routing-detail";
import { parseRouting } from "@/lib/routing-math";
import { deleteModelRule, explainModel, saveModelRule, toggleModelRule, type Explanation, type ModelRuleInput } from "@/app/(app)/selection-actions";
import type { AgentRow, KeyOption } from "@/components/agents-view";
import { Dialog } from "@gateway/ui/components/dialog";
import { EmptyState } from "@/components/empty-state";
import { SimpleSelect, SwitchField, TextAreaInput, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Switch } from "@gateway/ui/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { UseInCode } from "@/components/use-in-code";

export type ModelRuleRow = {
  id: string; scope: "org" | "project" | "agent" | "key"; scope_id: string | null; pattern: string; action: "model" | "default" | "auto";
  target: string | null; goal: string | null; priority: number; enabled: boolean; note: string | null; split_pct?: number | null;
};

const SCOPES = [["org", "The whole organization"], ["project", "One project"], ["agent", "One agent"], ["key", "One API key"]] as const;
const ACTIONS = [["model", "Use a specific model"], ["default", "Use the default model"]] as const; // "auto" arrives with the auto router (3.13)
const empty = (projectId: string): ModelRuleInput => ({ scope: "project", scopeId: projectId, pattern: "", action: "model", target: "", goal: "balanced", priority: 100, enabled: true, note: "", splitPct: "" });

export function RulesView({ rules, agents, keys, models, projects, project, hits, canManage }: {
  rules: ModelRuleRow[]; agents: AgentRow[]; keys: KeyOption[]; models: string[]; projects: { id: string; name: string }[];
  project: { id: string; name: string } | null; hits: Record<string, number>; canManage: boolean;
}) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [dlg, setDlg] = useState<{ id: string | null; input: ModelRuleInput } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const set = (patch: Partial<ModelRuleInput>) => dlg && setDlg({ ...dlg, input: { ...dlg.input, ...patch } });
  const modelItems = models.map((m) => [m, m] as const);

  const scopeName = (r: Pick<ModelRuleRow, "scope" | "scope_id">) => {
    if (r.scope === "org") return "Whole organization";
    if (r.scope === "project") return `Project ${projects.find((p) => p.id === r.scope_id)?.name ?? "(other)"}`;
    if (r.scope === "agent") return `Agent ${agents.find((a) => a.id === r.scope_id)?.name ?? "(deleted)"}`;
    const k = keys.find((x) => x.id === r.scope_id);
    return k ? `API key ${k.name}` : "One API key";
  };
  const thenText = (r: ModelRuleRow) => (r.action === "model" ? r.target : r.action === "default" ? "the default model" : `automatic (goal ${r.goal ?? "balanced"})`);
  const run = (fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>) =>
    start(async () => {
      const r = await fn();
      setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error });
    });
  const scopeObjects = (scope: ModelRuleInput["scope"]): (readonly [string, string])[] =>
    scope === "project" ? projects.map((p) => [p.id, p.name] as const)
      : scope === "agent" ? agents.map((a) => [a.id, a.name] as const)
        : scope === "key" ? keys.map((k) => [k.id, `${k.name} (${k.prefix}…)`] as const) : [];

  function save() {
    if (!dlg) return;
    start(async () => {
      const r = await saveModelRule(dlg.id, { ...dlg.input, priority: Number(dlg.input.priority) });
      if (!r.ok) { setErr(r.error); return; }
      setDlg(null);
      setFlash({ kind: "success", text: r.message ?? "Saved." });
    });
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader
        title="Model rules"
        description="Swap the model your code asks for, without changing code. The most specific rule wins: API key, then agent, then project, then organization; inside one level, lower priority numbers run first."
        actions={canManage ? <Button onClick={() => { setErr(null); setDlg({ id: null, input: empty(project?.id ?? "") }); }}>New rule</Button> : undefined}
      />
      <FlashAlert flash={flash} />
      <p className="text-sm text-muted-foreground" data-testid="rules-no-code">No code change is needed for a rule: it applies when your code asks for the model named in the rule. To change which model an app uses, edit or add a rule here.</p>
      <WhyThisModel keys={keys} project={project} />
      <TableFrame>
        <Table aria-label="Model rules">
          <TableHeader>
            <TableRow>
              <TableHead>Applies to</TableHead><TableHead>When code asks for</TableHead><TableHead>Then</TableHead><TableHead className="text-right">Priority</TableHead>
              <TableHead className="text-right">Used (30 days)</TableHead><TableHead>On</TableHead><TableHead><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rules.length === 0 && <TableRow><TableCell colSpan={7}><EmptyState icon={Split} title="No rules" hint="Example: when code asks for gpt-4o*, use gpt-5-mini." /></TableCell></TableRow>}
            {rules.map((r) => (
              <TableRow key={r.id} data-testid="rule-row" data-pattern={r.pattern}>
                <TableCell>{scopeName(r)}{r.note && <div className="text-xs text-muted-foreground">{r.note}</div>}</TableCell>
                <TableCell><code>{r.pattern}</code></TableCell>
                <TableCell>{thenText(r)}{r.split_pct && r.split_pct < 100 && <> <span data-testid="rule-split"><Tone tone="neutral">{r.split_pct}% of requests</Tone></span></>}</TableCell>
                <TableCell className="text-right font-mono">{r.priority}</TableCell>
                <TableCell className="text-right font-mono" data-testid="rule-hits">{hits[r.id] ?? 0}</TableCell>
                <TableCell><Switch checked={r.enabled} disabled={!canManage || pending} onCheckedChange={(v) => run(() => toggleModelRule(r.id, v))} aria-label={`Rule ${r.pattern} on`} /></TableCell>
                <TableCell>
                  {canManage && (
                    <div className="flex justify-end gap-1">
                      <Button size="sm" variant="outline" aria-label={`Edit rule ${r.pattern}`} onClick={() => {
                        setErr(null);
                        setDlg({ id: r.id, input: { scope: r.scope, scopeId: r.scope_id ?? "", pattern: r.pattern, action: r.action === "auto" ? "default" : r.action, target: r.target ?? "", goal: r.goal ?? "balanced", priority: r.priority, enabled: r.enabled, note: r.note ?? "", splitPct: r.split_pct && r.split_pct < 100 ? String(r.split_pct) : "" } });
                      }}>Edit</Button>
                      <Button size="sm" variant="outline" className="text-[color:var(--destructive-text)]" disabled={pending} aria-label={`Delete rule ${r.pattern}`} onClick={() => run(() => deleteModelRule(r.id))}>Delete</Button>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>

      <Dialog
        isOpen={dlg !== null}
        onClose={() => setDlg(null)}
        title={dlg?.id ? "Edit rule" : "New rule"}
        footer={<><Button variant="outline" onClick={() => setDlg(null)}>Cancel</Button><Button onClick={save} disabled={pending}>{dlg?.id ? "Save" : "Create rule"}</Button></>}
      >
        {dlg && (
          <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
            <SimpleSelect label="Applies to" value={dlg.input.scope} onChange={(v) => set({ scope: v as ModelRuleInput["scope"], scopeId: v === "project" ? project?.id ?? "" : "" })} items={SCOPES} showLabel />
            {dlg.input.scope !== "org" && (
              <SimpleSelect label={dlg.input.scope === "project" ? "Project" : dlg.input.scope === "agent" ? "Agent" : "API key"} value={dlg.input.scopeId}
                onChange={(v) => set({ scopeId: v })} items={[["", "Choose…"], ...scopeObjects(dlg.input.scope)]} showLabel />
            )}
            <TextInput label="When code asks for" value={dlg.input.pattern} onChange={(v) => set({ pattern: v })} placeholder="gpt-4o*" hint="A model name. * matches anything, e.g. gpt-5* or *-mini." />
            <SimpleSelect label="Then" value={dlg.input.action} onChange={(v) => set({ action: v as ModelRuleInput["action"] })} items={ACTIONS} showLabel />
            {dlg.input.action === "model" && <SimpleSelect label="Model to use" value={dlg.input.target} onChange={(v) => set({ target: v })} items={[["", "Choose a model"], ...modelItems]} showLabel />}
            {dlg.input.action === "model" && (
              <TextInput label="Share of requests (%)" value={dlg.input.splitPct ?? ""} onChange={(v) => set({ splitPct: v.replace(/\D/g, "") })} inputMode="numeric" placeholder="100" className="max-w-40"
                hint="Empty or 100: every matching request. A smaller number, like 10, is a canary: only that share uses the model, the rest carry on as before. Judge it with a quality monitor filtered on the tag experiment=canary." />
            )}
            <TextInput label="Priority" value={String(dlg.input.priority)} onChange={(v) => set({ priority: Number(v.replace(/\D/g, "") || 0) })} inputMode="numeric" className="max-w-40" hint="Lower runs first." />
            <TextInput label="Note (optional)" value={dlg.input.note} onChange={(v) => set({ note: v })} maxLength={500} />
            <SwitchField label="Rule is on" checked={dlg.input.enabled} onChange={(v) => set({ enabled: v })} />
            {err && <p role="alert" className="text-sm text-[color:var(--destructive-text)]">{err}</p>}
            <button type="submit" hidden />
          </form>
        )}
      </Dialog>
    </div>
  );
}

/** "Why this model?": the gateway's own dry run, so the answer matches what a real request would get. */
function WhyThisModel({ keys, project }: { keys: KeyOption[]; project: { id: string; name: string } | null }) {
  const [model, setModel] = useState("gpt-4o");
  const [keyId, setKeyId] = useState("");
  const [agent, setAgent] = useState("");
  const [prompt, setPrompt] = useState("");
  const [goal, setGoal] = useState("");
  const [result, setResult] = useState<Explanation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Why this model?</CardTitle>
        <CardDescription>See exactly how a request {project ? `in ${project.name}` : ""} would be routed. Nothing is sent to a model.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
          e.preventDefault();
          start(async () => {
            const r = await explainModel(model, keyId, agent, prompt, goal);
            if (r.ok) { setResult(r.result); setError(null); } else { setResult(null); setError(r.error); }
          });
        }}>
          <TextInput label="Model in the request" value={model} onChange={setModel} className="w-56" />
          <SimpleSelect label="API key" value={keyId} onChange={setKeyId} items={[["", "Any key (project only)"], ...keys.map((k) => [k.id, `${k.name} (${k.prefix}…)`] as const)]} showLabel className="w-60" />
          <TextInput label="X-Agent header (optional)" value={agent} onChange={setAgent} className="w-48" />
          <SimpleSelect label="x-gateway-goal (auto)" value={goal} onChange={setGoal} items={[["", "None"], ["cost", "cost"], ["balanced", "balanced"], ["quality", "quality"], ["speed", "speed"]]} showLabel className="w-44" />
          <TextAreaInput label="Sample prompt (for “auto”: the router scores every model for it)" value={prompt} onChange={setPrompt} rows={2} maxLength={4000} className="w-full sm:w-[28rem]" />
          <Button type="submit" disabled={pending || !model.trim()}>Explain</Button>
        </form>
        {error && <p role="alert" className="text-sm text-[color:var(--destructive-text)]">{error}</p>}
        {result && (
          <div className="flex flex-col gap-2" data-testid="explanation">
            {result.error ? (
              <p><Tone tone="bad">{result.error.status}</Tone> <span data-testid="explain-error">{result.error.message}</span></p>
            ) : (
              <p>
                Routed to <code className="font-semibold" data-testid="explain-model">{result.decision.model || "(chosen automatically)"}</code>
                {" · "}mode <code>{result.decision.mode}</code>{" · "}reason <span data-testid="explain-reason">{result.decision.reason}</span>
                {result.decision.fallbacks?.length ? <> · backups {result.decision.fallbacks.join(", ")}</> : null}
              </p>
            )}
            <ol className="list-decimal pl-5 text-sm">
              {result.decision.steps.map((s, i) => <li key={i}><span className="font-medium capitalize">{s.step}</span>: {s.result}</li>)}
            </ol>
            {parseRouting(result.routing) && <RoutingDetail d={parseRouting(result.routing)!} label="Candidates for the sample prompt" />}
            {result.decision.mode === "auto" && !result.routing && !result.error && <p className="text-sm text-muted-foreground">Add a sample prompt to see how the router scores each model for it.</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
