import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { chQuery } from "@/lib/clickhouse";
import { MIN_REQUESTS, buildCards, type Card, type Line, type Price, type Score } from "@/lib/advisor-math";

// Module 3.12b: the last 30 days of one project's real traffic (source app, successful, not served from a cache), the tenant's prices
// (model_catalog, markup included) and the tenant's scores (model_scores_for: its own blend where it has data, our baseline otherwise).

type CatalogRow = { public_name: string; priority: number; input_price: number | string; output_price: number | string; capabilities: { chat?: boolean; vision?: boolean; tools?: boolean } | null };
type ScoreRow = { model: string; task: string; quality: number | string; samples: number; source: "tenant" | "baseline"; verified: boolean };

export async function loadAdvisor(supabase: SupabaseClient, orgId: string, projectId: string): Promise<{ cards: Card[]; scored: boolean }> {
  const [rows, cat, sc] = await Promise.all([
    chQuery<Record<string, unknown>>(
      `SELECT use_case, model, topK(1)(model_requested)[1] AS requested, count() AS requests, sum(prompt_tokens) AS pt, sum(completion_tokens) AS ct, toFloat64(sum(cost_usd)) AS cost
       FROM gateway.requests WHERE org_id = {org:UUID} AND project_id = {project:UUID} AND created_at >= now() - INTERVAL 30 DAY AND source IN ('', 'app')
         AND status < 400 AND cache NOT IN ('hit', 'semantic') AND model != ''
       GROUP BY use_case, model HAVING requests >= ${MIN_REQUESTS} ORDER BY cost DESC LIMIT 60`, { org: orgId, project: projectId }),
    supabase.rpc("model_catalog", { p_org: orgId }),
    supabase.rpc("model_scores_for", { p_org: orgId }),
  ]);
  if (cat.error || sc.error) throw new Error("catalog or scores unavailable");
  const lines: Line[] = rows.map((r) => ({ useCase: String(r.use_case), model: String(r.model), requested: String(r.requested ?? ""), requests: Number(r.requests), promptTokens: Number(r.pt), completionTokens: Number(r.ct), costUsd: Number(r.cost) }));
  const first = new Map<string, CatalogRow>(); // the first-choice route's price per model
  for (const r of (cat.data ?? []) as CatalogRow[]) {
    if (!r.capabilities?.chat) continue;
    const have = first.get(r.public_name);
    if (!have || r.priority < have.priority) first.set(r.public_name, r);
  }
  const prices: Price[] = [...first.values()].map((r) => ({ model: r.public_name, input: Number(r.input_price), output: Number(r.output_price), vision: r.capabilities?.vision === true, tools: r.capabilities?.tools === true }));
  const scores: Score[] = ((sc.data ?? []) as ScoreRow[]).map((r) => ({ model: r.model, task: r.task, quality: Number(r.quality), samples: Number(r.samples), source: r.source, verified: r.verified }));
  return { cards: buildCards(lines, prices, scores), scored: scores.length > 0 };
}
