"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { setRequireMfa } from "@/app/(app)/mfa-actions";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Label } from "@gateway/ui/components/ui/label";
import { Switch } from "@gateway/ui/components/ui/switch";

/** Phase 4 P3a: the organization's "require two-factor login" switch. Owners only, from a 2FA-verified session. */
export function OrgMfaCard({ orgId, on, isOwner, verified }: { orgId: string; on: boolean; isOwner: boolean; verified: boolean }) {
  const [value, setValue] = useState(on);
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const canChange = isOwner && verified;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Two-factor login</CardTitle>
        <CardDescription>
          When required, everyone in this organization must enter a code from an authenticator app when they sign in. Until they have set one up,
          they cannot see or change anything here, also not through the API with their password alone. API keys are not affected.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <FlashAlert flash={flash} />
        <div className="flex items-center gap-3">
          <Switch id="org-require-mfa" aria-label="Require two-factor login for everyone in this organization" checked={value} disabled={!canChange || pending}
            onCheckedChange={(v) => start(async () => {
              const r = await setRequireMfa(orgId, v);
              if (r.ok) setValue(v);
              setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error });
            })} />
          <Label htmlFor="org-require-mfa">Require two-factor login for everyone in this organization</Label>
          <span className="text-sm text-muted-foreground" aria-hidden>{value ? "On" : "Off"}</span>
        </div>
        {!isOwner && <p className="text-sm text-muted-foreground">Only owners can change this.</p>}
        {isOwner && !verified && (
          <p className="text-sm text-muted-foreground">
            To change this, first <Link href="/account" className="link">set up two-factor login for your own account</Link> and sign in with it.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
