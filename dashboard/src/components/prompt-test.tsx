"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { runStoredPrompt, type PlaygroundResult } from "@/app/(app)/actions";
import { TextAreaInput, TextInput } from "@gateway/ui/components/form";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";

export type StoredPrompt = { slug: string; label?: string; version?: number; variables: string[] };

/** Module 3.7c "Test in Playground": runs a stored prompt through the gateway, exactly the way an app that sends {"prompt": {"id": ...}} would. */
export function PromptTest({ orgId, projectId, prompt }: { orgId: string; projectId: string; prompt: StoredPrompt }) {
  const [vars, setVars] = useState<Record<string, string>>(() => Object.fromEntries(prompt.variables.map((v) => [v, ""])));
  const [maxTokens, setMaxTokens] = useState("256");
  const [result, setResult] = useState<PlaygroundResult | null>(null);
  const [pending, start] = useTransition();
  const which = prompt.version !== undefined ? `version ${prompt.version}` : `label ${prompt.label}`;
  const run = () => start(async () => { setResult(null); setResult(await runStoredPrompt(orgId, projectId, prompt.slug, prompt.version !== undefined ? { version: prompt.version } : { label: prompt.label }, vars, Number(maxTokens))); });

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <PageHeader title="Playground" description={<>Testing the stored prompt <b className="text-foreground">{prompt.slug}</b> ({which}). This is a real request through the gateway, the same as your app would send. <Link href={`/prompts/${prompt.slug}`} className="link">Back to the prompt</Link></>} />
      <Card>
        <CardContent className="flex flex-col gap-4">
          {prompt.variables.length === 0 && <p className="text-sm text-muted-foreground">This version has no variables.</p>}
          {prompt.variables.map((v) => <TextAreaInput key={v} label={`Value for ${v}`} value={vars[v] ?? ""} onChange={(x) => setVars({ ...vars, [v]: x })} rows={2} />)}
          <div className="flex flex-wrap items-end gap-3">
            <TextInput label="Maximum reply length" value={maxTokens} onChange={setMaxTokens} inputMode="numeric" className="w-40" />
            <Button className="ml-auto" onClick={run} disabled={pending}>{pending ? "Sending…" : "Send"}</Button>
          </div>
        </CardContent>
      </Card>
      {result && !result.ok && <Card data-testid="playground-error"><CardContent className="text-sm text-destructive" role="alert">{result.error}</CardContent></Card>}
      {result && result.ok && (
        <Card data-testid="playground-result">
          <CardHeader>
            <CardTitle>Answer</CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" data-testid="prompt-version-used">Prompt version {result.promptVersion || "?"}</Badge>
              <Badge variant="outline">{result.model}</Badge>
              <span className="font-mono text-xs">{(result.ms / 1000).toFixed(1)} s</span>
              <span>{result.promptTokens} tokens in, {result.completionTokens} tokens out</span>
            </CardDescription>
          </CardHeader>
          <CardContent><p className="whitespace-pre-wrap text-sm" data-testid="playground-text">{result.text || "(the model returned no text)"}</p></CardContent>
        </Card>
      )}
    </div>
  );
}
