"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert } from "lucide-react";
import { TextInput } from "@gateway/ui/components/form";
import { Alert, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { createClient } from "@/lib/supabase/client";

/** Operator sign-in: email and password only (no sign-up, no social login). Operator accounts are created with scripts/operator.sh. */
export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await createClient().auth.signInWithPassword({ email, password });
    if (error) setError(error.message);
    else {
      router.replace("/");
      router.refresh();
    }
    setBusy(false);
  }

  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-2 flex items-center gap-2 font-semibold"><span aria-hidden className="flex size-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">AG</span>Operator</div>
          <CardTitle className="text-xl"><h1>Sign in to the operator tools</h1></CardTitle>
          <CardDescription>For platform operators only.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="flex flex-col gap-4">
            {error && (<Alert variant="destructive" role="alert"><CircleAlert aria-hidden /><AlertTitle className="line-clamp-none">{error}</AlertTitle></Alert>)}
            <TextInput label="Email" name="email" type="email" required value={email} onChange={setEmail} autoComplete="email" />
            <TextInput label="Password" name="password" type="password" required value={password} onChange={setPassword} autoComplete="current-password" />
            <Button type="submit" disabled={busy} className="w-full">{busy ? "Signing in…" : "Sign in"}</Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
