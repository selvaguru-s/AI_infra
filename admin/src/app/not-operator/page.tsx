import { redirect } from "next/navigation";
import { signOut } from "@/app/actions";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { createClient } from "@/lib/supabase/server";

export default async function NotOperatorPage() {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getClaims();
  if (!auth?.claims?.sub) redirect("/login");
  const { data: st } = await supabase.rpc("operator_mfa_state");
  if ((st as { listed?: boolean } | null)?.listed) redirect(auth.claims.aal === "aal2" ? "/catalog" : "/mfa"); // an operator who lands here by hand just goes on
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle className="text-xl"><h1>This account is not an operator</h1></CardTitle>
          <CardDescription>The operator tools are only for platform operators. Customer accounts cannot use them. Sign out and sign in with an operator account.</CardDescription>
        </CardHeader>
        <CardContent>
          <form action={signOut}><Button type="submit" className="w-full">Sign out</Button></form>
        </CardContent>
      </Card>
    </main>
  );
}
