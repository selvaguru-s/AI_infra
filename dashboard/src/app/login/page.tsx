"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { CircleAlert, MailCheck } from "lucide-react";
import { TextInput } from "@gateway/ui/components/form";
import { Alert, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { createClient } from "@/lib/supabase/client";

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(params.get("error") ? "Sign-in did not complete. Please try again." : null);
  const [notice, setNotice] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    const supabase = createClient();
    if (mode === "signin") {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) setError(error.message);
      else {
        router.replace("/");
        router.refresh();
      }
    } else {
      const { data, error } = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: `${location.origin}/auth/callback` } });
      if (error) setError(error.message);
      else if (data.session) {
        router.replace("/");
        router.refresh();
      } else setNotice("Check your inbox and click the confirmation link, then sign in.");
    }
    setBusy(false);
  }

  async function oauth(provider: "google" | "github") {
    setError(null);
    const { error } = await createClient().auth.signInWithOAuth({ provider, options: { redirectTo: `${location.origin}/auth/callback` } });
    if (error) setError(error.message);
  }

  return (
    <main className="grid min-h-screen lg:grid-cols-[1fr_minmax(28rem,36rem)]">
      {/* the one bold moment: a full black panel with the product's promise (desktop only) */}
      <section aria-hidden className="relative hidden flex-col justify-between overflow-hidden bg-primary p-12 text-primary-foreground lg:flex">
        <div className="flex items-center gap-2 font-semibold"><span className="flex size-7 items-center justify-center rounded-md bg-primary-foreground text-xs font-bold text-primary">AG</span>AI Gateway</div>
        <div className="max-w-md">
          <p className="text-5xl font-semibold leading-[1.05] tracking-tight">One key. Every model. Full control.</p>
          <ul className="mt-8 flex flex-col gap-3 text-lg opacity-90">
            <li>Switch providers without changing your code.</li>
            <li>Set budgets and limits before a bill surprises you.</li>
            <li>See every request, its cost and its speed.</li>
          </ul>
        </div>
        <span className="text-sm opacity-95">Prepaid credit, your own keys, or both.</span>
      </section>
      <div className="flex items-center justify-center p-4 sm:p-8">
        <Card className="w-full max-w-md">
          <CardHeader>
            <div className="mb-2 flex items-center gap-2 font-semibold lg:hidden"><span aria-hidden className="flex size-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">AG</span>AI Gateway</div>
            <CardTitle className="text-xl">{mode === "signin" ? "Sign in to AI Gateway" : "Create your account"}</CardTitle>
            <CardDescription>One API key for every model.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={submit} className="flex flex-col gap-4">
              {error && (<Alert variant="destructive" role="alert"><CircleAlert aria-hidden /><AlertTitle className="line-clamp-none">{error}</AlertTitle></Alert>)}
              {notice && (<Alert role="status"><MailCheck aria-hidden /><AlertTitle className="line-clamp-none">{notice}</AlertTitle></Alert>)}
              <TextInput label="Email" name="email" type="email" required value={email} onChange={setEmail} autoComplete="email" placeholder="you@company.com" />
              <TextInput label="Password" name="password" type="password" required minLength={8} value={password} onChange={setPassword} autoComplete={mode === "signin" ? "current-password" : "new-password"} placeholder="At least 8 characters" />
              <Button type="submit" disabled={busy} className="w-full">
                {busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Sign up"}
              </Button>
            </form>
            <div className="my-4 flex items-center gap-3 text-sm text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              or
              <span className="h-px flex-1 bg-border" />
            </div>
            <div className="flex flex-col gap-2">
              <Button variant="outline" className="w-full" onClick={() => oauth("google")}>Continue with Google</Button>
              <Button variant="outline" className="w-full" onClick={() => oauth("github")}>Continue with GitHub</Button>
            </div>
            <p className="mt-6 text-center text-sm text-muted-foreground">
              {mode === "signin" ? "New here?" : "Already have an account?"}{" "}
              <Button variant="link" size="sm" className="px-1" onClick={() => { setMode(mode === "signin" ? "signup" : "signin"); setError(null); setNotice(null); }}>
                {mode === "signin" ? "Create an account" : "Sign in"}
              </Button>
            </p>
          </CardContent>
        </Card>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
