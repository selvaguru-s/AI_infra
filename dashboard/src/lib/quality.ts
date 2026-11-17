import "server-only";
import { chQuery } from "@/lib/clickhouse";
import type { DailyRow, SummaryRow } from "@/lib/quality-math";

// Module 3.10b: quality over time, read from gateway.quality_scores (written by the monitor worker). ClickHouse has no row-level
// security, so the org (and the project when one is chosen) from the verified session is part of every query. A request is counted
// once per monitor however many times its row was written (the newest row wins), and only judgements that produced a score count
// toward averages.

export type By = "model" | "agent";
const KEY: Record<By, string> = { model: "m", agent: "if(a = '', '(no agent)', a)" };

function dedup(orgId: string, projectId: string | null, fromIso: string): { sql: string; params: Record<string, string> } {
  const params: Record<string, string> = { org: orgId, from: fromIso };
  let w = "org_id = {org:UUID} AND created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC')";
  if (projectId) { w += " AND project_id = {project:UUID}"; params.project = projectId; }
  return {
    sql: `(SELECT monitor_id, request_id, any(model) AS m, any(agent) AS a, argMax(score, scored_at) AS s, max(created_at) AS created_at, max(scored_at) AS scored_at,
       max(judge_cost_usd) AS c FROM gateway.quality_scores WHERE ${w} GROUP BY monitor_id, request_id)`, params,
  };
}

const ago = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Average score per day and model (or agent) over the last `days` days. */
export async function qualityDaily(orgId: string, projectId: string | null, by: By, days: number, now = new Date()): Promise<DailyRow[]> {
  const d = dedup(orgId, projectId, ago(now, days));
  const rows = await chQuery<{ day: string; key: string; avg: number; n: number | string }>(
    `SELECT toString(toDate(created_at, 'UTC')) AS day, ${KEY[by]} AS key, avg(s) AS avg, count() AS n FROM ${d.sql} WHERE s IS NOT NULL GROUP BY day, key ORDER BY day, key`, d.params);
  return rows.map((r) => ({ day: r.day, key: r.key, avg: Number(r.avg), n: Number(r.n) }));
}

/** Per model (or agent): the last `days` days against the `days` before them. */
export async function qualitySummary(orgId: string, projectId: string | null, by: By, days: number, now = new Date()): Promise<SummaryRow[]> {
  const d = dedup(orgId, projectId, ago(now, days * 2));
  const rows = await chQuery<{ key: string; n: number | string; avg: number | null; prevN: number | string; prevAvg: number | null; unjudged: number | string; cost: number | null }>(
    `SELECT ${KEY[by]} AS key, countIf(s IS NOT NULL AND created_at >= parseDateTime64BestEffort({mid:String}, 3, 'UTC')) AS n,
            avgIf(s, s IS NOT NULL AND created_at >= parseDateTime64BestEffort({mid:String}, 3, 'UTC')) AS avg,
            countIf(s IS NOT NULL AND created_at < parseDateTime64BestEffort({mid:String}, 3, 'UTC')) AS prevN,
            avgIf(s, s IS NOT NULL AND created_at < parseDateTime64BestEffort({mid:String}, 3, 'UTC')) AS prevAvg,
            countIf(s IS NULL AND created_at >= parseDateTime64BestEffort({mid:String}, 3, 'UTC')) AS unjudged,
            toFloat64(sumIf(c, created_at >= parseDateTime64BestEffort({mid:String}, 3, 'UTC'))) AS cost
     FROM ${d.sql} GROUP BY key ORDER BY n DESC, key`, { ...d.params, mid: ago(now, days) });
  return rows.map((r) => ({ key: r.key, n: Number(r.n), avg: num(r.avg), prevN: Number(r.prevN), prevAvg: num(r.prevAvg), unjudged: Number(r.unjudged), costUsd: Number(r.cost ?? 0) }));
}

export type MonitorStats = { id: string; scored: number; unjudged: number; spentToday: number };

/** Per monitor: how many requests it scored, how many it could not, and what it spent today (UTC). */
export async function monitorStats(orgId: string, projectId: string | null, now = new Date()): Promise<Record<string, MonitorStats>> {
  const d = dedup(orgId, projectId, ago(now, 400));
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const rows = await chQuery<{ id: string; scored: number | string; unjudged: number | string; spent: number | null }>(
    `SELECT toString(monitor_id) AS id, countIf(s IS NOT NULL) AS scored, countIf(s IS NULL) AS unjudged,
            toFloat64(sumIf(c, scored_at >= parseDateTime64BestEffort({day:String}, 3, 'UTC'))) AS spent FROM ${d.sql} GROUP BY monitor_id`, { ...d.params, day });
  return Object.fromEntries(rows.map((r) => [r.id, { id: r.id, scored: Number(r.scored), unjudged: Number(r.unjudged), spentToday: Number(r.spent ?? 0) }]));
}
