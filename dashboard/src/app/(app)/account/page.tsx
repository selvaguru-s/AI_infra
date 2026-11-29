import { AccountSecurityView } from "@/components/account-security-view";
import { getContext } from "@/lib/data";
import { createClient } from "@/lib/supabase/server";

// Phase 4 P3a: the signed-in person's own sign-in security (every role; opened from the account menu).
export default async function AccountPage() {
  const ctx = await getContext();
  const supabase = await createClient();
  const { data } = await supabase.rpc("my_mfa_state");
  const mfa = (data ?? {}) as { has_factor?: boolean; required_by?: string[] };
  return <AccountSecurityView email={ctx.user.email} on={!!mfa.has_factor} requiredBy={mfa.required_by ?? []} />;
}
