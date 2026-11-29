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
import { Code2, Compass, Copy, PenLine, SendHorizontal, SlidersHorizontal, Sparkles } from "lucide-react";
import { Textarea } from "@gateway/ui/components/ui/textarea";
import { PageHeader } from "@gateway/ui/components/page-header";
import { PromptTest, type StoredPrompt } from "@/components/prompt-test";
import { CompareView } from "@/components/compare-view";
import { runPlayground, type PlaygroundResult } from "@/app/(app)/actions";

const SUGGESTIONS = {
  create: ["Create a list of icebreakers for a remote team meeting", "Create a roadmap for learning Spanish in six months", "Write a heartfelt birthday message for a close friend", "Create a budget plan for saving for a vacation"],
  explore: ["Explain how a bank loan's interest works in plain words", "What are the pros and cons of electric cars?", "Summarize the causes of the French Revolution in five lines", "How do vaccines train the immune system?"],
  code: ["Write a Python function that removes duplicates from a list and keeps the order", "Explain what a race condition is, with a small example", "Write a SQL query for the top 5 customers by total spend", "Show how to retry a failed HTTP request with backoff in TypeScript"],
} as const;
type Topic = keyof typeof SUGGESTIONS;
const TOPICS: [Topic, string, typeof PenLine][] = [["create", "Create", PenLine], ["explore", "Explore", Compass], ["code", "Code", Code2]];

export type ModelOption = { public_name: string; display_name: string; family: string };

