import "server-only";
import { chQuery } from "@/lib/clickhouse";
import { parseRouting, type RoutingRow } from "@/lib/routing-math";

// Module 3.13c: the auto router's decisions, read from gateway.requests (the gateway stores each decision as JSON in the `routing` column of
// the request it belongs to). ClickHouse has no row-level security, so the org and project from the verified session are part of every query.

export const ROUTING_PAGE = 100;

/** The newest auto-routed requests of a project within the last `days` days. */
export async function recentRouting(orgId: string, projectId: string, days: number, now = new Date()): Promise<{ rows: RoutingRow[]; total: number }> {
  const params = { org: orgId, project: projectId, from: new Date(now.getTime() - days * 86_400_000).toISOString() };
  const w = "org_id = {org:UUID} AND project_id = {project:UUID} AND created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC') AND selection_mode = 'auto' AND routing != ''";
  const [rows, total] = await Promise.all([
    chQuery<Record<string, unknown>>(
      `SELECT request_id, toString(created_at) AS at, agent, model, status, latency_ms, toString(cost_usd) AS cost_usd, routing FROM gateway.requests WHERE ${w}
       ORDER BY created_at DESC, request_id LIMIT ${ROUTING_PAGE}`, params),
    chQuery<{ n: number | string }>(`SELECT count() AS n FROM gateway.requests WHERE ${w}`, params),
  ]);
  return {
    total: Number(total[0]?.n ?? 0),
    rows: rows.map((r) => ({
      requestId: String(r.request_id), at: String(r.at), agent: String(r.agent ?? ""), servedModel: String(r.model ?? ""), status: Number(r.status), latencyMs: Number(r.latency_ms),
      costUsd: Number(r.cost_usd), decision: parseRouting(String(r.routing ?? "")),
    })),
  };
}
