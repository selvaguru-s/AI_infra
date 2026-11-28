import { SavingsView } from "@/components/savings-view";
import { requireCap } from "@/lib/data";
import { loadReadiness } from "@/lib/readiness-store";
import { can } from "@/lib/roles";
import { savingsInsights } from "@/lib/insights";
import { createClient } from "@/lib/supabase/server";

export default async function SavingsPage() {
  const ctx = await requireCap("logs.view");
  const supabase = await createClient();
  const { data } = await supabase.from("projects").select("id, cache_settings").eq("org_id", ctx.org.id);
  // the exact cache is off unless the project says otherwise
  const cacheOff = new Set(((data ?? []) as { id: string; cache_settings: { exact?: { enabled?: boolean } } | null }[]).filter((p) => p.cache_settings?.exact?.enabled !== true).map((p) => p.id));
  let insights = null;
  let error: string | null = null;
  try {
    insights = await savingsInsights(ctx.org.id, cacheOff);
  } catch {
    error = "The analytics store is not reachable right now. Try again in a moment.";
  }
  const readiness = await loadReadiness(supabase, ctx.org.id, ctx.project?.id ?? null, "savings", can(ctx.role, "keys.manage"));
  return <SavingsView insights={insights} error={error} readiness={readiness} />;
}
