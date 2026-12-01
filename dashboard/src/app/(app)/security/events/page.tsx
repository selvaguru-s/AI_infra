import { SecurityEventsView } from "@/components/security-events-view";
import { requireCap } from "@/lib/data";
import { loadSecurityOverview } from "@/lib/security-events";
import { parseEventFilters } from "@/lib/security-events-shape";

// Phase 4 G15: what the security guardrails found, and how that compares with Azure's own filter. Owners and admins (the same people who set the
// guardrails). Read from ClickHouse with the org id of the verified session; the events hold kinds and counts, never request text.
export default async function SecurityEventsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requireCap("org.settings");
  const filters = parseEventFilters(await searchParams);
  let overview = null;
  try {
    overview = await loadSecurityOverview(ctx.org.id, ctx.project?.id ?? null, filters);
  } catch {
    overview = null; // ClickHouse is down or slow: the page says so instead of failing
  }
  return <SecurityEventsView overview={overview} filters={{ ...filters, scope: filters.scope === "project" && !ctx.project ? "org" : filters.scope }} orgName={ctx.org.name} projectName={ctx.project?.name ?? null} />;
}
