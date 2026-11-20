"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@gateway/ui/components/ui/select";
import { Label } from "@gateway/ui/components/ui/label";
import { TextAreaInput, TextInput, Tone } from "@gateway/ui/components/form";
import { toast } from "sonner";
import { Copy } from "lucide-react";
import { PageHeader } from "@gateway/ui/components/page-header";
import { PromptTest, type StoredPrompt } from "@/components/prompt-test";
import { CompareView } from "@/components/compare-view";
import { runPlayground, type PlaygroundResult } from "@/app/(app)/actions";

export type ModelOption = { public_name: string; display_name: string; family: string };

export function PlaygroundView({ orgId, project, models, initialModel, storedPrompt, datasets }: { orgId: string; project: { id: string; name: string } | null; models: ModelOption[]; initialModel?: string; storedPrompt?: StoredPrompt | null; datasets?: { id: string; name: string; version: number }[] }) {
  const [model, setModel] = useState(models.some((m) => m.public_name === initialModel) ? initialModel! : models[0]?.public_name ?? "");
  const [system, setSystem] = useState("");
  const [prompt, setPrompt] = useState("");
  const [maxTokens, setMaxTokens] = useState("256");
  const [result, setResult] = useState<PlaygroundResult | null>(null);
  const [pending, start] = useTransition();
  const [mode, setMode] = useState<"single" | "compare">("single");

  if (!project) {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">Playground</h1>
        <p className="mt-2 text-sm text-muted-foreground">The playground needs a project to send requests from. <Link href="/projects" className="link">Create a project</Link> first.</p>
      </div>
    );
  }

  if (storedPrompt) return <PromptTest orgId={orgId} projectId={project.id} prompt={storedPrompt} />;

  const run = () => start(async () => { setResult(null); setResult(await runPlayground(orgId, project.id, model, system, prompt, Number(maxTokens))); });

  return (
    <div className={`mx-auto flex flex-col gap-6 ${mode === "compare" ? "max-w-6xl" : "max-w-3xl"}`}>
      <PageHeader title="Playground" description={<>Try a model right here, without writing code. It works exactly like your app would: the request goes through the gateway for project <b className="text-foreground">{project.name}</b>, so it also appears in Logs and uses your credit.</>} />

      <div role="group" aria-label="Mode" className="flex gap-2">
        <Button size="sm" variant={mode === "single" ? "default" : "outline"} aria-pressed={mode === "single"} onClick={() => setMode("single")}>One model</Button>
        <Button size="sm" variant={mode === "compare" ? "default" : "outline"} aria-pressed={mode === "compare"} onClick={() => setMode("compare")}>Compare models</Button>
      </div>

      {mode === "compare" && models.length >= 2 && <CompareView orgId={orgId} projectId={project.id} models={models} datasets={datasets ?? []} />}
      {mode === "compare" && models.length < 2 && <p className="text-sm text-muted-foreground">Comparing needs at least two chat models.</p>}

      {mode === "single" && <Card>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pg-model">Model</Label>
            <Select value={model} onValueChange={setModel}>
              <SelectTrigger id="pg-model" aria-label={`Model: ${models.find((m) => m.public_name === model)?.display_name ?? ""}`} className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {models.map((m) => (
                  <SelectItem key={m.public_name} value={m.public_name}>{m.display_name} <span className="font-mono text-xs text-muted-foreground">{m.public_name}</span></SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <TextAreaInput label="Instructions for the model (optional)" value={system} onChange={setSystem} rows={2} placeholder="For example: You are a friendly support agent. Answer in two sentences." />
          <TextAreaInput label="Your message" value={prompt} onChange={setPrompt} rows={5} placeholder="Ask anything…" />
          <div className="flex flex-wrap items-end gap-3">
            <TextInput label="Maximum reply length" value={maxTokens} onChange={setMaxTokens} inputMode="numeric" className="w-40" />
            <span className="pb-2 text-xs text-muted-foreground">in tokens (about ¾ of a word each)</span>
            <Button className="ml-auto" onClick={run} disabled={pending || !prompt.trim() || !model}>{pending ? "Sending…" : "Send"}</Button>
          </div>
        </CardContent>
      </Card>}

      {mode === "single" && result && !result.ok && (
        <Card data-testid="playground-error"><CardContent className="text-sm text-destructive" role="alert">{result.error}</CardContent></Card>
      )}
      {mode === "single" && result && result.ok && (
        <Card data-testid="playground-result">
          <CardHeader>
            <CardTitle>Answer</CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">{result.model}</Badge>
              {result.provider && <Badge variant="outline">via {result.provider}</Badge>}
              <span className="font-mono text-xs">{(result.ms / 1000).toFixed(1)} s</span>
              <span>{result.promptTokens} tokens in, {result.completionTokens} tokens out</span>
              {result.cache === "hit" && <Tone tone="good">answered from cache (free)</Tone>}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="whitespace-pre-wrap text-sm" data-testid="playground-text">{result.text || "(the model returned no text)"}</p>
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" variant="outline" onClick={() => { navigator.clipboard?.writeText(result.text).then(() => toast.success("Answer copied"), () => toast.error("Could not copy. Select the text and copy it by hand.")); }}><Copy className="size-3.5" aria-hidden />Copy answer</Button>
              <Link href="/logs" className="link text-sm">See this request in Logs</Link>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
