import "server-only";
import { chQuery } from "@/lib/clickhouse";
import { csvCell } from "@/lib/eval-report";
import type { EventFilters } from "@/lib/security-events-shape";

// M7: the security events as CSV: kinds, counts, scores and ids, never the text of a request (the events do not hold it). Org-scoped like every ClickHouse
// read of the dashboard: the org id comes from the verified session, every value is a typed parameter. At most SECURITY_EXPORT_LIMIT rows, newest first.
export const SECURITY_EXPORT_LIMIT = 50_000;
export const SECURITY_CSV_COLUMNS = ["time_utc", "request_id", "project_id", "key_id", "end_user_id", "api", "model", "guardrail", "label", "source", "action", "stage", "count", "score", "chunk_hash"] as const;
type EventRow = Record<(typeof SECURITY_CSV_COLUMNS)[number], unknown>;

export function securityCsv(rows: EventRow[]): string {
  return [SECURITY_CSV_COLUMNS.join(","), ...rows.map((r) => SECURITY_CSV_COLUMNS.map((c) => csvCell(r[c])).join(","))].join("\r\n") + "\r\n";
}

export async function exportSecurityEvents(orgId: string, projectId: string | null, f: EventFilters): Promise<string> {
  const scope = f.scope === "project" && projectId ? "project" : "org";
  const p: Record<string, string | number> = { org: orgId, days: f.days, ...(scope === "project" ? { project: projectId! } : {}) };
  const rows = await chQuery<EventRow>(
    `SELECT toString(created_at) AS time_utc, request_id, toString(project_id) AS project_id, key_id, end_user_id, api, model, guardrail, label, source, action, stage, count, score, chunk_hash
     FROM gateway.security_events FINAL
     WHERE org_id = {org:UUID} ${scope === "project" ? "AND project_id = {project:UUID}" : ""} AND created_at >= now() - INTERVAL {days:UInt32} DAY
     ORDER BY created_at DESC, request_id DESC LIMIT ${SECURITY_EXPORT_LIMIT}`, p);
  return securityCsv(rows);
}
