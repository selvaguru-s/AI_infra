"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { Alert, Button, Card, Chip, Input, Label, ListBox, Select, Table, TextField } from "@heroui/react";
import { KeyRound } from "lucide-react";
import { createKey, revokeKey, rotateKey, updateKey, type KeySettingsInput } from "@/app/(app)/actions";
import { Dialog } from "@/components/dialog";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";

export type KeyRow = {
  id: string; name: string; prefix: string; environment: string;
  monthly_budget_usd: number | null; daily_budget_usd: number | null; rpm: number | null; tpm: number | null;
  allowed_models: string[] | null; ip_allowlist: string[] | null; default_tags: Record<string, string> | null;
  expires_at: string | null; revoked_at: string | null; created_at: string; last_used_at: string | null;
};
export type ModelOption = { public_name: string; display_name: string };

const EMPTY: KeySettingsInput = { name: "", monthlyBudgetUsd: "", dailyBudgetUsd: "", rpm: "", tpm: "", allowedModels: [], ipAllowlist: "", tags: "", expiresAt: "" };

function toInput(k: KeyRow): KeySettingsInput {
  return {
    name: k.name,
    monthlyBudgetUsd: k.monthly_budget_usd?.toString() ?? "",
    dailyBudgetUsd: k.daily_budget_usd?.toString() ?? "",
    rpm: k.rpm?.toString() ?? "",
    tpm: k.tpm?.toString() ?? "",
    allowedModels: k.allowed_models ?? [],
    ipAllowlist: (k.ip_allowlist ?? []).join(", "),
    tags: Object.entries(k.default_tags ?? {}).map(([a, b]) => `${a}=${b}`).join(", "),
    expiresAt: k.expires_at ? k.expires_at.slice(0, 10) : "",
  };
}

function status(k: KeyRow): { label: string; color: "success" | "danger" | "warning" } {
  if (k.revoked_at) return { label: "Revoked", color: "danger" };
  if (k.expires_at && new Date(k.expires_at) < new Date()) return { label: "Expired", color: "warning" };
  return { label: "Active", color: "success" };
}

function limits(k: KeyRow): string {
  const p: string[] = [];
  if (k.monthly_budget_usd != null) p.push(`$${k.monthly_budget_usd}/mo`);
  if (k.daily_budget_usd != null) p.push(`$${k.daily_budget_usd}/day`);
  if (k.rpm != null) p.push(`${k.rpm} req/min`);
  if (k.tpm != null) p.push(`${k.tpm} tok/min`);
  if (k.allowed_models?.length) p.push(`${k.allowed_models.length} model(s)`);
  if (k.ip_allowlist?.length) p.push(`${k.ip_allowlist.length} IP rule(s)`);
  return p.length ? p.join(" · ") : "No limits";
}

function Field({ label, value, onChange, placeholder, type }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; type?: string }) {
  return (
    <TextField value={value} onChange={onChange} type={type}>
      <Label>{label}</Label>
      <Input placeholder={placeholder} />
    </TextField>
  );
}

function KeyForm({ value, onChange, models }: { value: KeySettingsInput; onChange: (v: KeySettingsInput) => void; models: ModelOption[] }) {
  const set = (patch: Partial<KeySettingsInput>) => onChange({ ...value, ...patch });
  return (
    <div className="flex flex-col gap-3">
      <TextField isRequired value={value.name} onChange={(name) => set({ name })} maxLength={120}>
        <Label>Name</Label>
        <Input placeholder="e.g. backend-prod" />
      </TextField>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Monthly budget (USD)" value={value.monthlyBudgetUsd} onChange={(v) => set({ monthlyBudgetUsd: v })} placeholder="no limit" />
        <Field label="Daily budget (USD)" value={value.dailyBudgetUsd} onChange={(v) => set({ dailyBudgetUsd: v })} placeholder="no limit" />
        <Field label="Requests per minute" value={value.rpm} onChange={(v) => set({ rpm: v })} placeholder="no limit" />
        <Field label="Tokens per minute" value={value.tpm} onChange={(v) => set({ tpm: v })} placeholder="no limit" />
      </div>
      <Select
        selectionMode="multiple"
        placeholder="All models"
        value={value.allowedModels}
        onChange={(v) => set({ allowedModels: (Array.isArray(v) ? v : []).map(String) })}
      >
        <Label>Allowed models (empty = all)</Label>
        <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
        <Select.Popover>
          <ListBox selectionMode="multiple">
            {models.map((m) => (
              <ListBox.Item key={m.public_name} id={m.public_name} textValue={m.public_name}>{m.display_name} <span className="text-muted">({m.public_name})</span><ListBox.ItemIndicator /></ListBox.Item>
            ))}
          </ListBox>
        </Select.Popover>
      </Select>
      <Field label="IP allowlist (comma separated, CIDR ok)" value={value.ipAllowlist} onChange={(v) => set({ ipAllowlist: v })} placeholder="203.0.113.7, 10.0.0.0/8" />
      <Field label="Default tags" value={value.tags} onChange={(v) => set({ tags: v })} placeholder="team=platform, env=prod" />
      <Field label="Expires on" type="date" value={value.expiresAt} onChange={(v) => set({ expiresAt: v })} />
    </div>
  );
}

