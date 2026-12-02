// M7: the audit log as CSV. Pure: the route reads the rows as the signed-in user (RLS), this turns them into text. Every cell goes through csvCell, which
// defuses spreadsheet formulas (a value starting with = + - @ would otherwise run in Excel).
import { actorLabel, describeAction, describeDetails, type AuditRow } from "@/lib/audit";
import { csvCell } from "@/lib/eval-report";

export const AUDIT_EXPORT_LIMIT = 50_000;
export const AUDIT_CSV_COLUMNS = ["time_utc", "who", "what", "details", "action", "area", "target_id"] as const;

export function auditCsv(rows: AuditRow[], emails: Map<string, string>): string {
  const lines = rows.map((r) => [r.ts, actorLabel(r.actor, r.action, emails), describeAction(r), describeDetails(r), r.action, r.target_type, r.target_id ?? ""].map(csvCell).join(","));
  return [AUDIT_CSV_COLUMNS.join(","), ...lines].join("\r\n") + "\r\n";
}
