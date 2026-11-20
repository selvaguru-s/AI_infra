"use client";

import { useEffect, useState, useTransition } from "react";
import { Copy, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { compareCosts, runCompare, type PlaygroundResult } from "@/app/(app)/actions";
import { addItemToDataset } from "@/app/(app)/datasets-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { SimpleSelect, TextAreaInput, TextInput } from "@gateway/ui/components/form";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Label } from "@gateway/ui/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@gateway/ui/components/ui/select";
import { MAX_COMPARE, MIN_COMPARE, copyAsCode, costText } from "@/lib/compare";

type Option = { public_name: string; display_name: string };
type Costs = Record<string, { costUsd: number; billedUsd: number }>;

export function CompareView({ orgId, projectId, models, datasets }: { orgId: string; projectId: string; models: Option[]; datasets: { id: string; name: string; version: number }[] }) {
  const [picked, setPicked] = useState<string[]>(() => models.slice(0, 2).map((m) => m.public_name));
  const [system, setSystem] = useState("");
  const [prompt, setPrompt] = useState("");
  const [maxTokens, setMaxTokens] = useState("256");
  const [results, setResults] = useState<{ model: string; r: PlaygroundResult }[] | null>(null);
  const [asked, setAsked] = useState<{ system: string; prompt: string; maxTokens: number } | null>(null);
  const [costs, setCosts] = useState<Costs>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [saving, setSaving] = useState<{ model: string; answer: string } | null>(null);
  const [target, setTarget] = useState("");
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const setAt = (i: number, v: string) => setPicked(picked.map((p, j) => (j === i ? v : p)));
  const name = (id: string) => models.find((m) => m.public_name === id)?.display_name ?? id;

  const run = () => start(async () => {
    setResults(null); setError(null); setCosts({});
    const out = await runCompare(orgId, projectId, picked, system, prompt, Number(maxTokens));
    if (!out.ok) { setError(out.error); return; }
    setAsked({ system, prompt, maxTokens: Number(maxTokens) });
    setResults(out.results.map((r, i) => ({ model: picked[i], r })));
  });

  // the request log is written a moment after the answer: ask for the real costs until every answer has one (max ~20 s)
  useEffect(() => {
    if (!results) return;
    const ids = results.flatMap(({ r }) => (r.ok && r.requestId ? [r.requestId] : []));
    if (ids.length === 0) return;
    let stop = false;
    (async () => {
      for (let i = 0; i < 10 && !stop; i++) {
        const c = await compareCosts(ids);
        if (stop) return;
        setCosts(c);
        if (ids.every((id) => c[id])) return;
        await new Promise((r) => setTimeout(r, 2000));
      }
    })();
    return () => { stop = true; };
  }, [results]);

  const copy = (text: string, what: string) => navigator.clipboard?.writeText(text).then(() => toast.success(`${what} copied`), () => toast.error("Could not copy. Select the text and copy it by hand."));

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label>Models to compare ({MIN_COMPARE} to {MAX_COMPARE})</Label>
            <div className="flex flex-wrap items-center gap-2">
              {picked.map((p, i) => (
                <div key={i} className="flex items-center gap-1">
                  <Select value={p} onValueChange={(v) => setAt(i, v)}>
                    <SelectTrigger aria-label={`Model ${i + 1}: ${name(p)}`} className="w-52"><SelectValue /></SelectTrigger>
                    <SelectContent>{models.map((m) => <SelectItem key={m.public_name} value={m.public_name}>{m.display_name}</SelectItem>)}</SelectContent>
                  </Select>
                  {picked.length > MIN_COMPARE && <Button size="icon" variant="ghost" aria-label={`Remove model ${i + 1}`} onClick={() => setPicked(picked.filter((_, j) => j !== i))}><X className="size-4" aria-hidden /></Button>}
                </div>
              ))}
              {picked.length < MAX_COMPARE && <Button size="sm" variant="outline" onClick={() => setPicked([...picked, models.find((m) => !picked.includes(m.public_name))?.public_name ?? models[0].public_name])}><Plus className="size-3.5" aria-hidden />Add model</Button>}
            </div>
          </div>
          <TextAreaInput label="Instructions for the models (optional)" value={system} onChange={setSystem} rows={2} />
          <TextAreaInput label="Your message" value={prompt} onChange={setPrompt} rows={4} placeholder="Ask anything…" />
          <div className="flex flex-wrap items-end gap-3">
            <TextInput label="Maximum reply length" value={maxTokens} onChange={setMaxTokens} inputMode="numeric" className="w-40" />
            <span className="pb-2 text-xs text-muted-foreground">in tokens. Each model is a real request and is billed.</span>
            <Button className="ml-auto" onClick={run} disabled={pending || !prompt.trim() || picked.length < MIN_COMPARE}>{pending ? "Comparing…" : "Compare"}</Button>
          </div>
        </CardContent>
      </Card>

      {error && <Card data-testid="compare-error"><CardContent className="text-sm text-destructive" role="alert">{error}</CardContent></Card>}

      {results && asked && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4" data-testid="compare-results">
          {results.map(({ model, r }, i) => (
            <Card key={i} data-testid="compare-column" data-model={model}>
              <CardHeader>
                <CardTitle className="text-base">{name(model)}</CardTitle>
                {r.ok ? (
                  <CardDescription className="flex flex-wrap items-center gap-2">
                    {r.provider && <Badge variant="outline">via {r.provider}</Badge>}
                    <span className="font-mono text-xs" data-testid="compare-latency">{(r.ms / 1000).toFixed(1)} s</span>
                    <span data-testid="compare-tokens">{r.promptTokens} in / {r.completionTokens} out</span>
                    <span className="font-mono text-xs" data-testid="compare-cost" data-usd={costs[r.requestId]?.costUsd ?? ""}>{costText(costs[r.requestId]?.costUsd)}</span>
                  </CardDescription>
                ) : null}
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                {r.ok ? (
                  <>
                    <p className="whitespace-pre-wrap text-sm" data-testid="compare-text">{r.text || "(the model returned no text)"}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" onClick={() => copy(r.text, "Answer")}><Copy className="size-3.5" aria-hidden />Copy answer</Button>
                      <Button size="sm" variant="outline" onClick={() => copy(copyAsCode(model, asked.system, asked.prompt, asked.maxTokens), "Code")}>Copy as code</Button>
                      <Button size="sm" variant="outline" onClick={() => { setSaveMsg(null); setTarget(datasets[0]?.id ?? ""); setSaving({ model, answer: r.text }); }}>Save as dataset item</Button>
                    </div>
                  </>
                ) : <p className="text-sm text-destructive" role="alert" data-testid="compare-column-error">{r.error}</p>}
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Dialog isOpen={saving !== null && asked !== null} onClose={() => setSaving(null)} title="Save as dataset item"
        footer={<><Button variant="outline" onClick={() => setSaving(null)}>{saveMsg?.ok ? "Close" : "Cancel"}</Button>
          {!saveMsg?.ok && datasets.length > 0 && <Button disabled={pending || !target} onClick={() => saving && asked && start(async () => {
            const r = await addItemToDataset(target, asked.system, asked.prompt, saving.answer);
            setSaveMsg({ ok: r.ok, text: r.ok ? r.message : r.error });
          })}>Save</Button>}</>}>
        {datasets.length === 0 ? (
          <p className="text-sm">There is no editable dataset in this project yet. Create one on the <a className="link" href="/datasets">Datasets</a> page first.</p>
        ) : (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">Saves your prompt and the answer from {saving ? name(saving.model) : "the model"} as a test case. A frozen dataset is not listed: make a new version of it first.</p>
            <SimpleSelect label="Dataset" value={target} onChange={setTarget} items={datasets.map((d) => [d.id, `${d.name} v${d.version}`] as const)} showLabel />
            {saveMsg && <p role={saveMsg.ok ? "status" : "alert"} data-testid="save-item-result" className={`text-sm ${saveMsg.ok ? "" : "text-[color:var(--destructive-text)]"}`}>{saveMsg.text}</p>}
          </div>
        )}
      </Dialog>
    </div>
  );
}