export function PlaygroundView({ orgId, project, models, initialModel, storedPrompt, datasets }: { orgId: string; project: { id: string; name: string } | null; models: ModelOption[]; initialModel?: string; storedPrompt?: StoredPrompt | null; datasets?: { id: string; name: string; version: number }[] }) {
  const [model, setModel] = useState(models.some((m) => m.public_name === initialModel) ? initialModel! : models[0]?.public_name ?? "");
  const [system, setSystem] = useState("");
  const [prompt, setPrompt] = useState("");
  const [maxTokens, setMaxTokens] = useState("256");
  const [result, setResult] = useState<PlaygroundResult | null>(null);
  const [pending, start] = useTransition();
  const [mode, setMode] = useState<"single" | "compare">("single");
  const [topic, setTopic] = useState<Topic>("create");
  const [asked, setAsked] = useState("");

  if (!project) {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">Playground</h1>
        <p className="mt-2 text-sm text-muted-foreground">The playground needs a project to send requests from. <Link href="/projects" className="link">Create a project</Link> first.</p>
      </div>
    );
  }

  if (storedPrompt) return <PromptTest orgId={orgId} projectId={project.id} prompt={storedPrompt} />;

  const run = () => start(async () => { setAsked(prompt); setResult(null); setResult(await runPlayground(orgId, project.id, model, system, prompt, Number(maxTokens))); });

  return (
    <div className={`mx-auto flex flex-col gap-6 ${mode === "compare" ? "max-w-6xl" : "max-w-4xl"}`}>
      <PageHeader title="Playground" description={<>Try a model right here, without writing code. It works exactly like your app would: the request goes through the gateway for project <b className="text-foreground">{project.name}</b>, so it also appears in Logs and uses your credit.</>} />

      <div className="flex flex-wrap items-center justify-between gap-3">
        {mode === "single" ? (
          <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
            <Label htmlFor="pg-model" className="sr-only">Model</Label>
            <Select value={model} onValueChange={setModel}>
              <SelectTrigger id="pg-model" aria-label={`Model: ${models.find((m) => m.public_name === model)?.display_name ?? ""}`} className="h-11 w-full min-w-64 gap-3 rounded-xl sm:w-80"><Sparkles aria-hidden className="size-4 text-[color:var(--brand-text)]" /><SelectValue /></SelectTrigger>
              <SelectContent>
                {models.map((m) => (
                  <SelectItem key={m.public_name} value={m.public_name}>{m.display_name} <span className="font-mono text-xs text-muted-foreground">{m.public_name}</span></SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : <span />}
        <div role="group" aria-label="Mode" className="flex gap-2">
          <Button size="sm" variant={mode === "single" ? "default" : "outline"} aria-pressed={mode === "single"} onClick={() => setMode("single")}>One model</Button>
          <Button size="sm" variant={mode === "compare" ? "default" : "outline"} aria-pressed={mode === "compare"} onClick={() => setMode("compare")}>Compare models</Button>
        </div>
      </div>

      {mode === "compare" && models.length >= 2 && <CompareView orgId={orgId} projectId={project.id} models={models} datasets={datasets ?? []} />}
      {mode === "compare" && models.length < 2 && <p className="text-sm text-muted-foreground">Comparing needs at least two chat models.</p>}

      {mode === "single" && (
        <div className="flex flex-col gap-6">
          {!pending && !result && (
            <section aria-labelledby="pg-hero" className="pilot-rise flex flex-col items-center gap-5 py-6 text-center sm:py-10">
              <h2 id="pg-hero" className="text-3xl font-semibold tracking-tight sm:text-4xl">How can I help you?</h2>
              <div role="group" aria-label="Kind of suggestion" className="flex flex-wrap justify-center gap-2">
                {TOPICS.map(([id, label, Icon]) => (
                  <Button key={id} size="sm" variant={topic === id ? "default" : "outline"} className="rounded-full" aria-pressed={topic === id} onClick={() => setTopic(id)}><Icon aria-hidden />{label}</Button>
                ))}
              </div>
              <ul className="flex w-full max-w-2xl flex-col gap-2 text-left" aria-label="Suggested messages">
                {SUGGESTIONS[topic].map((t) => (
                  <li key={t}><button type="button" onClick={() => setPrompt(t)} className="pilot-card pilot-lift w-full rounded-lg px-4 py-3 text-left text-sm">{t}</button></li>
                ))}
              </ul>
            </section>
          )}

          {(pending || result) && asked && (
            <div className="flex justify-end"><p className="max-w-[85%] rounded-2xl rounded-br-sm bg-primary px-4 py-2.5 text-sm whitespace-pre-wrap text-primary-foreground">{asked}</p></div>
          )}
          {pending && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Sparkles aria-hidden className="size-4 animate-pulse" />Thinking…</p>}
        </div>
      )}
      {mode === "single" && result && !result.ok && (
        <Card data-testid="playground-error"><CardContent className="text-sm text-destructive" role="alert">{result.error}</CardContent></Card>
      )}
      {mode === "single" && result && result.ok && (
        <Card data-testid="playground-result" className="max-w-[92%] rounded-2xl rounded-bl-sm">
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
      {mode === "single" && (
        <div className="pilot-card sticky bottom-4 z-10 flex flex-col gap-3 rounded-2xl p-3 shadow-lg">
          <Textarea aria-label="Your message" value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={3} placeholder="Message" className="resize-none border-0 bg-transparent shadow-none focus-visible:ring-0"
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && prompt.trim() && model && !pending) run(); }} />
          <details className="group text-sm">
            <summary className="flex w-fit cursor-pointer items-center gap-1.5 text-muted-foreground hover:text-foreground"><SlidersHorizontal aria-hidden className="size-3.5" />Options</summary>
            <div className="mt-3 flex flex-col gap-3">
              <TextAreaInput label="Instructions for the model (optional)" value={system} onChange={setSystem} rows={2} placeholder="For example: You are a friendly support agent. Answer in two sentences." />
              <div className="flex flex-wrap items-end gap-3">
                <TextInput label="Maximum reply length" value={maxTokens} onChange={setMaxTokens} inputMode="numeric" className="w-40" />
                <span className="pb-2 text-xs text-muted-foreground">in tokens (about ¾ of a word each)</span>
              </div>
            </div>
          </details>
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground max-sm:hidden">Ctrl or ⌘ + Enter sends</span>
            <Button className="ml-auto" onClick={run} disabled={pending || !prompt.trim() || !model}>{pending ? "Sending…" : <>Send<SendHorizontal aria-hidden /></>}</Button>
          </div>
        </div>
      )}
    </div>
  );
}
