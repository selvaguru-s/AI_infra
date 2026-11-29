import { OverviewView, type HomePanels, type OverviewUsage } from "@/components/overview-view";
import { getContext } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";
import { usageByModel, usageByProvider, usageDaily, usageSummary, type DayRow, type GroupRow } from "@/lib/usage";
import { parseFilters, queryLogs, type LogRow } from "@/lib/logs";
import { savingsInsights } from "@/lib/insights";
import { listRequests } from "@/lib/own-models-store";
import { STATUS_WORD } from "@/lib/own-models";
import type { OwnModelBrief, Tip } from "@/components/home/product-cards";
import { GATEWAY } from "@/docs/shared";
import { loadSetup } from "@/lib/setup";

export default async function Overview() {
  const ctx = await getContext();
  const supabase = await createClient();
  const { members, keys, used, credit, balanceMicro } = await loadSetup(ctx, supabase);

  // This month's numbers (ClickHouse). Only for roles that may read logs; if the store is down the cards show a dash, never an error page.
  let usage: OverviewUsage | null = null;
  if (can(ctx.role, "logs.view")) {
    try {
      const f = { range: "mtd", scope: "org", tagKey: "customer" } as const;
      const [s, top] = await Promise.all([usageSummary(ctx.org.id, null, f), usageByModel(ctx.org.id, null, f)]);
      usage = { requests: s.requests, costUsd: s.costUsd, savedCostUsd: s.savedCostUsd, promptTokens: s.promptTokens, completionTokens: s.completionTokens, cachedTokens: s.cachedTokens, topModel: top[0]?.name ?? null };
    } catch { usage = null; }
  }
  // The extra panels. Each one is fetched on its own, so one that fails shows "Not available right now" and the rest still draw.
  const settle = async <T,>(f: () => Promise<T>): Promise<T | null> => { try { return await f(); } catch { return null; } };
  let panels: HomePanels | null = null;
  if (can(ctx.role, "logs.view")) {
    const mtd = { range: "mtd", scope: "org", tagKey: "customer" } as const;
    const week = { range: "7d", scope: "org", tagKey: "customer" } as const;
    const [days, models, providers, recent, tips, own] = await Promise.all([
      settle<DayRow[]>(() => usageDaily(ctx.org.id, null, week)),
      settle<GroupRow[]>(() => usageByModel(ctx.org.id, null, mtd)),
      settle<GroupRow[]>(() => usageByProvider(ctx.org.id, null, mtd)),
      settle<LogRow[]>(async () => (await queryLogs(ctx.org.id, null, { ...parseFilters({}), range: "7d", scope: "org" }, null, 5)).rows),
      settle(() => savingsInsights(ctx.org.id, new Set<string>())),
      ctx.project ? settle(() => listRequests(supabase, ctx.project!.id)) : Promise.resolve(null),
    ]);
    const top = tips?.find((t) => t.usdPerMonth !== null) ?? tips?.[0] ?? null;
    panels = {
      days, models: models?.slice(0, 5) ?? null, providers: providers?.slice(0, 5) ?? null, recent,
      tip: top ? ({ title: top.title, what: top.what, usdPerMonth: top.usdPerMonth } satisfies Tip) : null,
      ownModels: (own ?? []).slice(0, 3).map((r): OwnModelBrief => ({ id: r.id, name: r.name, version: r.version, statusWord: STATUS_WORD[r.status] ?? r.status })),
      firingAlerts: ctx.firingAlerts,
    };
  }
  return <OverviewView orgName={ctx.org.name} email={ctx.user.email} role={ctx.role} projects={ctx.projects.length} members={members} keys={keys} used={used} credit={credit} balanceMicro={balanceMicro} usage={usage} panels={panels} canLogs={can(ctx.role, "logs.view")} gatewayUrl={GATEWAY} />;
}
