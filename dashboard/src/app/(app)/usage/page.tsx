import { UsageView, type FeedbackRow, type KeyName, type TagBudgetRow } from "@/components/usage-view";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";
import { monthToDateSpend, parseUsageFilters, projectMonthEnd, tagSpendThisMonth, usageByKey, usageByModel, usageByProvider, usageByTag, usageDaily, usageDailyByModel, usageSummary, windowFor, cacheByDay, cacheByModel, usageByUseCase } from "@/lib/usage";

export default async function UsagePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requireCap("logs.view");
  const f = parseUsageFilters(await searchParams);
  const now = new Date();
  const pid = ctx.project?.id ?? null;
  const supabase = await createClient();

  let data: {
    summary: Awaited<ReturnType<typeof usageSummary>>; daily: Awaited<ReturnType<typeof usageDaily>>; dailyByModel: Awaited<ReturnType<typeof usageDailyByModel>>;
    byModel: Awaited<ReturnType<typeof usageByModel>>; byProvider: Awaited<ReturnType<typeof usageByProvider>>; byKey: Awaited<ReturnType<typeof usageByKey>>;
    byTag: Awaited<ReturnType<typeof usageByTag>>; mtd: string;
    cacheDaily: Awaited<ReturnType<typeof cacheByDay>>; cacheByModel: Awaited<ReturnType<typeof cacheByModel>>; byUseCase: Awaited<ReturnType<typeof usageByUseCase>>;
  } | null = null;
  let error: string | null = null;
  try {
    const [summary, daily, dailyByModel, byModel, byProvider, byKey, byTag, mtd, cacheDaily, cacheModels, byUseCase] = await Promise.all([
      usageSummary(ctx.org.id, pid, f, now), usageDaily(ctx.org.id, pid, f, now), usageDailyByModel(ctx.org.id, pid, f, now),
      usageByModel(ctx.org.id, pid, f, now), usageByProvider(ctx.org.id, pid, f, now), usageByKey(ctx.org.id, pid, f, now), usageByTag(ctx.org.id, pid, f, now),
      monthToDateSpend(ctx.org.id, pid, f.scope, now), cacheByDay(ctx.org.id, pid, f, now), cacheByModel(ctx.org.id, pid, f, now), usageByUseCase(ctx.org.id, pid, f, now),
    ]);
    data = { summary, daily, dailyByModel, byModel, byProvider, byKey, byTag, mtd, cacheDaily, cacheByModel: cacheModels, byUseCase };
  } catch {
    error = "The analytics store is not reachable right now. Try again in a moment.";
  }

  // key names (only roles that may read api_keys get names; others see the id tail)
  const keyIds = data?.byKey.map((k) => k.name) ?? [];
  let keyNames: KeyName[] = [];
  if (keyIds.length > 0) {
    const { data: ks } = await supabase.from("api_keys").select("id, name, prefix").in("id", keyIds);
    keyNames = (ks ?? []) as KeyName[];
  }

  // customer (tag) budgets with this month's spend
  const { data: tbs } = await supabase.from("tag_budgets").select("id, tag_key, tag_value, monthly_budget_usd").eq("org_id", ctx.org.id).order("tag_key").order("tag_value");
  const budgets = (tbs ?? []) as { id: string; tag_key: string; tag_value: string; monthly_budget_usd: number }[];
  let budgetRows: TagBudgetRow[] = budgets.map((b) => ({ ...b, spent_usd: "0" }));
  try {
    const spent = await tagSpendThisMonth(ctx.org.id, budgets.map((b) => ({ key: b.tag_key, value: b.tag_value })), now);
    budgetRows = budgets.map((b) => ({ ...b, spent_usd: spent[`${b.tag_key}=${b.tag_value}`] ?? "0" }));
  } catch {
    /* the rest of the page still renders */
  }

  // feedback by model (module 3.2b), same period and scope as the rest of the page; RLS limits it to the user's org
  const win = windowFor(f.range, now);
  const { data: fb, error: fbErr } = await supabase.rpc("feedback_summary", {
    p_org: ctx.org.id, p_from: win.from.toISOString(), p_to: win.to.toISOString(), p_project: f.scope === "project" ? pid : null,
  });
  const feedback: FeedbackRow[] | null = fbErr ? null : ((fb ?? []) as FeedbackRow[]);

  const projection = projectMonthEnd(Number(data?.mtd ?? 0), now);
  return (
    <UsageView
      filters={f}
      data={data}
      error={error}
      projectName={ctx.project?.name ?? null}
      keyNames={keyNames}
      budgets={budgetRows}
      canManageBudgets={can(ctx.role, "projects.manage")}
      orgId={ctx.org.id}
      mtd={data?.mtd ?? "0"}
      projection={projection}
      generatedAt={now.toISOString()}
      feedback={feedback}
    />
  );
}
