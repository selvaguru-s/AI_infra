import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { getContext } from "@/lib/data";
import { can } from "@/lib/roles";

/** What the Get started checklist and the Home button need: counts read with the signed-in user's own rights (RLS), a role that cannot read something skips it. */
export async function loadSetup(ctx: Awaited<ReturnType<typeof getContext>>, supabase: SupabaseClient) {
  const { count } = await supabase.from("org_members").select("*", { count: "exact", head: true }).eq("org_id", ctx.org.id);

  // Setup progress. Each query is allowed by the same RLS the pages use; a role that cannot read something simply skips that step.
  let keys = 0;
  let used = false;
  if (can(ctx.role, "keys.manage")) {
    const { data } = await supabase.from("api_keys").select("last_used_at").eq("org_id", ctx.org.id).is("revoked_at", null);
    keys = data?.length ?? 0;
    used = (data ?? []).some((k) => k.last_used_at);
  }
  let credit = false;
  let balanceMicro = 0;
  if (can(ctx.role, "billing.view")) {
    const [bal, paid] = await Promise.all([
      supabase.from("org_balances").select("balance_micro").eq("org_id", ctx.org.id).maybeSingle(),
      supabase.from("payments").select("id", { count: "exact", head: true }).eq("org_id", ctx.org.id).eq("status", "succeeded"),
    ]);
    balanceMicro = Number(bal.data?.balance_micro ?? 0);
    credit = (paid.count ?? 0) > 0 || balanceMicro > 0;
  }
  return { members: count ?? 0, keys, used, credit, balanceMicro, projects: ctx.projects.length };
}
