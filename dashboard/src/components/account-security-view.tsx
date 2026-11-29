"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Tone } from "@gateway/ui/components/form";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Dialog } from "@gateway/ui/components/dialog";
import { createClient } from "@/lib/supabase/client";

/** Phase 4 P3a: turn the person's own two-factor login on (via /mfa) or off. */
export function AccountSecurityView({ email, on, requiredBy }: { email: string; on: boolean; requiredBy: string[] }) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function remove() {
    start(async () => {
      const supabase = createClient();
      const { data } = await supabase.auth.mfa.listFactors();
      for (const f of data?.all ?? []) {
        if (f.factor_type !== "totp") continue;
        const { error } = await supabase.auth.mfa.unenroll({ factorId: f.id });
        if (error) { setErr(error.message); return; }
      }
      await supabase.auth.refreshSession(); // the session drops back to a password-only level
      setConfirm(false);
      setFlash({ kind: "success", text: "Two-factor login is off." });
      router.refresh();
    });
  }

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <PageHeader title="Account security" description={email} />
      <FlashAlert flash={flash} />
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">Two-factor login <Tone tone={on ? "good" : "neutral"}>{on ? "On" : "Off"}</Tone></CardTitle>
          <CardDescription>
            When it is on, signing in needs a 6-digit code from an authenticator app on your phone as well as your password, so a stolen password alone is not enough.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {requiredBy.length > 0 && (
            <p className="text-sm">Required by {requiredBy.join(", ")}: you cannot use {requiredBy.length === 1 ? "that organization" : "those organizations"} without it.</p>
          )}
          <div>
            {on
              ? <Button variant="outline" onClick={() => { setErr(null); setConfirm(true); }}>Turn off two-factor login</Button>
              : <Button asChild><Link href="/mfa?setup=1">Set up two-factor login</Link></Button>}
          </div>
        </CardContent>
      </Card>
      <Dialog isOpen={confirm} onClose={() => setConfirm(false)} title="Turn off two-factor login?"
        footer={<><Button variant="outline" onClick={() => setConfirm(false)}>Cancel</Button><Button variant="destructive" disabled={pending} onClick={remove}>Turn off</Button></>}>
        <div className="flex flex-col gap-3 text-sm">
          {err && <p role="alert" className="text-[color:var(--destructive-text)]">{err}</p>}
          <p>Signing in will need only your password.</p>
          {requiredBy.length > 0 && <p>{requiredBy.join(", ")} requires two-factor login, so you will be asked to set it up again before you can use {requiredBy.length === 1 ? "it" : "them"}.</p>}
        </div>
      </Dialog>
    </div>
  );
}
