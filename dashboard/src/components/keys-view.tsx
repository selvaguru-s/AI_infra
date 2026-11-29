"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { Check, ChevronsUpDown, KeyRound, TriangleAlert } from "lucide-react";
import { SimpleSelect, TableFrame, TextAreaInput, TextInput, Tone } from "@gateway/ui/components/form";
import { Alert, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Input } from "@gateway/ui/components/ui/input";
import { Label } from "@gateway/ui/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { createKey, revokeKey, rotateKey, updateKey, type KeySettingsInput } from "@/app/(app)/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { ipSummary, parseIpAllowlist } from "@/lib/ip-allowlist";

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
    ipAllowlist: (k.ip_allowlist ?? []).join("\n"),
    tags: Object.entries(k.default_tags ?? {}).map(([a, b]) => `${a}=${b}`).join(", "),
    expiresAt: k.expires_at ? k.expires_at.slice(0, 10) : "",
  };
}

function status(k: KeyRow): { label: string; tone: "good" | "bad" | "warn" } {
  if (k.revoked_at) return { label: "Revoked", tone: "bad" };
  if (k.expires_at && new Date(k.expires_at) < new Date()) return { label: "Expired", tone: "warn" };
  return { label: "Active", tone: "good" };
}

function limits(k: KeyRow): string {
  const p: string[] = [];
  if (k.monthly_budget_usd != null) p.push(`$${k.monthly_budget_usd}/mo`);
  if (k.daily_budget_usd != null) p.push(`$${k.daily_budget_usd}/day`);
  if (k.rpm != null) p.push(`${k.rpm} req/min`);
  if (k.tpm != null) p.push(`${k.tpm} tok/min`);
  if (k.allowed_models?.length) p.push(`${k.allowed_models.length} model(s)`);
  const ip = ipSummary(k.ip_allowlist);
  if (ip) p.push(ip);
  return p.length ? p.join(" · ") : "No limits";
}

function Field({ label, value, onChange, placeholder, type }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; type?: string }) {
  return <TextInput label={label} value={value} onChange={onChange} placeholder={placeholder} type={type} />;
}

/** Allowed IP addresses: empty = any address. Checked as you type with the same rules the server uses (lib/ip-allowlist.ts). */
function IpAllowlistField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const parsed = parseIpAllowlist(value);
  const n = parsed.ok ? parsed.entries.length : 0;
  return (
    <div className="flex flex-col gap-1.5">
      <TextAreaInput label="Allowed IP addresses" value={value} onChange={onChange} rows={3} spellCheck={false} placeholder={"203.0.113.7\n10.0.0.0/8"}
        aria-describedby="ip-allowlist-hint" aria-invalid={!parsed.ok || undefined} className="[&_textarea]:font-mono" />
      <p id="ip-allowlist-hint" className="text-sm text-muted-foreground">
        One address or range per line (IPv4 or IPv6, ranges like 10.0.0.0/8). Leave empty to allow any address.
        {parsed.ok && n > 0 && ` Requests from anywhere else are refused (${n} ${n === 1 ? "entry" : "entries"}).`}
        {" "}Use the address of the server that calls the gateway, not your own browser.
      </p>
      {!parsed.ok && <p role="alert" className="text-sm text-[color:var(--destructive-text)]">{parsed.error}</p>}
    </div>
  );
}

