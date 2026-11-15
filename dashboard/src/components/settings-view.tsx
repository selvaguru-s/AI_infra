"use client";

import { useState, useTransition } from "react";
import { updateLogSettings } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { SwitchField, TextInput } from "@/components/form";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export function SettingsView({ orgId, orgName, storeBodies, retentionDays }: { orgId: string; orgName: string; storeBodies: boolean; retentionDays: number }) {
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
    </div>
  );
}
