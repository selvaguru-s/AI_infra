import "server-only";
import { chQuery } from "@/lib/clickhouse";
import { LONG_PROMPT_TOKENS, MIN_LONG_PROMPT_REQUESTS, MIN_REPEATS, TINY_OUTPUT_TOKENS, buildInsights, type ErrorRow, type Insight, type LongSystemRow, type MaxTokensRow, type RepeatRow, type RetryRow, type TinyRow } from "@/lib/insights-math";

// Module 3.5a. Org-scoped (org_id comes from the verified session), last 30 days, real traffic only (source app or empty).
// Cache hits are excluded everywhere: they cost nothing and are not "waste".
const BASE = `org_id = {org:UUID} AND created_at >= now() - INTERVAL 30 DAY AND source IN ('', 'app') AND cache NOT IN ('hit', 'semantic')`;

export async function savingsInsights(orgId: string, cacheOffProjects: Set<string>): Promise<Insight[]> {
  const p = { org: orgId };
  const [repeats, longSystem, maxTokens, tiny, retries, billedErrors] = await Promise.all([
    chQuery<RepeatRow>(
      `SELECT toString(project_id) AS project_id, model, prompt_hash, count() AS n, toFloat64(sum(cost_usd)) AS cost FROM gateway.requests
       WHERE ${BASE} AND status < 400 AND prompt_hash != '' GROUP BY project_id, model, prompt_hash HAVING n >= ${MIN_REPEATS} ORDER BY cost DESC LIMIT 5000`, p),
    chQuery<LongSystemRow>(
      `SELECT toString(project_id) AS project_id, model, system_hash, count() AS n, sum(prompt_tokens) AS pt, sum(completion_tokens) AS ct, toFloat64(sum(cost_usd)) AS cost FROM gateway.requests
       WHERE ${BASE} AND status < 400 AND system_hash != '' AND prompt_tokens > ${LONG_PROMPT_TOKENS} AND cached_tokens = 0
       GROUP BY project_id, model, system_hash HAVING n >= ${MIN_LONG_PROMPT_REQUESTS} ORDER BY cost DESC LIMIT 5000`, p),
    chQuery<MaxTokensRow>(
      `SELECT toString(project_id) AS project_id, model, count() AS n, sum(max_tokens_requested) AS req, sum(completion_tokens) AS ct FROM gateway.requests
       WHERE ${BASE} AND status < 400 AND max_tokens_requested >= 1000 AND max_tokens_requested >= 10 * greatest(completion_tokens, 1)
       GROUP BY project_id, model ORDER BY n DESC LIMIT 1000`, p),
    chQuery<TinyRow>(
      `SELECT toString(project_id) AS project_id, model, count() AS n, toFloat64(sum(cost_usd)) AS cost FROM gateway.requests
       WHERE ${BASE} AND status < 400 AND completion_tokens > 0 AND completion_tokens < ${TINY_OUTPUT_TOKENS}
       GROUP BY project_id, model ORDER BY cost DESC LIMIT 1000`, p),
    chQuery<RetryRow>(
      `SELECT count() AS n, sum(attempts - 1) AS extra_attempts, avg(latency_ms) AS avg_latency_ms,
              (SELECT avg(latency_ms) FROM gateway.requests WHERE ${BASE} AND status < 400 AND attempts <= 1) AS base_latency_ms
       FROM gateway.requests WHERE ${BASE} AND attempts > 1`, p),
    chQuery<ErrorRow>(`SELECT count() AS n, toFloat64(sum(cost_usd)) AS cost FROM gateway.requests WHERE ${BASE} AND status >= 400 AND cost_usd > 0`, p),
  ]);
  return buildInsights({ repeats, longSystem, maxTokens, tiny, retries: retries[0] ?? null, billedErrors: billedErrors[0] ?? null, cacheOffProjects });
}
