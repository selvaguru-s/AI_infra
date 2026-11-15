import "server-only";
import { chQuery } from "@/lib/clickhouse";

/**
 * Live performance per model and provider, from our own traffic in the last 24 hours (ClickHouse).
 * PUBLIC data: aggregated across ALL organizations and returned as counts and timings only, with no org, key or tag information,
 * like the public status page. Numbers are hidden below MIN_REQUESTS so a single customer's traffic is never identifiable.
 */
export const MIN_REQUESTS = 50;

export type RouteStats = { requests: number; uptimePct: number | null; ttftP50Ms: number | null; latencyP50Ms: number | null; tokensPerSec: number | null };

export async function routeStats(modelIds: string[]): Promise<Map<string, RouteStats>> {
  const out = new Map<string, RouteStats>();
  if (modelIds.length === 0) return out;
  try {
    const rows = await chQuery<{ model: string; provider: string; requests: number; ok: number; ttft: number | null; lat: number | null; tps: number | null }>(
      `SELECT model, provider, count() AS requests, countIf(status < 500) AS ok,
              quantileIf(0.5)(ttft_ms, isNotNull(ttft_ms)) AS ttft, quantile(0.5)(latency_ms) AS lat,
              sumIf(completion_tokens, completion_tokens > 0 AND latency_ms > ifNull(ttft_ms, 0))
                / nullIf(sumIf((latency_ms - ifNull(ttft_ms, 0)) / 1000, completion_tokens > 0 AND latency_ms > ifNull(ttft_ms, 0)), 0) AS tps
         FROM gateway.requests FINAL
        WHERE created_at >= now() - INTERVAL 24 HOUR AND model IN {models:Array(String)} AND provider != ''
        GROUP BY model, provider`,
      { models: `[${modelIds.map((m) => `'${m.replace(/'/g, "")}'`).join(",")}]` },
    );
    for (const r of rows) {
      const enough = Number(r.requests) >= MIN_REQUESTS;
      out.set(`${r.model}|${r.provider}`, {
        requests: Number(r.requests),
        uptimePct: enough ? (Number(r.ok) / Number(r.requests)) * 100 : null,
        ttftP50Ms: enough && r.ttft !== null && Number.isFinite(Number(r.ttft)) ? Number(r.ttft) : null,
        latencyP50Ms: enough && r.lat !== null ? Number(r.lat) : null,
        tokensPerSec: enough && r.tps !== null && Number.isFinite(Number(r.tps)) ? Number(r.tps) : null,
      });
    }
  } catch {
    // the analytics store is optional for this page: without it the stats columns just show a dash
  }
  return out;
}

/** The signed-in organization's own use of one model in the last 30 days (org id from the verified session only). */
export async function orgModelUsage(orgId: string, model: string): Promise<{ requests: number; spendUsd: number; inputTokens: number; outputTokens: number } | null> {
  try {
    const [r] = await chQuery<{ requests: number; spend: number; inp: number; outp: number }>(
      `SELECT sum(requests) AS requests, toFloat64(sum(billed_usd)) + 0 AS spend, sum(prompt_tokens) AS inp, sum(completion_tokens) AS outp
         FROM gateway.requests_hourly WHERE org_id = {org:UUID} AND model = {model:String} AND hour >= now() - INTERVAL 30 DAY`,
      { org: orgId, model },
    );
    return r ? { requests: Number(r.requests), spendUsd: Number(r.spend), inputTokens: Number(r.inp), outputTokens: Number(r.outp) } : null;
  } catch {
    return null;
  }
}
