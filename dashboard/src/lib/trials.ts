import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { chQuery } from "@/lib/clickhouse";
import { trialVerdict, daysRunning, type Side, type TrialRow, type Verdict } from "@/lib/trial-math";

// Module 3.14b-2: a project's trials with the scores their two monitors have recorded so far (gateway.quality_scores; one score per request and
// monitor, the newest row wins, failed judgements do not count).

export type TrialView = TrialRow & { canary: Side; baseline: Side; days: number; verdict: Verdict };
export type SuggestionStatus = { useCase: string; model: string; optionModel: string; status: "new" | "seen" | "dismissed" | "applied" };

type Row = { id: string; rule_id: string | null; requested: string; current_model: string; candidate: string; split_pct: number; canary_monitor_id: string | null;
  baseline_monitor_id: string | null; status: TrialRow["status"]; started_at: string; ended_at: string | null };

export async function loadTrials(supabase: SupabaseClient, orgId: string, projectId: string, now = new Date()): Promise<TrialView[]> {
  const { data, error } = await supabase.from("canary_trials").select("id, rule_id, requested, current_model, candidate, split_pct, canary_monitor_id, baseline_monitor_id, status, started_at, ended_at")
    .eq("org_id", orgId).eq("project_id", projectId).order("started_at", { ascending: false }).limit(20);
  if (error) throw new Error("trials unavailable");
  const rows = (data ?? []) as Row[];
  const ids = rows.flatMap((r) => [r.canary_monitor_id, r.baseline_monitor_id]).filter((x): x is string => !!x);
  let stats: Record<string, Side> = {};
  if (ids.length) {
    try {
      const out = await chQuery<{ id: string; n: number | string; avg: number | null }>(
        `SELECT toString(monitor_id) AS id, count() AS n, avg(s) AS avg FROM (SELECT monitor_id, request_id, argMax(score, scored_at) AS s FROM gateway.quality_scores
           WHERE org_id = {org:UUID} AND project_id = {project:UUID} AND monitor_id IN ({ids:Array(UUID)}) GROUP BY monitor_id, request_id) WHERE s IS NOT NULL GROUP BY monitor_id`,
        { org: orgId, project: projectId, ids: `[${ids.map((i) => `'${i}'`).join(",")}]` });
      stats = Object.fromEntries(out.map((r) => [r.id, { n: Number(r.n), avg: typeof r.avg === "number" ? r.avg : null }]));
    } catch {
      stats = {}; // the analytics store is down: the trial list still shows, with no scores yet
    }
  }
  return rows.map((r) => {
    const t: TrialRow = { id: r.id, ruleId: r.rule_id, requested: r.requested, currentModel: r.current_model, candidate: r.candidate, splitPct: r.split_pct,
      canaryMonitorId: r.canary_monitor_id, baselineMonitorId: r.baseline_monitor_id, status: r.status, startedAt: r.started_at, endedAt: r.ended_at };
    const canary = (t.canaryMonitorId && stats[t.canaryMonitorId]) || { n: 0, avg: null };
    const baseline = (t.baselineMonitorId && stats[t.baselineMonitorId]) || { n: 0, avg: null };
    const days = daysRunning(t, now);
    return { ...t, canary, baseline, days, verdict: trialVerdict(canary, baseline, days) };
  });
}

export async function loadSuggestionStatus(supabase: SupabaseClient, orgId: string, projectId: string): Promise<SuggestionStatus[]> {
  const { data, error } = await supabase.from("model_suggestions").select("use_case, model, option_model, status").eq("org_id", orgId).eq("project_id", projectId).limit(500);
  if (error) return [];
  return (data ?? []).map((r) => ({ useCase: r.use_case as string, model: r.model as string, optionModel: r.option_model as string, status: r.status as SuggestionStatus["status"] }));
}
