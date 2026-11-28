import { RoutingView } from "@/components/routing-view";
import { requireCap } from "@/lib/data";
import { loadReadiness } from "@/lib/readiness-store";
import { createClient } from "@/lib/supabase/server";
import { can } from "@/lib/roles";
import { recentCascade, recentRouting } from "@/lib/routing";
import type { CascadeRow } from "@/lib/cascade-math";
import type { RoutingRow } from "@/lib/routing-math";

export default async function RoutingPage({ searchParams }: { searchParams: Promise<{ days?: string }> }) {
  const ctx = await requireCap("logs.view");
  const days = [1, 7, 30].includes(Number((await searchParams).days)) ? Number((await searchParams).days) : 7;
  let rows: RoutingRow[] | null = null, total = 0, error: string | null = null;
  let cascade: { rows: CascadeRow[]; total: number } | null = null;
  if (ctx.project) {
    try {
      [{ rows, total }, cascade] = await Promise.all([recentRouting(ctx.org.id, ctx.project.id, days), recentCascade(ctx.org.id, ctx.project.id, days).catch(() => null)]); // a cascade summary problem never hides the routing table
    } catch {
      error = "The analytics store is not reachable right now. Try again in a moment.";
    }
  }
  const readiness = await loadReadiness(await createClient(), ctx.org.id, ctx.project?.id ?? null, "routing", can(ctx.role, "keys.manage"));
  return <RoutingView project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} days={days} rows={rows} total={total} cascade={cascade} error={error} readiness={readiness} />;
}
