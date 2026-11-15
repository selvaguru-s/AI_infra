"use client";

import { Term } from "@/components/term";
import { useState, useTransition } from "react";
import { Button, Card, Chip, Input, Label, ListBox, Select, Switch, Table, TextField } from "@heroui/react";
import { addCredential, revokeCredential, setCredentialMode } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { Plug } from "lucide-react";

export type CredentialRow = { id: string; provider: string; label: string | null; key_hint: string | null; base_url: string | null; created_at: string; validated_at: string | null };

const PROVIDERS: { id: string; name: string; needsUrl?: boolean }[] = [
  { id: "openai", name: "OpenAI" },
  { id: "anthropic", name: "Anthropic" },
  { id: "google", name: "Google Gemini" },
  { id: "deepseek", name: "DeepSeek" },
  { id: "azure-openai", name: "Azure OpenAI", needsUrl: true },
];
const MODES: { id: string; name: string; blurb: string }[] = [
  { id: "platform", name: "Platform", blurb: "Always use our provider accounts (billed through us)." },
  { id: "byok", name: "Bring your own keys", blurb: "Only your own provider keys are used; requests fail if you have none for that provider." },
  { id: "hybrid", name: "Hybrid", blurb: "Your key where you added one, our accounts for other providers." },
];

export function CredentialsView({ orgId, creds, mode, fallback, canChangeMode }: { orgId: string; creds: CredentialRow[]; mode: string; fallback: boolean; canChangeMode: boolean }) {
  const [provider, setProvider] = useState("openai");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const needsUrl = PROVIDERS.find((p) => p.id === provider)?.needsUrl;

  function run(fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, after?: () => void) {
    start(async () => {
      const r = await fn();
      setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error });
      if (r.ok) after?.();
    });
  }

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <PageHeader title="Provider keys" description={<>Use your own provider accounts (<Term k="byok">BYOK</Term>). Keys are verified with the provider, then stored encrypted; they can never be read back.</>} />
      <FlashAlert flash={flash} />

      <Card>
        <Card.Header>
          <Card.Title>Credential mode</Card.Title>
          <Card.Description>{MODES.find((m) => m.id === mode)?.blurb}{!canChangeMode && " Only owners and admins can change this."}</Card.Description>
        </Card.Header>
        <Card.Content className="flex flex-col gap-3">
          <Select aria-label="Credential mode" selectedKey={mode} isDisabled={!canChangeMode || pending} onSelectionChange={(k) => run(() => setCredentialMode(orgId, String(k), false))} className="max-w-xs">
            <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
            <Select.Popover>
              <ListBox>
                {MODES.map((m) => (<ListBox.Item key={m.id} id={m.id} textValue={m.name}>{m.name}<ListBox.ItemIndicator /></ListBox.Item>))}
              </ListBox>
            </Select.Popover>
          </Select>
          {mode === "byok" && (
            <Switch isSelected={fallback} isDisabled={!canChangeMode || pending} onChange={(v) => run(() => setCredentialMode(orgId, "byok", v))}>
              <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control><Label>If your key fails (rate limit, outage), fall back to our accounts and bill you for it</Label></Switch.Content>
            </Switch>
          )}
        </Card.Content>
      </Card>

      <Card>
        <Card.Header>
          <Card.Title>Add a provider key</Card.Title>
          <Card.Description>Adding a new key for a provider replaces the previous one.</Card.Description>
        </Card.Header>
        <Card.Content>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => addCredential(orgId, provider, label, apiKey, baseUrl), () => { setApiKey(""); setLabel(""); setBaseUrl(""); });
            }}
          >
            <Select aria-label="Provider" selectedKey={provider} onSelectionChange={(k) => setProvider(String(k))} className="max-w-xs">
              <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
              <Select.Popover>
                <ListBox>
                  {PROVIDERS.map((p) => (<ListBox.Item key={p.id} id={p.id} textValue={p.name}>{p.name}<ListBox.ItemIndicator /></ListBox.Item>))}
                </ListBox>
              </Select.Popover>
            </Select>
            <TextField value={label} onChange={setLabel} maxLength={120}>
              <Label>Label (optional)</Label>
              <Input placeholder="e.g. Production account" />
            </TextField>
            <TextField isRequired type="password" value={apiKey} onChange={setApiKey} autoComplete="off">
              <Label>API key</Label>
              <Input placeholder="Paste the provider key" />
            </TextField>
            {needsUrl && (
              <TextField isRequired value={baseUrl} onChange={setBaseUrl}>
                <Label>Endpoint URL</Label>
                <Input placeholder="https://YOUR-RESOURCE.openai.azure.com" />
              </TextField>
            )}
            <div><Button type="submit" isDisabled={pending || apiKey.trim().length < 8}>{pending ? "Verifying with the provider…" : "Save key"}</Button></div>
          </form>
        </Card.Content>
      </Card>

      <Table.Root>
        <Table.ScrollContainer>
          <Table.Content aria-label="Provider keys">
            <Table.Header>
              <Table.Column id="provider" isRowHeader>Provider</Table.Column>
              <Table.Column id="label">Label</Table.Column>
              <Table.Column id="hint">Key</Table.Column>
              <Table.Column id="status">Status</Table.Column>
              <Table.Column id="added">Added</Table.Column>
              <Table.Column id="actions"> </Table.Column>
            </Table.Header>
            <Table.Body renderEmptyState={() => <EmptyState icon={Plug} title="No provider keys yet" hint="Optional. Add your own OpenAI, Anthropic or other account key so those providers bill you directly." />}>
              {creds.map((c) => (
                <Table.Row key={c.id} id={c.id}>
                  <Table.Cell>{PROVIDERS.find((p) => p.id === c.provider)?.name ?? c.provider}</Table.Cell>
                  <Table.Cell>{c.label ?? ""}</Table.Cell>
                  <Table.Cell><code>{c.key_hint}</code></Table.Cell>
                  <Table.Cell><Chip size="sm" color={c.validated_at ? "success" : "warning"}>{c.validated_at ? "Verified" : "Not verified"}</Chip></Table.Cell>
                  <Table.Cell>{new Date(c.created_at).toLocaleDateString()}</Table.Cell>
                  <Table.Cell><Button size="sm" variant="danger-soft" isDisabled={pending} onPress={() => run(() => revokeCredential(c.id))}>Revoke</Button></Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table.Root>
    </div>
  );
}
