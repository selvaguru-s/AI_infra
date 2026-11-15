"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { Button, Card, Chip, Input, Label, ListBox, Select, TextArea, TextField, toast } from "@heroui/react";
import { Copy } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { runPlayground, type PlaygroundResult } from "@/app/(app)/actions";

export type ModelOption = { public_name: string; display_name: string; family: string };

export function PlaygroundView({ orgId, project, models }: { orgId: string; project: { id: string; name: string } | null; models: ModelOption[] }) {
  const [model, setModel] = useState(models[0]?.public_name ?? "");
  const [system, setSystem] = useState("");
  const [prompt, setPrompt] = useState("");
  const [maxTokens, setMaxTokens] = useState("256");
  const [result, setResult] = useState<PlaygroundResult | null>(null);
  const [pending, start] = useTransition();

  if (!project) {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="text-2xl font-semibold">Playground</h1>
        <p className="mt-2 text-sm text-muted">The playground needs a project to send requests from. <Link href="/projects" className="text-accent hover:underline">Create a project</Link> first.</p>
      </div>
    );
  }

  const run = () => start(async () => { setResult(null); setResult(await runPlayground(orgId, project.id, model, system, prompt, Number(maxTokens))); });

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <PageHeader title="Playground" description={<>Try a model right here, without writing code. It works exactly like your app would: the request goes through the gateway for project <b>{project.name}</b>, so it also appears in Logs and uses your credit.</>} />

      <Card>
        <Card.Content className="flex flex-col gap-4">
          <Select aria-label="Model" selectedKey={model} onSelectionChange={(k) => setModel(String(k))}>
            <Label>Model</Label>
            <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
            <Select.Popover>
              <ListBox>
                {models.map((m) => (
                  <ListBox.Item key={m.public_name} id={m.public_name} textValue={m.public_name}>{m.display_name} <span className="text-xs text-muted">{m.public_name}</span><ListBox.ItemIndicator /></ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>
          <TextField value={system} onChange={setSystem}>
            <Label>Instructions for the model (optional)</Label>
            <TextArea rows={2} placeholder="For example: You are a friendly support agent. Answer in two sentences." />
          </TextField>
          <TextField value={prompt} onChange={setPrompt}>
            <Label>Your message</Label>
            <TextArea rows={5} placeholder="Ask anything…" />
          </TextField>
          <div className="flex flex-wrap items-end gap-3">
            <TextField value={maxTokens} onChange={setMaxTokens} className="w-40">
              <Label>Maximum reply length</Label>
              <Input inputMode="numeric" />
            </TextField>
            <span className="pb-2 text-xs text-muted">in tokens (about ¾ of a word each)</span>
            <Button className="ml-auto" onPress={run} isDisabled={pending || !prompt.trim() || !model}>{pending ? "Sending…" : "Send"}</Button>
          </div>
        </Card.Content>
      </Card>

      {result && !result.ok && (
        <Card data-testid="playground-error"><Card.Content className="text-sm text-danger" role="alert">{result.error}</Card.Content></Card>
      )}
      {result && result.ok && (
        <Card data-testid="playground-result">
          <Card.Header>
            <Card.Title>Answer</Card.Title>
            <Card.Description className="flex flex-wrap items-center gap-2">
              <Chip size="sm">{result.model}</Chip>
              {result.provider && <Chip size="sm">via {result.provider}</Chip>}
              <span>{(result.ms / 1000).toFixed(1)} s</span>
              <span>{result.promptTokens} tokens in, {result.completionTokens} tokens out</span>
              {result.cache === "hit" && <Chip size="sm" color="success">answered from cache (free)</Chip>}
            </Card.Description>
          </Card.Header>
          <Card.Content className="flex flex-col gap-3">
            <p className="whitespace-pre-wrap text-sm" data-testid="playground-text">{result.text || "(the model returned no text)"}</p>
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" variant="secondary" onPress={() => { navigator.clipboard?.writeText(result.text).then(() => toast.success("Answer copied"), () => toast.danger("Could not copy. Select the text and copy it by hand.")); }}><Copy size={14} aria-hidden />Copy answer</Button>
              <Link href="/logs" className="text-sm text-accent hover:underline">See this request in Logs →</Link>
            </div>
          </Card.Content>
        </Card>
      )}
    </div>
  );
}
