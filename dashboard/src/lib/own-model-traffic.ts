import "server-only";
import { chQuery } from "@/lib/clickhouse";
import { WINDOW_DAYS, type Traffic } from "@/lib/savings-own-model";

/**
 * The project's real traffic of the last 30 days per model, for the savings estimate (F9). Org and project come from the verified session.
 * Counts only answered requests (2xx) from the app, not cache hits (they cost nothing) and not playground, eval or monitor traffic.
 * "Now" cost is what the customer was charged (billed_usd), or the provider cost when nothing was billed (e.g. an own provider key).
 */
export async function loadTrafficByModel(orgId: string, projectId: string): Promise<Record<string, Traffic>> {
  try {
    const rows = await chQuery<{ model: string; requests: number; prompt_tokens: number; completion_tokens: number; billed: number; cost: number }>(
      `SELECT model, count() AS requests, sum(prompt_tokens) AS prompt_tokens, sum(completion_tokens) AS completion_tokens,
              toFloat64(sum(billed_usd)) AS billed, toFloat64(sum(cost_usd)) AS cost
         FROM gateway.requests
        WHERE org_id = {org:UUID} AND project_id = {project:UUID} AND created_at >= now() - INTERVAL {days:UInt32} DAY
          AND status >= 200 AND status < 300 AND cache = '' AND source IN ('', 'app')
        GROUP BY model`,
      { org: orgId, project: projectId, days: WINDOW_DAYS },
    );
    const out: Record<string, Traffic> = {};
    for (const r of rows) out[r.model] = { requests: Number(r.requests), promptTokens: Number(r.prompt_tokens), completionTokens: Number(r.completion_tokens), costUsd: Number(r.billed) > 0 ? Number(r.billed) : Number(r.cost) };
    return out;
  } catch {
    return {}; // ClickHouse down: the page still works, the estimate says it has no traffic data
  }
}
