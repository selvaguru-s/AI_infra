"use client";

import { useState, useTransition } from "react";
import { Bot } from "lucide-react";
import { deleteAgent, saveAgent, type AgentInput } from "@/app/(app)/selection-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { EmptyState } from "@/components/empty-state";
import { SimpleSelect, SwitchField, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { MultiPick } from "@/components/multi-pick";
import { UseInCode } from "@/components/use-in-code";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { CHECKS, cascadeFromJson, describeCascade, emptyCascade, type CascadeForm } from "@/lib/agent-cascade";
import { describeLimits, emptyLimits, limitsFromJson, type Limits } from "@/lib/agent-limits";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { ReadinessCard } from "@/components/readiness-card";
import type { Step } from "@/lib/readiness";

export type AgentRow = {
  id: string; name: string; description: string | null; project_id: string | null; mode: "default" | "specific" | "auto";
  fixed_model: string | null; goal: string; fallbacks: string[]; locked: boolean; limits?: unknown; cascade?: unknown;
};
export type KeyOption = { id: string; name: string; prefix: string; profile_id: string | null };

const MODES = [["specific", "A specific model"], ["auto", "Automatic: the best model for each request"], ["default", "The default model"]] as const;
export const GOALS = [["balanced", "Balanced: quality first, cost and speed matter"], ["cost", "Cost: the cheapest model that is good enough"], ["quality", "Quality: the best model, cost matters little"], ["speed", "Speed: quick answers"]] as const;

export function describeAgent(a: Pick<AgentRow, "mode" | "fixed_model" | "goal">): string {
  if (a.mode === "specific") return a.fixed_model ?? "";
  if (a.mode === "auto") return `Automatic (goal: ${a.goal})`;
  return "The default model";
}

const empty = (): AgentInput => ({ name: "", description: "", projectOnly: false, mode: "specific", fixedModel: "", goal: "balanced", locked: false, fallbacks: [], keyIds: [], limits: emptyLimits(), cascade: emptyCascade() });

export function AgentsView({ agents, models, keys, projects, project, canManage, readiness }: {
  readiness?: Step[];
  agents: AgentRow[]; models: string[]; keys: KeyOption[]; projects: { id: string; name: string }[]; project: { id: string; name: string } | null; canManage: boolean;
}) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [dlg, setDlg] = useState<{ id: string | null; input: AgentInput } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<AgentRow | null>(null);
  const [codeFor, setCodeFor] = useState<AgentRow | null>(null);
  const set = (patch: Partial<AgentInput>) => dlg && setDlg({ ...dlg, input: { ...dlg.input, ...patch } });
  const setLimit = (patch: Partial<Limits>) => dlg && setDlg({ ...dlg, input: { ...dlg.input, limits: { ...dlg.input.limits, ...patch } } });
  const setCascade = (patch: Partial<CascadeForm>) => dlg && setDlg({ ...dlg, input: { ...dlg.input, cascade: { ...dlg.input.cascade, ...patch } } });
  const keysOf = (id: string) => keys.filter((k) => k.profile_id === id);
  const modelItems = models.map((m) => [m, m] as const);

  function open(a: AgentRow | null) {
    setErr(null);
    setDlg(a ? {
      id: a.id,
      input: { name: a.name, description: a.description ?? "", projectOnly: !!a.project_id, mode: a.mode, fixedModel: a.fixed_model ?? "",
        goal: (a.goal as AgentInput["goal"]) ?? "balanced", locked: a.locked, fallbacks: a.fallbacks ?? [], keyIds: keysOf(a.id).map((k) => k.id), limits: limitsFromJson(a.limits), cascade: cascadeFromJson(a.cascade) },
    } : { id: null, input: empty() });
  }

  function save() {
    if (!dlg) return;
    start(async () => {
      const r = await saveAgent(dlg.id, dlg.input);
      if (!r.ok) { setErr(r.error); return; }
      setDlg(null);
      setFlash({ kind: "success", text: r.message ?? "Saved." });
    });
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader
        title="Agents"
        description="An agent names a job in your app, like “support-bot”, and decides which model does it. Attach it to an API key, or send X-Agent: name, or use model “@name”."
        actions={canManage ? <Button onClick={() => open(null)}>New agent</Button> : undefined}
      />
      <FlashAlert flash={flash} />
      <ReadinessCard steps={readiness} page="agents" />
      <TableFrame>
        <Table aria-label="Agents">
          <TableHeader>
            <TableRow>
              <TableHead>Agent</TableHead><TableHead>Uses</TableHead><TableHead>Locked</TableHead><TableHead>Backup models</TableHead>
              <TableHead>Where</TableHead>{canManage && <TableHead>API keys{project ? ` (${project.name})` : ""}</TableHead>}<TableHead><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {agents.length === 0 && (
              <TableRow><TableCell colSpan={7}><EmptyState icon={Bot} title="No agents yet" hint="Create one to choose (and later change) the model for a part of your app without changing code." /></TableCell></TableRow>
            )}
            {agents.map((a) => (
              <TableRow key={a.id} data-testid="agent-row" data-agent={a.name}>
                <TableCell className="font-medium"><code>{a.name}</code>{a.description && <div className="text-xs font-normal text-muted-foreground">{a.description}</div>}</TableCell>
                <TableCell>
                  {describeAgent(a)}
                  {a.mode === "auto" && describeLimits(limitsFromJson(a.limits)) && <div className="text-xs text-muted-foreground" data-testid="agent-limits">{describeLimits(limitsFromJson(a.limits))}</div>}
                  {describeCascade(cascadeFromJson(a.cascade)) && <div className="text-xs text-muted-foreground" data-testid="agent-cascade">{describeCascade(cascadeFromJson(a.cascade))}</div>}
                </TableCell>
                <TableCell>{a.locked ? <Tone tone="warn">Locked</Tone> : <span className="text-muted-foreground">No</span>}</TableCell>
                <TableCell>{a.fallbacks?.length ? a.fallbacks.join(", ") : <span className="text-muted-foreground">None</span>}</TableCell>
                <TableCell>{a.project_id ? projects.find((p) => p.id === a.project_id)?.name ?? "One project" : "Whole organization"}</TableCell>
                {canManage && <TableCell>{keysOf(a.id).map((k) => k.name).join(", ") || <span className="text-muted-foreground">None</span>}</TableCell>}
                <TableCell>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="outline" onClick={() => setCodeFor(a)} aria-label={`Use in code: ${a.name}`}>Use in code</Button>
                    {canManage && <Button size="sm" variant="outline" onClick={() => open(a)} aria-label={`Edit ${a.name}`}>Edit</Button>}
                    {canManage && <Button size="sm" variant="outline" className="text-[color:var(--destructive-text)]" onClick={() => setConfirmDelete(a)} aria-label={`Delete ${a.name}`}>Delete</Button>}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>

      <Dialog
        isOpen={dlg !== null}
        onClose={() => setDlg(null)}
        title={dlg?.id ? `Edit agent ${dlg.input.name}` : "New agent"}
        footer={<><Button variant="outline" onClick={() => setDlg(null)}>Cancel</Button><Button onClick={save} disabled={pending}>{dlg?.id ? "Save" : "Create agent"}</Button></>}
      >
        {dlg && (
          <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
            <TextInput label="Name" value={dlg.input.name} onChange={(v) => set({ name: v })} placeholder="support-bot" hint="Lowercase letters, numbers, - and _. Used as X-Agent: name and model “@name”." />
            <TextInput label="Description (optional)" value={dlg.input.description} onChange={(v) => set({ description: v })} maxLength={500} />
            <SimpleSelect label="This agent uses" value={dlg.input.mode} onChange={(v) => set({ mode: v as AgentInput["mode"] })} items={MODES} showLabel />
            {dlg.input.mode === "specific" && (
              <SimpleSelect label="Model" value={dlg.input.fixedModel} onChange={(v) => set({ fixedModel: v })} items={[["", "Choose a model"], ...modelItems]} showLabel />
            )}
            {dlg.input.mode === "auto" && (
              <fieldset className="flex flex-col gap-3 rounded-lg border p-3">
                <legend className="px-1 text-sm font-medium">Automatic choice</legend>
                <p className="text-sm text-muted-foreground">Used when the code sends model “auto” or “@{dlg.input.name || "name"}”. Lock the agent to use it for every request.</p>
                <SimpleSelect label="Goal" value={dlg.input.goal} onChange={(v) => set({ goal: v as AgentInput["goal"] })} items={GOALS} showLabel />
                <div className="grid gap-3 sm:grid-cols-3">
                  <TextInput label="Max input price" value={dlg.input.limits.maxInputPrice} onChange={(v) => setLimit({ maxInputPrice: v })} inputMode="decimal" placeholder="no limit" hint="USD per 1M tokens" />
                  <TextInput label="Max output price" value={dlg.input.limits.maxOutputPrice} onChange={(v) => setLimit({ maxOutputPrice: v })} inputMode="decimal" placeholder="no limit" hint="USD per 1M tokens" />
                  <TextInput label="Max latency" value={dlg.input.limits.maxLatencyMs} onChange={(v) => setLimit({ maxLatencyMs: v })} inputMode="numeric" placeholder="no limit" hint="p95, in milliseconds" />
                </div>
                <TextInput label="Explore the runner-up (optional)" value={dlg.input.limits.explorePct} onChange={(v) => setLimit({ explorePct: v })} inputMode="decimal" placeholder="off" className="max-w-48"
                  hint="Percent of requests (up to 10) sent to the second-best model so its quality can be measured. Judge them with a quality monitor filtered on the tag experiment=explore." />
                <MultiPick label="Only choose among these models" value={dlg.input.limits.allowedModels} onChange={(v) => setLimit({ allowedModels: v })} items={modelItems} none="Any model your key may use" max={100} />
              </fieldset>
            )}
            <fieldset className="flex flex-col gap-3 rounded-lg border p-3">
              <legend className="px-1 text-sm font-medium">Cheaper model first</legend>
              <SwitchField label="Try a cheaper model first" checked={dlg.input.cascade.enabled} onChange={(v) => setCascade({ enabled: v })}
                description="The cheap model answers first. If its answer fails a check, the request runs once more on the model above, and you pay for both calls. Streaming requests skip this." />
              {dlg.input.cascade.enabled && (
                <>
                  <SimpleSelect label="Cheap model" value={dlg.input.cascade.model} onChange={(v) => setCascade({ model: v })} items={[["", "Choose a model"], ...modelItems]} showLabel />
                  <MultiPick label="Use the normal model when the cheap answer is" value={dlg.input.cascade.checks} onChange={(v) => setCascade({ checks: v as CascadeForm["checks"] })} items={CHECKS.map(([k, l]) => [k, l] as const)} none="Choose at least one check" />
                </>
              )}
            </fieldset>
            <SwitchField label="Lock: ignore the model written in the code" checked={dlg.input.locked} onChange={(v) => set({ locked: v })}
              description="When locked, every request of this agent uses the choice above, whatever the code asks for. That is how you switch models without a code change." />
            <MultiPick label="Backup models (tried if the model fails)" value={dlg.input.fallbacks} onChange={(v) => set({ fallbacks: v })} items={modelItems} none="None" max={5} />
            <SwitchField label={`Only for the project ${project?.name ?? ""}`} checked={dlg.input.projectOnly} onChange={(v) => set({ projectOnly: v })}
              description="Off: any project of the organization may use this agent." />
            {project && (
              <MultiPick label={`API keys that use this agent (${project.name})`} value={dlg.input.keyIds} onChange={(v) => set({ keyIds: v })}
                items={keys.map((k) => [k.id, `${k.name} (${k.prefix}…)`] as const)} none="None" empty="This project has no active API keys." />
            )}
            {err && <p role="alert" className="text-sm text-[color:var(--destructive-text)]">{err}</p>}
            <button type="submit" hidden />
          </form>
        )}
      </Dialog>

      <Dialog isOpen={codeFor !== null} onClose={() => setCodeFor(null)} title={`Use ${codeFor?.name ?? "this agent"} in your code`}
        footer={<Button variant="outline" onClick={() => setCodeFor(null)}>Close</Button>}>
        {codeFor && (
          <UseInCode kind="agent" opts={{ agent: codeFor.name }}
            intro={keysOf(codeFor.id).length > 0
              ? <>Keys that use this agent already follow it, so <b>no code change is needed for: {keysOf(codeFor.id).map((k) => k.name).join(", ")}</b>. For any other key, ask for the agent by name:</>
              : <>Ask for the agent by name. The agent decides which model answers, so you can change the model later without touching your code.</>} />
        )}
      </Dialog>

      <Dialog
        isOpen={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        title={`Delete agent ${confirmDelete?.name ?? ""}?`}
        footer={<>
          <Button variant="outline" onClick={() => setConfirmDelete(null)}>Cancel</Button>
          <Button variant="destructive" disabled={pending} onClick={() => confirmDelete && start(async () => {
            const r = await deleteAgent(confirmDelete.id);
            setConfirmDelete(null);
            setFlash(r.ok ? { kind: "success", text: r.message ?? "Deleted." } : { kind: "danger", text: r.error });
          })}>Delete</Button>
        </>}
      >
        <p className="text-sm">Its API keys go back to using the model in the code. Rules for this agent are deleted too. Requests that send X-Agent or “@{confirmDelete?.name}” will be refused.</p>
      </Dialog>
    </div>
  );
}
