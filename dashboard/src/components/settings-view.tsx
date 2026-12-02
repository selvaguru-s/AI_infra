"use client";

import { useState, useTransition } from "react";
import { updateAuditRetention, updateLogSettings } from "@/app/(app)/actions";
import { saveCacheSettings, saveDefaultModels, type CacheInput } from "@/app/(app)/selection-actions";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { SimpleSelect, SwitchField, TextInput } from "@gateway/ui/components/form";
import { Button } from "@gateway/ui/components/ui/button";
import { TrainingSettingsCard } from "@/components/training-settings-card";
import { OrgMfaCard } from "@/components/org-mfa-card";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";

export function SettingsView({ orgId, orgName, storeBodies, retentionDays, auditRetentionDays, defaults, projectName, models, platformDefault, cache, canEditProject, training, mfa }: {
  orgId: string; orgName: string; storeBodies: boolean; retentionDays: number; auditRetentionDays: number;
  defaults: { org: string; project: string; unknownToDefault: boolean }; projectName: string | null; models: string[]; platformDefault: string;
  cache: CacheInput; canEditProject: boolean; training: { collect: boolean; acceptedAt: string | null } | null;
  mfa: { on: boolean; isOwner: boolean; verified: boolean };
}) {
  const [c, setC] = useState({ ...cache, exactTtl: String(cache.exactTtlMinutes), semanticTtl: String(cache.semanticTtlMinutes), thresholdText: cache.threshold.toFixed(2) });
  const setCache = (patch: Partial<typeof c>) => setC({ ...c, ...patch });
  const [orgDefault, setOrgDefault] = useState(defaults.org);
  const [projectDefault, setProjectDefault] = useState(defaults.project);
  const [unknownToDefault, setUnknownToDefault] = useState(defaults.unknownToDefault);
  const [bodies, setBodies] = useState(storeBodies);
  const [days, setDays] = useState(String(retentionDays));
  const [auditDays, setAuditDays] = useState(String(auditRetentionDays));
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <PageHeader title="Settings" description={orgName} />
      <FlashAlert flash={flash} />
      <OrgMfaCard orgId={orgId} on={mfa.on} isOwner={mfa.isOwner} verified={mfa.verified} />
      <Card>
        <CardHeader>
          <CardTitle>Request log privacy and retention</CardTitle>
          <CardDescription>Applies to every project in this organization.</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-6"
            onSubmit={(e) => {
              e.preventDefault();
              start(async () => {
                const r = await updateLogSettings(orgId, bodies, Number(days));
                setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
              });
            }}
          >
            <SwitchField
              label="Store prompt and response bodies"
              checked={bodies}
              onChange={setBodies}
              description="Off (default): only metadata is logged: model, tokens, cost, latency, status, tags. On: full prompts and responses are also kept (up to 16 KB each) so you can inspect them in the Logs drawer. They may contain personal data; turn this on only if you need it."
            />
            <TextInput label="Keep logs for (days, 1-365)" value={days} onChange={setDays} inputMode="numeric" className="max-w-xs"
              hint="Older request rows, stored bodies and security events are deleted by a daily job. Hourly usage totals (no content) are kept for cost history." />
            <div><Button type="submit" disabled={pending}>Save</Button></div>
          </form>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Audit log retention</CardTitle>
          <CardDescription>How long the record of who changed what is kept. Entries cannot be edited or deleted by anyone; a daily job removes the ones older than this and leaves a note saying how many.</CardDescription>
        </CardHeader>
        <CardContent>
          <form className="flex flex-col gap-6" onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              const r = await updateAuditRetention(orgId, Number(auditDays));
              setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
            });
          }}>
            <TextInput label="Keep the audit log for (days, 90-3650)" value={auditDays} onChange={setAuditDays} inputMode="numeric" className="max-w-xs" hint="Export it from the Audit log page before it expires if you need it longer." />
            <div><Button type="submit" disabled={pending}>Save</Button></div>
          </form>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Default models</CardTitle>
          <CardDescription>
            Used when a request sends <code>model: &quot;default&quot;</code> (or an agent set to “the default model”). The nearest one wins: agent, then project, then
            organization, then the platform default ({platformDefault}).
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form className="flex flex-col gap-5" onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              const r = await saveDefaultModels(orgDefault, projectDefault, unknownToDefault);
              setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
            });
          }}>
            <SimpleSelect label="Organization default" value={orgDefault} onChange={setOrgDefault} items={[["", `Not set (platform default: ${platformDefault})`], ...models.map((m) => [m, m] as const)]} showLabel className="max-w-md" />
            {projectName && (
              <>
                <SimpleSelect label={`Project default (${projectName})`} value={projectDefault} onChange={setProjectDefault} items={[["", "Not set (use the organization default)"], ...models.map((m) => [m, m] as const)]} showLabel className="max-w-md" />
                <SwitchField label={`Send unknown model names to the default (${projectName})`} checked={unknownToDefault} onChange={setUnknownToDefault}
                  description="Off (recommended): a model name the gateway does not know is an error, so typos are noticed. On: such requests use the default model instead." />
              </>
            )}
            <div><Button type="submit" disabled={pending}>Save default models</Button></div>
          </form>
        </CardContent>
      </Card>
      {projectName && canEditProject && (
        <Card>
          <CardHeader>
            <CardTitle>Caching ({projectName})</CardTitle>
            <CardDescription>
              Answer repeated questions without calling a model: faster and free. Only requests with temperature 0 and without tools are cached (unless you allow
              other temperatures below). Each project has its own cache; it is never shared with another project or organization.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form className="flex flex-col gap-5" onSubmit={(e) => {
              e.preventDefault();
              start(async () => {
                const r = await saveCacheSettings({ exactEnabled: c.exactEnabled, exactTtlMinutes: Number(c.exactTtl), nonzeroTemperature: c.nonzeroTemperature,
                  semanticEnabled: c.semanticEnabled, threshold: Number(c.thresholdText), semanticTtlMinutes: Number(c.semanticTtl) });
                setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
              });
            }}>
              <SwitchField label="Exact cache" checked={c.exactEnabled} onChange={(v) => setCache({ exactEnabled: v })}
                description="The same request (model, messages and settings) gets the stored answer." />
              <TextInput label="Keep exact answers for (minutes)" value={c.exactTtl} onChange={(v) => setCache({ exactTtl: v.replace(/\D/g, "") })} inputMode="numeric" className="max-w-xs" hint="1 minute to 7 days (10080)." />
              <SwitchField label="Also cache requests with a temperature above 0" checked={c.nonzeroTemperature} onChange={(v) => setCache({ nonzeroTemperature: v })}
                description="Off (recommended): such requests are meant to vary, so they are always sent to the model." />
              <SwitchField label="Semantic cache" checked={c.semanticEnabled} onChange={(v) => setCache({ semanticEnabled: v })}
                description="A question with the same meaning as an earlier one (e.g. “how do I reset my password?” and “I forgot my password”) gets the earlier answer. Everything else in the request must match exactly." />
              <TextInput label="Similarity needed (0.50 to 1.00)" value={c.thresholdText} onChange={(v) => setCache({ thresholdText: v })} inputMode="decimal" className="max-w-xs"
                hint="0.95 (default) answers only very close rephrasings. Lower values answer more questions but risk wrong answers. A request can override it with the x-gateway-semantic-threshold header." />
              <TextInput label="Keep semantic answers for (minutes)" value={c.semanticTtl} onChange={(v) => setCache({ semanticTtl: v.replace(/\D/g, "") })} inputMode="numeric" className="max-w-xs" hint="1 minute to 30 days (43200)." />
              <div><Button type="submit" disabled={pending}>Save cache settings</Button></div>
            </form>
          </CardContent>
        </Card>
      )}
      {projectName && training && <TrainingSettingsCard projectName={projectName} collect={training.collect} acceptedAt={training.acceptedAt} canEdit={canEditProject} />}
    </div>
  );
}
