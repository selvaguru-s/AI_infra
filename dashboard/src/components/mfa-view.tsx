"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert, ShieldCheck } from "lucide-react";
import { TextInput } from "@gateway/ui/components/form";
import { Alert, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@gateway/ui/components/ui/card";
import { createClient } from "@/lib/supabase/client";

type State =
  | { kind: "loading" }
  | { kind: "verify"; factorId: string }
  | { kind: "setup"; factorId: string; qr: string; secret: string }
  | { kind: "error"; text: string };

const CODE = /^[0-9]{6}$/;

/**
 * Two-factor login (Phase 4 P3a), TOTP through Supabase Auth.
 *  - verify: the user has an authenticator; enter the current 6-digit code to finish signing in (session becomes aal2).
 *  - setup: no authenticator yet (an organization requires one, or the user chose to add one): scan the QR code, enter a code.
 */
export function MfaView({ wantSetup }: { wantSetup: boolean }) {
  const router = useRouter();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [requiredBy, setRequiredBy] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // React dev mode runs effects twice; enrolling twice would leave a stray factor
    started.current = true;
    (async () => {
      const supabase = createClient();
      const [{ data: factors, error: fErr }, { data: mfa }] = await Promise.all([supabase.auth.mfa.listFactors(), supabase.rpc("my_mfa_state")]);
      if (fErr) return setState({ kind: "error", text: "Could not load your sign-in settings. Reload the page." });
      setRequiredBy(((mfa as { required_by?: string[] } | null)?.required_by ?? []).filter((x) => typeof x === "string"));
      const verified = (factors?.totp ?? []).find((f) => f.status === "verified");
      if (verified && !wantSetup) return setState({ kind: "verify", factorId: verified.id });
      if (verified && wantSetup) return router.replace("/account"); // already set up
      // start a fresh setup; remove half-finished ones first (a reload in the middle of a setup leaves one behind)
      for (const f of factors?.all ?? []) if (f.factor_type === "totp" && f.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: f.id });
      const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: `Authenticator ${new Date().toISOString().slice(0, 16)}` });
      if (error || !data) return setState({ kind: "error", text: error?.message ?? "Could not start the setup. Reload the page." });
      setState({ kind: "setup", factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret });
    })();
  }, [router, wantSetup]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (state.kind !== "verify" && state.kind !== "setup") return;
    const c = code.replace(/\s/g, "");
    if (!CODE.test(c)) return setError("Enter the 6-digit code from your authenticator app.");
    setBusy(true);
    setError(null);
    const { error } = await createClient().auth.mfa.challengeAndVerify({ factorId: state.factorId, code: c });
    setBusy(false);
    if (error) {
      setCode("");
      return setError(/invalid|expired/i.test(error.message) ? "That code is not right, or it has expired. Enter the newest code from the app." : error.message);
    }
    router.replace(state.kind === "setup" && wantSetup ? "/account" : "/");
    router.refresh();
  }

  async function signOut() {
    await createClient().auth.signOut();
    router.replace("/login");
    router.refresh();
  }

  const title = state.kind === "setup" ? "Set up two-factor login" : "Enter your sign-in code";
  return (
    <main className="flex min-h-screen items-center justify-center p-4 sm:p-8">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-2 flex items-center gap-2 font-semibold">
            <span aria-hidden className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground"><ShieldCheck className="size-4" /></span>
            AI Gateway
          </div>
          <h1 className="text-xl font-semibold leading-none">{title}</h1>
          <CardDescription>
            {state.kind === "setup"
              ? requiredBy.length > 0 && !wantSetup
                ? `${requiredBy.join(", ")} requires two-factor login. Set it up once; after that you enter a code from your phone when you sign in.`
                : "After this, signing in asks for a code from your phone as well as your password."
              : "Open your authenticator app and enter the 6-digit code for AI Gateway."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {state.kind === "loading" && <p className="text-sm text-muted-foreground" role="status">Loading…</p>}
          {state.kind === "error" && (<Alert variant="destructive" role="alert"><CircleAlert aria-hidden /><AlertTitle className="line-clamp-none">{state.text}</AlertTitle></Alert>)}
          {state.kind === "setup" && (
            <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm">
              <li>
                Scan this code with an authenticator app (for example Google Authenticator, Microsoft Authenticator or 1Password).
                {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL SVG made by Supabase, not a remote image */}
                <img src={state.qr} alt="QR code to add AI Gateway to your authenticator app" width={176} height={176} className="mt-2 rounded-md border bg-white p-2" />
              </li>
              <li>
                Cannot scan? Type this key into the app instead:
                <code data-testid="totp-secret" className="mt-1 block break-all rounded-md border bg-muted px-2 py-1 font-mono text-xs">{state.secret}</code>
              </li>
              <li>Enter the 6-digit code the app shows.</li>
            </ol>
          )}
          {(state.kind === "verify" || state.kind === "setup") && (
            <form onSubmit={submit} className="flex flex-col gap-4">
              {error && (<Alert variant="destructive" role="alert"><CircleAlert aria-hidden /><AlertTitle className="line-clamp-none">{error}</AlertTitle></Alert>)}
              <TextInput label="6-digit code" name="code" value={code} onChange={setCode} inputMode="numeric" autoComplete="one-time-code" maxLength={7} required autoFocus />
              <Button type="submit" disabled={busy} className="w-full">{busy ? "Checking…" : state.kind === "setup" ? "Turn on two-factor login" : "Verify"}</Button>
            </form>
          )}
          {state.kind === "verify" && (
            <p className="text-sm text-muted-foreground">Lost your phone? Ask the platform support team to reset your two-factor login; they will check it is you first.</p>
          )}
          <div className="flex justify-between gap-2">
            {wantSetup ? <Button variant="ghost" size="sm" onClick={() => router.replace("/account")}>Cancel</Button> : <span />}
            <Button variant="ghost" size="sm" onClick={signOut}>Sign out</Button>
          </div>
        </CardContent>
      </Card>
    </main>
  );
}
