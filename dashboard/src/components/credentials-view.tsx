"use client";

import { Term } from "@/components/term";
import { useState, useTransition } from "react";
import { addCredential, revokeCredential, setCredentialMode } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { Plug } from "lucide-react";
import { SimpleSelect, SwitchField, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";

export type CredentialRow = { id: string; provider: string; label: string | null; key_hint: string | null; base_url: string | null; region: string | null; created_at: string; validated_at: string | null };

// Which providers accept a customer's own key is a gateway capability (code), so the list of ids lives here; the NAMES come from the providers table.
const BYOK: { id: string; needsUrl?: boolean; needsRegion?: boolean }[] = [
  { id: "openai" }, { id: "anthropic" }, { id: "google" }, { id: "deepseek" }, { id: "azure-openai", needsUrl: true }, { id: "bedrock", needsRegion: true },
];
const MODES: { id: string; name: string; blurb: string }[] = [
  { id: "platform", name: "Platform", blurb: "Always use our provider accounts (billed through us)." },
  { id: "byok", name: "Bring your own keys", blurb: "Only your own provider keys are used; requests fail if you have none for that provider." },
  { id: "hybrid", name: "Hybrid", blurb: "Your key where you added one, our accounts for other providers." },
];

export function CredentialsView({ orgId, creds, mode, fallback, canChangeMode, providerNames }: { orgId: string; creds: CredentialRow[]; mode: string; fallback: boolean; canChangeMode: boolean; providerNames: Record<string, string> }) {
  const PROVIDERS = BYOK.map((b) => ({ ...b, name: providerNames[b.id] ?? b.id }));
  const [provider, setProvider] = useState("openai");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [region, setRegion] = useState("");
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const needsUrl = PROVIDERS.find((p) => p.id === provider)?.needsUrl;
  const needsRegion = PROVIDERS.find((p) => p.id === provider)?.needsRegion;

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
        <CardHeader>
          <CardTitle>Credential mode</CardTitle>
          <CardDescription>{MODES.find((m) => m.id === mode)?.blurb}{!canChangeMode && " Only owners and admins can change this."}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <SimpleSelect label="Credential mode" value={mode} disabled={!canChangeMode || pending} onChange={(v) => run(() => setCredentialMode(orgId, v, false))}
            items={MODES.map((m) => [m.id, m.name] as const)} className="max-w-xs" />
          {mode === "byok" && (
            <SwitchField label="If your key fails (rate limit, outage), fall back to our accounts and bill you for it" checked={fallback}
              onChange={(v) => { if (canChangeMode && !pending) run(() => setCredentialMode(orgId, "byok", v)); }} />
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Add a provider key</CardTitle>
          <CardDescription>Adding a new key for a provider replaces the previous one.</CardDescription>
        </CardHeader>
        <CardContent>
          {/* Not a login form: without these hints browsers autofill the dashboard email into "Label" and the saved login password into "API key". */}
          <form
            autoComplete="off"
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => addCredential(orgId, provider, label, apiKey, baseUrl, region), () => { setApiKey(""); setLabel(""); setBaseUrl(""); setRegion(""); });
            }}
          >
            <SimpleSelect label="Provider" value={provider} onChange={setProvider} items={PROVIDERS.map((p) => [p.id, p.name] as const)} className="max-w-xs" />
            <TextInput label="Label (optional)" name="provider-key-label" value={label} onChange={setLabel} maxLength={120} placeholder="e.g. Production account" autoComplete="off" data-1p-ignore="" data-lpignore="true" data-bwignore="" />
            <TextInput label="API key" name="provider-api-key" required type="password" value={apiKey} onChange={setApiKey} autoComplete="new-password" spellCheck={false} placeholder="Paste the provider key" data-1p-ignore="" data-lpignore="true" data-bwignore="" />
            {needsUrl && <TextInput label="Endpoint URL" name="provider-endpoint" required value={baseUrl} onChange={setBaseUrl} autoComplete="off" placeholder="https://YOUR-RESOURCE.openai.azure.com" />}
            {needsRegion && <TextInput label="AWS region" name="provider-region" required value={region} onChange={setRegion} autoComplete="off" spellCheck={false} placeholder="us-east-1" hint="Where your Bedrock models are enabled. Use an Amazon Bedrock API key (not an IAM access key)." />}
            <div><Button type="submit" disabled={pending || apiKey.trim().length < 8 || (needsRegion && region.trim() === "")}>{pending ? "Verifying with the provider…" : "Save key"}</Button></div>
          </form>
        </CardContent>
      </Card>

      <TableFrame>
        <Table aria-label="Provider keys">
          <TableHeader><TableRow><TableHead>Provider</TableHead><TableHead>Label</TableHead><TableHead>Key</TableHead><TableHead>Status</TableHead><TableHead>Added</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
          <TableBody>
            {creds.length === 0 && (
              <TableRow><TableCell colSpan={6}><EmptyState icon={Plug} title="No provider keys yet" hint="Optional. Add your own OpenAI, Anthropic or other account key so those providers bill you directly." /></TableCell></TableRow>
            )}
            {creds.map((c) => (
              <TableRow key={c.id}>
                <TableCell className="font-medium">{PROVIDERS.find((p) => p.id === c.provider)?.name ?? c.provider}{c.region && <span className="ml-2 font-normal text-muted-foreground">{c.region}</span>}</TableCell>
                <TableCell>{c.label ?? ""}</TableCell>
                <TableCell><code className="text-xs">{c.key_hint}</code></TableCell>
                <TableCell><Tone tone={c.validated_at ? "good" : "warn"}>{c.validated_at ? "Verified" : "Not verified"}</Tone></TableCell>
                <TableCell>{new Date(c.created_at).toLocaleDateString()}</TableCell>
                <TableCell className="text-right"><Button size="sm" variant="outline" className="text-[color:var(--destructive-text)]" disabled={pending} onClick={() => run(() => revokeCredential(c.id))}>Revoke</Button></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>
    </div>
  );
}
