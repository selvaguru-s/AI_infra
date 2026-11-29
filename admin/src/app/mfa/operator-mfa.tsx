"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert } from "lucide-react";
import { TextInput } from "@gateway/ui/components/form";
import { Alert, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { createClient } from "@/lib/supabase/client";

type State =
  | { kind: "loading" }
  | { kind: "verify"; factorId: string }
  | { kind: "setup"; factorId: string; qr: string; secret: string }
  | { kind: "error"; text: string };

/** Phase 4 P3b: operator two-factor login (TOTP). Setting it up is required; there is no way around it in this app. */
export function OperatorMfa() {
  const router = useRouter();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // React dev mode runs effects twice; enrolling twice would leave a stray factor
    started.current = true;
    (async () => {
      const supabase = createClient();
      const { data: factors, error: fErr } = await supabase.auth.mfa.listFactors();
      if (fErr) return setState({ kind: "error", text: "Could not load your sign-in settings. Reload the page." });
      const verified = (factors?.totp ?? []).find((f) => f.status === "verified");
      if (verified) return setState({ kind: "verify", factorId: verified.id });
      for (const f of factors?.all ?? []) if (f.factor_type === "totp" && f.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: f.id });
      const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: `Operator ${new Date().toISOString().slice(0, 16)}` });
      if (error || !data) return setState({ kind: "error", text: error?.message ?? "Could not start the setup. Reload the page." });
      setState({ kind: "setup", factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret });
    })();
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (state.kind !== "verify" && state.kind !== "setup") return;
    const c = code.replace(/\s/g, "");
    if (!/^[0-9]{6}$/.test(c)) return setError("Enter the 6-digit code from your authenticator app.");
    setBusy(true);
    setError(null);
    const { error } = await createClient().auth.mfa.challengeAndVerify({ factorId: state.factorId, code: c });
    setBusy(false);
    if (error) {
      setCode("");
      return setError(/invalid|expired/i.test(error.message) ? "That code is not right, or it has expired. Enter the newest code from the app." : error.message);
    }
    router.replace("/catalog");
    router.refresh();
  }

  async function signOut() {
    await createClient().auth.signOut();
    router.replace("/login");
    router.refresh();
  }

  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-2 flex items-center gap-2 font-semibold"><span aria-hidden className="flex size-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">AG</span>Operator tools</div>
          <CardTitle className="text-xl"><h1>{state.kind === "setup" ? "Set up two-factor login" : "Enter your sign-in code"}</h1></CardTitle>
          <CardDescription>
            {state.kind === "setup"
              ? "Operators must use two-factor login. Set it up once; after that every sign-in asks for a code from your phone."
              : "Open your authenticator app and enter the 6-digit code."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {state.kind === "loading" && <p className="text-sm text-muted-foreground" role="status">Loading…</p>}
          {state.kind === "error" && (<Alert variant="destructive" role="alert"><CircleAlert aria-hidden /><AlertTitle className="line-clamp-none">{state.text}</AlertTitle></Alert>)}
          {state.kind === "setup" && (
            <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm">
              <li>
                Scan this code with an authenticator app.
                {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL SVG made by Supabase, not a remote image */}
                <img src={state.qr} alt="QR code to add the operator tools to your authenticator app" width={176} height={176} className="mt-2 rounded-md border bg-white p-2" />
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
          {state.kind === "verify" && <p className="text-sm text-muted-foreground">Lost your phone? Another operator can reset it with scripts/operator.sh mfa-reset.</p>}
          <div className="flex justify-end"><Button variant="ghost" size="sm" onClick={signOut}>Sign out</Button></div>
        </CardContent>
      </Card>
    </main>
  );
}
