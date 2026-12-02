import "server-only";
import { chQuery } from "@/lib/clickhouse";
import type { FindingKey } from "@/lib/security-review";

/**
 * Phase 4 G16: the findings to review. Read from ClickHouse with the org id of the verified session and typed parameters (like every dashboard read).
 * One row per finding: a request, a guardrail, the kind found and the side (in/out). The text of a request is never read here.
 */
export type FindingRow = { request_id: string; guardrail: string; finding: string; stage: string; source: string; action: string; score: number; at: string; count: number; chunk_hash: string };

/** One silenced finding (M6), as stored in Postgres: what it was and how long it lasts, never the text. */
export type SilencedRow = { id: string; project_id: string | null; guardrail: string; label: string; note: string; created_at: string; expires_at: string | null };

export async function loadFindings(orgId: string, days: number, guardrail: string | null, limit = 200): Promise<FindingRow[]> {
  const p: Record<string, string | number> = { org: orgId, days, lim: limit };
  if (guardrail) p.g = guardrail;
  return chQuery<FindingRow>(
    `SELECT request_id, guardrail, label AS finding, stage, any(source) AS source, any(action) AS action, max(score) AS score, toString(max(created_at)) AS at, sum(count) AS count, anyIf(chunk_hash, chunk_hash != '') AS chunk_hash
     FROM gateway.security_events FINAL
     WHERE org_id = {org:UUID} AND created_at >= now() - INTERVAL {days:UInt32} DAY AND action IN ('flag', 'mask', 'block') ${guardrail ? "AND guardrail = {g:String}" : ""}
     GROUP BY request_id, guardrail, label, stage ORDER BY max(created_at) DESC LIMIT {lim:UInt32}`, p);
}

/** One finding, read again on the server before it is labelled, so the score, source and project are the gateway's and not the browser's. */
export async function readFinding(orgId: string, k: FindingKey): Promise<{ project_id: string; source: string; action: string; score: number; chunk_hash: string } | null> {
  const rows = await chQuery<{ project_id: string; source: string; action: string; score: number; chunk_hash: string }>(
    `SELECT toString(any(project_id)) AS project_id, any(source) AS source, any(action) AS action, max(score) AS score, anyIf(chunk_hash, chunk_hash != '') AS chunk_hash FROM gateway.security_events FINAL
     WHERE org_id = {org:UUID} AND request_id = {req:String} AND guardrail = {g:String} AND label = {f:String} AND stage = {s:String} AND action IN ('flag', 'mask', 'block')
     GROUP BY request_id HAVING count() > 0 LIMIT 1`, { org: orgId, req: k.requestId, g: k.guardrail, f: k.finding, s: k.stage });
  return rows[0] ?? null;
}

/** The project of a request of this organization (last 30 days), for reporting a miss; null when there is no such request. */
export async function readRequestProject(orgId: string, requestId: string): Promise<string | null> {
  const rows = await chQuery<{ project_id: string }>(
    `SELECT toString(project_id) AS project_id FROM gateway.requests WHERE org_id = {org:UUID} AND request_id = {req:String} AND created_at >= now() - INTERVAL 30 DAY LIMIT 1`, { org: orgId, req: requestId });
  return rows[0]?.project_id ?? null;
}
