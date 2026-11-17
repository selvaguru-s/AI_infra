import { RoutingView } from "@/components/routing-view";
import { requireCap } from "@/lib/data";
import { recentRouting } from "@/lib/routing";
import type { RoutingRow } from "@/lib/routing-math";

export default async function RoutingPage({ searchParams }: { searchParams: Promise<{ days?: string }> }) {
  const ctx = await requireCap("logs.view");
  const days = [1, 7, 30].includes(Number((await searchParams).days)) ? Number((await searchParams).days) : 7;
  let rows: RoutingRow[] | null = null, total = 0, error: string | null = null;
  if (ctx.project) {
    try {
      ({ rows, total } = await recentRouting(ctx.org.id, ctx.project.id, days));
    } catch {
      error = "The analytics store is not reachable right now. Try again in a moment.";
    }
  }
  return <RoutingView project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} days={days} rows={rows} total={total} error={error} />;
}