/** Pick any number of models; none picked = all models allowed. */
function ModelPicker({ value, onChange, models }: { value: string[]; onChange: (v: string[]) => void; models: ModelOption[] }) {
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  return (
    <div className="flex flex-col gap-1.5">
      <Label>Allowed models (empty = all)</Label>
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" className="w-full justify-between font-normal" aria-label={`Allowed models: ${value.length ? value.join(", ") : "all models"}`}>
            <span className="truncate">{value.length ? value.join(", ") : "All models"}</span>
            <ChevronsUpDown className="size-4 opacity-50" aria-hidden />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
          <Command>
            <CommandInput placeholder="Search models…" />
            <CommandList>
              <CommandEmpty>No model found.</CommandEmpty>
              <CommandGroup>
                {models.map((m) => (
                  <CommandItem key={m.public_name} value={`${m.display_name} ${m.public_name}`} onSelect={() => toggle(m.public_name)}>
                    <Check className={`size-4 ${value.includes(m.public_name) ? "opacity-100" : "opacity-0"}`} aria-hidden />
                    {m.display_name} <span className="font-mono text-xs text-muted-foreground">({m.public_name})</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}

function KeyForm({ value, onChange, models }: { value: KeySettingsInput; onChange: (v: KeySettingsInput) => void; models: ModelOption[] }) {
  const set = (patch: Partial<KeySettingsInput>) => onChange({ ...value, ...patch });
  return (
    <div className="flex flex-col gap-4">
      <TextInput label="Name" required value={value.name} onChange={(name) => set({ name })} maxLength={120} placeholder="e.g. backend-prod" />
      <div className="grid grid-cols-2 gap-3">
        <Field label="Monthly budget (USD)" value={value.monthlyBudgetUsd} onChange={(v) => set({ monthlyBudgetUsd: v })} placeholder="no limit" />
        <Field label="Daily budget (USD)" value={value.dailyBudgetUsd} onChange={(v) => set({ dailyBudgetUsd: v })} placeholder="no limit" />
        <Field label="Requests per minute" value={value.rpm} onChange={(v) => set({ rpm: v })} placeholder="no limit" />
        <Field label="Tokens per minute" value={value.tpm} onChange={(v) => set({ tpm: v })} placeholder="no limit" />
      </div>
      <ModelPicker value={value.allowedModels} onChange={(allowedModels) => set({ allowedModels })} models={models} />
      <IpAllowlistField value={value.ipAllowlist} onChange={(ipAllowlist) => set({ ipAllowlist })} />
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
        actions={<Button disabled={!project} onClick={() => open({ kind: "create" })}>Create key</Button>}
      />
      <FlashAlert flash={flash} />
      {!project && <p className="text-muted-foreground">Create a project first (<Link href="/projects" className="link">Projects</Link>): keys belong to a project.</p>}

      <TableFrame>
        <Table aria-label="API keys">
          <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Key</TableHead><TableHead>Status</TableHead><TableHead>Limits</TableHead><TableHead>Last used</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
          <TableBody>
            {keys.length === 0 && (
              <TableRow><TableCell colSpan={6}><EmptyState icon={KeyRound} title="No keys yet" hint={project ? "Create a key so your app can call the gateway." : "Create a project first: keys belong to a project."} /></TableCell></TableRow>
            )}
            {keys.map((k) => {
              const st = status(k);
              return (
                <TableRow key={k.id}>
                  <TableCell className="font-medium">{k.name} <Badge variant="outline" className="ml-1">{k.environment}</Badge></TableCell>
                  <TableCell><code className="text-xs">{k.prefix}…</code></TableCell>
                  <TableCell><Tone tone={st.tone}>{st.label}</Tone></TableCell>
                  <TableCell className="text-sm text-muted-foreground">{limits(k)}</TableCell>
                  <TableCell className="text-sm">{k.last_used_at ? new Date(k.last_used_at).toLocaleString() : "never"}</TableCell>
                  <TableCell>
                    {!k.revoked_at && (
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="outline" onClick={() => open({ kind: "edit", key: k }, toInput(k))}>Edit</Button>
                        <Button size="sm" variant="outline" onClick={() => open({ kind: "rotate", key: k })}>Rotate</Button>
                        <Button size="sm" variant="outline" className="text-[color:var(--destructive-text)]" onClick={() => open({ kind: "revoke", key: k })}>Revoke</Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>

      <Card>
        <CardHeader>
          <CardTitle>Quickstart</CardTitle>
          <CardDescription>Point any OpenAI- or Anthropic-compatible SDK at the gateway. Base URL: <code className="text-foreground">{gatewayUrl}/v1</code></CardDescription>
        </CardHeader>
        <CardContent><pre tabIndex={0} className="overflow-x-auto rounded-lg border bg-secondary/50 p-4 text-xs leading-relaxed">{snippet("YOUR_GATEWAY_KEY")}</pre></CardContent>
      </Card>

      <Dialog
        isOpen={dialog?.kind === "create"}
        onClose={() => setDialog(null)}
        title="Create API key"
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button><Button disabled={pending || form.name.trim() === ""} onClick={submitCreate}>Create key</Button></>}
      >
        <div className="flex flex-col gap-4">
          {formError && <FlashAlert flash={{ kind: "danger", text: formError }} />}
          <SimpleSelect label="Environment" showLabel value={env} onChange={(v) => setEnv(v === "test" ? "test" : "live")} items={[["live", "live"], ["test", "test"]]} />
          <KeyForm value={form} onChange={setForm} models={models} />
        </div>
      </Dialog>

      <Dialog
        isOpen={dialog?.kind === "edit"}
        onClose={() => setDialog(null)}
        title="Edit key settings"
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button><Button disabled={pending || form.name.trim() === ""} onClick={() => dialog?.kind === "edit" && submitEdit(dialog.key)}>Save</Button></>}
      >
        <div className="flex flex-col gap-4">
          {formError && <FlashAlert flash={{ kind: "danger", text: formError }} />}
          <KeyForm value={form} onChange={setForm} models={models} />
        </div>
      </Dialog>

      <Dialog
        isOpen={dialog?.kind === "rotate"}
        onClose={() => setDialog(null)}
        title="Rotate key"
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button><Button disabled={pending} onClick={() => dialog?.kind === "rotate" && submitRotate(dialog.key)}>Rotate</Button></>}
      >
        <div className="flex flex-col gap-4">
          {formError && <FlashAlert flash={{ kind: "danger", text: formError }} />}
          <p className="text-sm text-muted-foreground">A new key with the same settings is created. The old key keeps working for a grace period so you can deploy the new one without downtime.</p>
          <Field label="Keep the old key working for (hours, 0 = revoke now)" value={overlap} onChange={setOverlap} />
        </div>
      </Dialog>

      <Dialog
        isOpen={dialog?.kind === "revoke"}
        onClose={() => setDialog(null)}
        title="Revoke key"
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button><Button variant="destructive" disabled={pending} onClick={() => dialog?.kind === "revoke" && submitRevoke(dialog.key)}>Revoke key</Button></>}
      >
        <p className="text-sm">Requests using <strong>{dialog?.kind === "revoke" ? dialog.key.name : ""}</strong> will be rejected from the next request on (at the latest within a minute). This cannot be undone.</p>
      </Dialog>

      <Dialog
        isOpen={dialog?.kind === "secret"}
        onClose={() => setDialog(null)}
        dismissable={false}
        title={dialog?.kind === "secret" && dialog.rotated ? "New key created" : "Your new API key"}
        footer={<Button onClick={() => setDialog(null)}>I have saved it</Button>}
      >
        {dialog?.kind === "secret" && (
          <div className="flex min-w-0 flex-col gap-4">
            {/* stays on screen on purpose (a toast would vanish): this is the only time the key can be seen */}
            <Alert role="alert"><TriangleAlert aria-hidden /><AlertTitle className="line-clamp-none">Copy this key now. For security it is shown only once and cannot be retrieved later.</AlertTitle></Alert>
            <div className="flex gap-2">
              <Input aria-label="API key" readOnly value={dialog.secret} className="flex-1 font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
              <Button
                variant="outline"
                onClick={async () => {
                  await navigator.clipboard.writeText(dialog.secret).catch(() => undefined);
                  setCopied(true);
                }}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <pre tabIndex={0} className="overflow-x-auto rounded-lg border bg-secondary/50 p-4 text-xs">{snippet(dialog.secret)}</pre>
          </div>
        )}
      </Dialog>
    </div>
  );
}
