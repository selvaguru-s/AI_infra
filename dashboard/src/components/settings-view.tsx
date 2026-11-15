"use client";

import { useState, useTransition } from "react";
import { Button, Card, Input, Label, Switch, TextField } from "@heroui/react";
import { updateLogSettings } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@/components/notice";

export function SettingsView({ orgId, orgName, storeBodies, retentionDays }: { orgId: string; orgName: string; storeBodies: boolean; retentionDays: number }) {
  const [bodies, setBodies] = useState(storeBodies);
  const [days, setDays] = useState(String(retentionDays));
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="text-sm text-muted">{orgName}</p>
      </div>
      <FlashAlert flash={flash} />
      <Card>
        <Card.Header>
          <Card.Title>Request log privacy and retention</Card.Title>
          <Card.Description>Applies to every project in this organization.</Card.Description>
        </Card.Header>
        <Card.Content>
          <form
            className="flex flex-col gap-5"
            onSubmit={(e) => {
              e.preventDefault();
              start(async () => {
                const r = await updateLogSettings(orgId, bodies, Number(days));
                setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
              });
            }}
          >
            <Switch isSelected={bodies} onChange={setBodies}>
              <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control>
                <Label>Store prompt and response bodies</Label>
                <p className="text-sm text-muted">
                  Off (default): only metadata is logged: model, tokens, cost, latency, status, tags. On: full prompts and responses are also kept (up to 16 KB each) so
                  you can inspect them in the Logs drawer. They may contain personal data; turn this on only if you need it.
                </p>
              </Switch.Content>
            </Switch>
            <TextField value={days} onChange={setDays} className="max-w-xs">
              <Label>Keep logs for (days, 1-365)</Label>
              <Input inputMode="numeric" />
            </TextField>
            <p className="text-sm text-muted">Older request rows and stored bodies are deleted by a daily job. Hourly usage totals (no content) are kept for cost history.</p>
            <div><Button type="submit" isDisabled={pending}>Save</Button></div>
          </form>
        </Card.Content>
      </Card>
    </div>
  );
}
