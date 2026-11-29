import { redirect } from "next/navigation";
import { OperatorMfa } from "./operator-mfa";
import { createClient } from "@/lib/supabase/server";

// Phase 4 P3b: operators must use two-factor login (the database enforces it: is_platform_admin() needs aal2).
export default async function MfaPage() {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getClaims();
  if (!auth?.claims?.sub) redirect("/login");
  const { data: st } = await supabase.rpc("operator_mfa_state");
  const s = (st ?? {}) as { listed?: boolean; session_aal2?: boolean };
  if (!s.listed) redirect("/not-operator");
  if (s.session_aal2) redirect("/catalog");
  return <OperatorMfa />;
}
