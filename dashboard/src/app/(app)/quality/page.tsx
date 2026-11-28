import { QualityView, type MonitorView } from "@/components/quality-view";
import { loadPickerModels } from "@/lib/catalog";
import { requireCap } from "@/lib/data";
import { loadReadiness } from "@/lib/readiness-store";
import { monitorStats, qualityDaily, qualitySummary, type By } from "@/lib/quality";
import { lastDays, pivotDaily, topKeys } from "@/lib/quality-math";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function QualityPage({ searchParams }: { searchParams: Promise<{ range?: string; by?: string }> }) {
  const ctx = await requireCap("logs.view");
  const sp = await searchParams;
  const range = [7, 14, 30].includes(Number(sp.range)) ? Number(sp.range) : 14;
  const by: By = sp.by === "agent" ? "agent" : "model";
  const supabase = await createClient();
  const pid = ctx.project?.id ?? null;
  const [mons, org] = await Promise.all([
    pid ? supabase.from("quality_monitors").select("id, name, enabled, sample_rate, model, agent, tag, rubric_kind, rubric_text, judge_model, daily_budget_usd, status, status_note, last_run_at, created_at").eq("project_id", pid).order("created_at") : Promise.resolve({ data: [] }),
    supabase.from("orgs").select("store_bodies").eq("id", ctx.org.id).single(),
  ]);
  const readiness = await loadReadiness(supabase, ctx.org.id, pid, "quality", can(ctx.role, "keys.manage"));
  const monitorList = (mons.data ?? []) as MonitorView[];
  const chatModels = (await loadPickerModels(ctx.org.id, { keep: monitorList.flatMap((m) => [m.model, m.judge_model]) })).map((m) => m.id); // callable models, plus what saved monitors already use
  let daily = null, summary = null, stats = {} as Awaited<ReturnType<typeof monitorStats>>, error: string | null = null;
  try {
    const now = new Date();
    const [d, s, st] = await Promise.all([qualityDaily(ctx.org.id, pid, by, range, now), qualitySummary(ctx.org.id, pid, by, range, now), monitorStats(ctx.org.id, pid, now)]);
    const keys = topKeys(d);
    daily = { keys, points: pivotDaily(d, keys, lastDays(range, now)) };
    summary = s;
    stats = st;
  } catch {
    error = "The analytics store is not reachable right now. Try again in a moment.";
  }
  return (
    <QualityView
      monitors={(mons.data ?? []) as MonitorView[]} stats={stats} daily={daily} summary={summary} error={error} range={range} by={by}
      storeBodies={!!org.data?.store_bodies} models={chatModels} project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} canManage={can(ctx.role, "keys.manage")} readiness={readiness}
    />
  );
}
