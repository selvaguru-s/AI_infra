"use client";

import { useState, useTransition } from "react";
import { updateLogSettings } from "@/app/(app)/actions";
import { saveDefaultModels } from "@/app/(app)/selection-actions";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { SimpleSelect, SwitchField, TextInput } from "@/components/form";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export function SettingsView({ orgId, orgName, storeBodies, retentionDays, defaults, projectName, models, platformDefault }: {
  orgId: string; orgName: string; storeBodies: boolean; retentionDays: number;
  defaults: { org: string; project: string; unknownToDefault: boolean }; projectName: string | null; models: string[]; platformDefault: string;
}) {
  const [orgDefault, setOrgDefault] = useState(defaults.org);
  const [projectDefault, setProjectDefault] = useState(defaults.project);
  const [unknownToDefault, setUnknownToDefault] = useState(defaults.unknownToDefault);
  const [bodies, setBodies] = useState(storeBodies);
  const [days, setDays] = useState(String(retentionDays));
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <PageHeader title="Settings" description={orgName} />
      <FlashAlert flash={flash} />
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
              hint="Older request rows and stored bodies are deleted by a daily job. Hourly usage totals (no content) are kept for cost history." />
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
    </div>
  );
}
