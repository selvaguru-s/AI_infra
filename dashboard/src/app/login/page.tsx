"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Alert, Button, Card, Input, Label, TextField } from "@heroui/react";
import { Sparkles } from "lucide-react";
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
      {/* the one bold moment: a full coral panel with the product's promise (desktop only) */}
      <section aria-hidden className="relative hidden flex-col justify-between overflow-hidden bg-accent p-12 text-accent-foreground lg:flex">
        <div className="flex items-center gap-2.5 font-display text-xl font-semibold"><span className="flex size-9 items-center justify-center rounded-xl bg-accent-foreground text-accent"><Sparkles size={20} /></span>AI Gateway</div>
        <div className="max-w-md">
          <p className="font-display text-5xl font-semibold leading-[1.05] tracking-tight">One key. Every model. Full control.</p>
          <ul className="mt-8 flex flex-col gap-3 text-lg">
            <li>Switch providers without changing your code.</li>
            <li>Set budgets and limits before a bill surprises you.</li>
            <li>See every request, its cost and its speed.</li>
          </ul>
        </div>
        <span className="text-sm">Prepaid credit, your own keys, or both.</span>
      </section>
      <div className="flex items-center justify-center p-4 sm:p-8">
      <Card className="w-full max-w-md rounded-[var(--radius-panel)]">
        <Card.Header>
          <div className="mb-2 flex items-center gap-2 font-display text-lg font-semibold lg:hidden"><span className="flex size-8 items-center justify-center rounded-[10px] bg-accent text-accent-foreground"><Sparkles size={18} aria-hidden /></span>AI Gateway</div>
          <Card.Title>{mode === "signin" ? "Sign in to AI Gateway" : "Create your account"}</Card.Title>
          <Card.Description>One API key for every model.</Card.Description>
        </Card.Header>
        <Card.Content>
          <form onSubmit={submit} className="flex flex-col gap-4">
            {error && (
              <Alert status="danger" role="alert">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>{error}</Alert.Title>
                </Alert.Content>
              </Alert>
            )}
            {notice && (
              <Alert status="success" role="status">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>{notice}</Alert.Title>
                </Alert.Content>
              </Alert>
            )}
            <TextField name="email" type="email" isRequired value={email} onChange={setEmail} autoComplete="email">
              <Label>Email</Label>
              <Input placeholder="you@company.com" />
            </TextField>
            <TextField name="password" type="password" isRequired minLength={8} value={password} onChange={setPassword} autoComplete={mode === "signin" ? "current-password" : "new-password"}>
              <Label>Password</Label>
              <Input placeholder="At least 8 characters" />
            </TextField>
            <Button type="submit" isDisabled={busy} fullWidth>
              {busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Sign up"}
            </Button>
          </form>
          <div className="my-4 flex items-center gap-3 text-sm text-muted">
            <span className="h-px flex-1 bg-border" />
            or
            <span className="h-px flex-1 bg-border" />
          </div>
          <div className="flex flex-col gap-2">
            <Button variant="outline" fullWidth onPress={() => oauth("google")}>Continue with Google</Button>
            <Button variant="outline" fullWidth onPress={() => oauth("github")}>Continue with GitHub</Button>
          </div>
          <p className="mt-6 text-center text-sm text-muted">
            {mode === "signin" ? "New here?" : "Already have an account?"}{" "}
            <Button variant="ghost" size="sm" onPress={() => { setMode(mode === "signin" ? "signup" : "signin"); setError(null); setNotice(null); }}>
              {mode === "signin" ? "Create an account" : "Sign in"}
            </Button>
          </p>
        </Card.Content>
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