type Dialogs =
  | { kind: "create" }
  | { kind: "edit"; key: KeyRow }
  | { kind: "rotate"; key: KeyRow }
  | { kind: "revoke"; key: KeyRow }
  | { kind: "secret"; secret: string; prefix: string; name: string; rotated: boolean }
  | null;

export function KeysView({ orgId, project, keys, models, gatewayUrl }: { orgId: string; project: { id: string; name: string } | null; keys: KeyRow[]; models: ModelOption[]; gatewayUrl: string }) {
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [form, setForm] = useState<KeySettingsInput>(EMPTY);
  const [env, setEnv] = useState<"live" | "test">("live");
  const [overlap, setOverlap] = useState("24");
  const [flash, setFlash] = useState<Flash>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, start] = useTransition();

  function open(d: Dialogs, f: KeySettingsInput = EMPTY) {
    setForm(f);
    setFormError(null);
    setCopied(false);
    setDialog(d);
  }

  function submitCreate() {
    if (!project) return;
    start(async () => {
      const r = await createKey(orgId, project.id, env, form);
      if (r.ok) open({ kind: "secret", secret: r.secret, prefix: r.prefix, name: r.name, rotated: false });
      else setFormError(r.error);
    });
  }
  function submitEdit(k: KeyRow) {
    start(async () => {
      const r = await updateKey(k.id, form);
      if (r.ok) { setDialog(null); setFlash({ kind: "success", text: r.message ?? "Saved." }); } else setFormError(r.error);
    });
  }
  function submitRotate(k: KeyRow) {
    start(async () => {
      const r = await rotateKey(k.id, Number(overlap));
      if (r.ok) open({ kind: "secret", secret: r.secret, prefix: r.prefix, name: k.name, rotated: true });
      else setFormError(r.error);
    });
  }
  function submitRevoke(k: KeyRow) {
    start(async () => {
      const r = await revokeKey(k.id);
      setDialog(null);
      setFlash(r.ok ? { kind: "success", text: r.message ?? "Revoked." } : { kind: "danger", text: r.error });
    });
  }

  const snippet = (key: string) => `curl ${gatewayUrl}/v1/chat/completions \\
  -H "Authorization: Bearer ${key}" -H "Content-Type: application/json" \\
  -d '{"model":"gpt-5-mini","messages":[{"role":"user","content":"Hello"}]}'

# or with the OpenAI SDK
from openai import OpenAI
client = OpenAI(base_url="${gatewayUrl}/v1", api_key="${key}")
print(client.chat.completions.create(model="gpt-5-mini", messages=[{"role": "user", "content": "Hello"}]).choices[0].message.content)`;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <PageHeader
        title="API keys"
        description={project ? `Project: ${project.name}` : "No project selected"}
        actions={<Button isDisabled={!project} onPress={() => open({ kind: "create" })}>Create key</Button>}
      />
      <FlashAlert flash={flash} />
      {!project && <p className="text-muted">Create a project first (<Link href="/projects" className="text-accent hover:underline">Projects</Link>): keys belong to a project.</p>}

      <Table.Root>
        <Table.ScrollContainer>
          <Table.Content aria-label="API keys">
            <Table.Header>
              <Table.Column id="name" isRowHeader>Name</Table.Column>
              <Table.Column id="key">Key</Table.Column>
              <Table.Column id="status">Status</Table.Column>
              <Table.Column id="limits">Limits</Table.Column>
              <Table.Column id="used">Last used</Table.Column>
              <Table.Column id="actions"> </Table.Column>
            </Table.Header>
            <Table.Body renderEmptyState={() => <EmptyState icon={KeyRound} title="No keys yet" hint={project ? "Create a key so your app can call the gateway." : "Create a project first: keys belong to a project."} />}>
              {keys.map((k) => {
                const st = status(k);
                return (
                  <Table.Row key={k.id} id={k.id}>
                    <Table.Cell>{k.name} <Chip size="sm">{k.environment}</Chip></Table.Cell>
                    <Table.Cell><code>{k.prefix}…</code></Table.Cell>
                    <Table.Cell><Chip size="sm" color={st.color}>{st.label}</Chip></Table.Cell>
                    <Table.Cell className="text-sm">{limits(k)}</Table.Cell>
                    <Table.Cell>{k.last_used_at ? new Date(k.last_used_at).toLocaleString() : "never"}</Table.Cell>
                    <Table.Cell>
                      {!k.revoked_at && (
                        <div className="flex gap-1">
                          <Button size="sm" variant="outline" onPress={() => open({ kind: "edit", key: k }, toInput(k))}>Edit</Button>
                          <Button size="sm" variant="outline" onPress={() => open({ kind: "rotate", key: k })}>Rotate</Button>
                          <Button size="sm" variant="danger-soft" onPress={() => open({ kind: "revoke", key: k })}>Revoke</Button>
                        </div>
                      )}
                    </Table.Cell>
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table.Root>

      <Card>
        <Card.Header>
          <Card.Title>Quickstart</Card.Title>
          <Card.Description>Point any OpenAI- or Anthropic-compatible SDK at the gateway. Base URL: <code>{gatewayUrl}/v1</code></Card.Description>
        </Card.Header>
        <Card.Content><pre tabIndex={0} className="overflow-x-auto rounded-lg bg-default p-3 text-xs">{snippet("YOUR_GATEWAY_KEY")}</pre></Card.Content>
      </Card>

      <Dialog
        isOpen={dialog?.kind === "create"}
        onClose={() => setDialog(null)}
        title="Create API key"
        footer={<><Button variant="ghost" onPress={() => setDialog(null)}>Cancel</Button><Button isDisabled={pending || form.name.trim() === ""} onPress={submitCreate}>Create key</Button></>}
      >
        <div className="flex flex-col gap-3">
          {formError && <FlashAlert flash={{ kind: "danger", text: formError }} />}
          <Select aria-label="Environment" selectedKey={env} onSelectionChange={(k) => setEnv(String(k) === "test" ? "test" : "live")}>
            <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
            <Select.Popover>
              <ListBox>
                <ListBox.Item id="live" textValue="live">live<ListBox.ItemIndicator /></ListBox.Item>
                <ListBox.Item id="test" textValue="test">test<ListBox.ItemIndicator /></ListBox.Item>
              </ListBox>
            </Select.Popover>
          </Select>
          <KeyForm value={form} onChange={setForm} models={models} />
        </div>
      </Dialog>

      <Dialog
        isOpen={dialog?.kind === "edit"}
        onClose={() => setDialog(null)}
        title="Edit key settings"
        footer={<><Button variant="ghost" onPress={() => setDialog(null)}>Cancel</Button><Button isDisabled={pending || form.name.trim() === ""} onPress={() => dialog?.kind === "edit" && submitEdit(dialog.key)}>Save</Button></>}
      >
        <div className="flex flex-col gap-3">
          {formError && <FlashAlert flash={{ kind: "danger", text: formError }} />}
          <KeyForm value={form} onChange={setForm} models={models} />
        </div>
      </Dialog>

      <Dialog
        isOpen={dialog?.kind === "rotate"}
        onClose={() => setDialog(null)}
        title="Rotate key"
        footer={<><Button variant="ghost" onPress={() => setDialog(null)}>Cancel</Button><Button isDisabled={pending} onPress={() => dialog?.kind === "rotate" && submitRotate(dialog.key)}>Rotate</Button></>}
      >
        <div className="flex flex-col gap-3">
          {formError && <FlashAlert flash={{ kind: "danger", text: formError }} />}
          <p className="text-sm">A new key with the same settings is created. The old key keeps working for a grace period so you can deploy the new one without downtime.</p>
          <Field label="Keep the old key working for (hours, 0 = revoke now)" value={overlap} onChange={setOverlap} />
        </div>
      </Dialog>

      <Dialog
        isOpen={dialog?.kind === "revoke"}
        onClose={() => setDialog(null)}
        title="Revoke key"
        footer={<><Button variant="ghost" onPress={() => setDialog(null)}>Cancel</Button><Button variant="danger" isDisabled={pending} onPress={() => dialog?.kind === "revoke" && submitRevoke(dialog.key)}>Revoke key</Button></>}
      >
        <p className="text-sm">Requests using <strong>{dialog?.kind === "revoke" ? dialog.key.name : ""}</strong> will be rejected within a few seconds. This cannot be undone.</p>
      </Dialog>

      <Dialog
        isOpen={dialog?.kind === "secret"}
        onClose={() => setDialog(null)}
        dismissable={false}
        title={dialog?.kind === "secret" && dialog.rotated ? "New key created" : "Your new API key"}
        footer={<Button onPress={() => setDialog(null)}>I have saved it</Button>}
      >
        {dialog?.kind === "secret" && (
          <div className="flex flex-col gap-3">
            {/* stays on screen on purpose (a toast would vanish): this is the only time the key can be seen */}
            <Alert status="warning" role="alert"><Alert.Indicator /><Alert.Content><Alert.Title>Copy this key now. For security it is shown only once and cannot be retrieved later.</Alert.Title></Alert.Content></Alert>
            <div className="flex gap-2">
              <Input aria-label="API key" readOnly value={dialog.secret} className="flex-1 font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
              <Button
                variant="outline"
                onPress={async () => {
                  await navigator.clipboard.writeText(dialog.secret).catch(() => undefined);
                  setCopied(true);
                }}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <pre tabIndex={0} className="overflow-x-auto rounded-lg bg-default p-3 text-xs">{snippet(dialog.secret)}</pre>
          </div>
        )}
      </Dialog>
    </div>
  );
}
