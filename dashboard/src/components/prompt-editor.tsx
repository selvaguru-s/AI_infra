"use client";

import { Plus, Trash2 } from "lucide-react";
import { SimpleSelect, TextAreaInput, TextInput } from "@gateway/ui/components/form";
import { Button } from "@gateway/ui/components/ui/button";
import { ROLES, variablesOf, type PromptMessage, type PromptRole } from "@/lib/prompts";
import type { VersionInput } from "@/app/(app)/prompts-actions";

export const emptyVersion = (): VersionInput => ({ messages: [{ role: "system", content: "" }, { role: "user", content: "" }], defaultModel: "", temperature: "", maxTokens: "", note: "" });

/** The body of a version: messages (with {{variables}}), default model and parameters, note. Used for a new prompt and a new version. */
export function PromptEditor({ value, onChange, models }: { value: VersionInput; onChange: (v: VersionInput) => void; models: string[] }) {
  const setMsg = (i: number, patch: Partial<PromptMessage>) => onChange({ ...value, messages: value.messages.map((m, j) => (j === i ? { ...m, ...patch } : m)) });
  const vars = variablesOf(value.messages);
  return (
    <div className="flex flex-col gap-4">
      {value.messages.map((m, i) => (
        <div key={i} className="flex flex-col gap-2 rounded-lg border p-3" data-testid="prompt-message">
          <div className="flex items-end justify-between gap-2">
            <SimpleSelect label={`Role of message ${i + 1}`} value={m.role} onChange={(v) => setMsg(i, { role: v as PromptRole })} items={ROLES.map((r) => [r, r] as const)} showLabel className="w-44" />
            {value.messages.length > 1 && <Button type="button" size="icon" variant="ghost" aria-label={`Remove message ${i + 1}`} onClick={() => onChange({ ...value, messages: value.messages.filter((_, j) => j !== i) })}><Trash2 className="size-4" aria-hidden /></Button>}
          </div>
          <TextAreaInput label={`Text of message ${i + 1}`} value={m.content} onChange={(v) => setMsg(i, { content: v })} rows={4} placeholder="Write the message. Use {{name}} for a value filled in per request." />
        </div>
      ))}
      <div><Button type="button" size="sm" variant="outline" onClick={() => onChange({ ...value, messages: [...value.messages, { role: "user", content: "" }] })}><Plus className="size-3.5" aria-hidden />Add message</Button></div>
      <p className="text-sm text-muted-foreground" data-testid="prompt-variables">
        {vars.length ? <>Variables: {vars.map((v) => <code key={v} className="mr-1.5">{`{{${v}}}`}</code>)}</> : "No variables yet. Write {{name}} to add one."}
      </p>
      <div className="grid gap-4 sm:grid-cols-3">
        <SimpleSelect label="Default model (optional)" value={value.defaultModel} onChange={(v) => onChange({ ...value, defaultModel: v })} items={[["", "None (the request sets it)"], ...models.map((m) => [m, m] as const)]} showLabel />
        <TextInput label="Temperature (optional)" value={value.temperature} onChange={(v) => onChange({ ...value, temperature: v })} inputMode="decimal" placeholder="0 to 2" />
        <TextInput label="Maximum reply length (optional)" value={value.maxTokens} onChange={(v) => onChange({ ...value, maxTokens: v.replace(/\D/g, "") })} inputMode="numeric" placeholder="tokens" />
      </div>
      <TextInput label="Note (optional)" value={value.note} onChange={(v) => onChange({ ...value, note: v })} maxLength={500} hint="What changed and why. Shown in the version history." />
    </div>
  );
}
