import "server-only";
import { chQuery } from "@/lib/clickhouse";
import {
  shapeCompare, shapeCoverage, shapeDays, shapeKeys, shapeTotals, shapeTypes, shapeUsers,
  type CompareRaw, type CoverageRaw, type DayRowRaw, type EventFilters, type KeyRowRaw, type OutcomeRow, type TypeRow, type UserRowRaw,
} from "@/lib/security-events-shape";

/**
 * Phase 4 G15: what the security guardrails found (ClickHouse gateway.security_events, written by the security worker) next to Azure's own content
 * filter (gateway.requests.filtered). Org-scoped like every ClickHouse read of the dashboard: the org id comes from the verified session and every
 * value is a typed parameter. The events hold kinds and counts, never the text of a request.
 *
 * Counts are of REQUESTS ("3 requests had a secret refused"); one request can have several findings.
 */
const EVENT_WHERE = (scope: EventFilters["scope"]) =>
  `org_id = {org:UUID} ${scope === "project" ? "AND project_id = {project:UUID}" : ""} AND created_at >= now() - INTERVAL {days:UInt32} DAY AND action IN ('flag','mask','block','skipped') AND source != 'llm'`; // a second opinion (G18) is a note on a finding, not another finding
const REQ_WHERE = (scope: EventFilters["scope"]) =>
  `org_id = {org:UUID} ${scope === "project" ? "AND project_id = {project:UUID}" : ""} AND created_at >= now() - INTERVAL {days:UInt32} DAY AND source IN ('', 'app')`;

export type SecurityOverview = ReturnType<typeof assemble>;

function assemble(totals: OutcomeRow[], types: TypeRow[], days: DayRowRaw[], keys: KeyRowRaw[], users: UserRowRaw[], compare: CompareRaw | undefined, coverage: CoverageRaw | undefined, f: EventFilters) {
  return {
    totals: shapeTotals(totals), types: shapeTypes(types), days: shapeDays(days, f.days, new Date().toISOString().slice(0, 10)),
    keys: shapeKeys(keys), users: shapeUsers(users), compare: shapeCompare(compare), coverage: shapeCoverage(coverage),
  };
}

export async function loadSecurityOverview(orgId: string, projectId: string | null, f: EventFilters): Promise<SecurityOverview> {
  const scope = f.scope === "project" && projectId ? "project" : "org";
  const p: Record<string, string | number> = { org: orgId, days: f.days, ...(scope === "project" ? { project: projectId! } : {}) };
  const EV = `FROM gateway.security_events FINAL WHERE ${EVENT_WHERE(scope)}`;
  const joined = (extra: string) => `FROM (SELECT request_id, key_id, action, count, end_user_id FROM gateway.security_events FINAL WHERE ${EVENT_WHERE(scope)}) e
    LEFT JOIN (SELECT request_id, key_prefix, tags, end_user_id FROM gateway.requests WHERE ${REQ_WHERE(scope)}) r ON r.request_id = e.request_id ${extra}`;
  const [totals, types, days, keys, users, compare, coverage] = await Promise.all([
    chQuery<OutcomeRow>(`SELECT action, sum(count) AS findings, uniqExact(request_id) AS requests ${EV} GROUP BY action`, p),
    chQuery<TypeRow>(`SELECT guardrail, action, sum(count) AS findings, uniqExact(request_id) AS requests ${EV} GROUP BY guardrail, action`, p),
    chQuery<DayRowRaw>(`SELECT toString(toDate(created_at, 'UTC')) AS day, action, uniqExact(request_id) AS requests ${EV} GROUP BY day, action ORDER BY day`, p),
    chQuery<KeyRowRaw>(`SELECT e.key_id AS key_id, anyIf(r.key_prefix, r.key_prefix != '') AS key_prefix, sum(e.count) AS findings, uniqExactIf(e.request_id, e.action = 'block') AS blocked
      ${joined("GROUP BY e.key_id ORDER BY findings DESC LIMIT 10")}`, p),
    chQuery<UserRowRaw>(`SELECT multiIf(e.end_user_id != '', e.end_user_id, r.end_user_id != '', r.end_user_id, r.tags['user']) AS user, sum(e.count) AS findings, uniqExactIf(e.request_id, e.action = 'block') AS blocked
      ${joined("GROUP BY user HAVING user != '' ORDER BY findings DESC LIMIT 10")}`, p),
    chQuery<CompareRaw>(`SELECT count() AS total,
        countIf(guardrail_flags LIKE '%:block:%') AS ours_block, countIf(guardrail_flags != '' AND guardrail_flags NOT LIKE '%:block:%') AS ours_watch,
        countIf(filtered = 'input') AS azure_input, countIf(filtered = 'output') AS azure_output, countIf(filtered != '' AND guardrail_flags != '') AS both
      FROM gateway.requests WHERE ${REQ_WHERE(scope)}`, p),
    // M1: of the requests that needed a MODEL check, how many had a check that could not run (a security_events row labelled "unavailable")
    chQuery<CoverageRaw>(`SELECT count() AS needed, uniqExactIf(request_id, request_id IN (SELECT request_id FROM gateway.security_events WHERE ${EVENT_WHERE(scope)} AND label = 'unavailable')) AS unchecked
      FROM gateway.requests WHERE ${REQ_WHERE(scope)} AND sec_model = 1`, p),
  ]);
  return assemble(totals, types, days, keys, users, compare[0], coverage[0], f);
}
