import "server-only";
import { chQuery, type Params } from "@/lib/clickhouse";

// ---------------------------------------------------------------- ranges

export type UsageRange = "7d" | "30d" | "mtd";
export type UsageFilters = { range: UsageRange; scope: "project" | "org"; tagKey: string };

export function parseUsageFilters(sp: Record<string, string | string[] | undefined>): UsageFilters {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
  const range = (["7d", "30d", "mtd"] as const).find((r) => r === one(sp.range)) ?? "30d";
  const tk = one(sp.tag);
  return { range, scope: one(sp.scope) === "org" ? "org" : "project", tagKey: /^[A-Za-z0-9_.-]{1,40}$/.test(tk) ? tk : "customer" };
}

export const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
const monthEnd = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

export function windowFor(range: UsageRange, now: Date): { from: Date; to: Date } {
  const hour = 3_600_000;
  const to = new Date(Math.ceil(now.getTime() / hour) * hour); // include the current (partial) hour
  if (range === "mtd") return { from: monthStart(now), to };
  const days = range === "7d" ? 7 : 30;
  return { from: new Date(Math.floor(now.getTime() / hour) * hour - (days * 24 - 1) * hour), to };
}

/** Linear projection of month-end spend from month-to-date spend. `low` = too little of the month has elapsed to trust it. */
export function projectMonthEnd(mtdUsd: number, now: Date): { projected: number; low: boolean; elapsedDays: number } {
  const start = monthStart(now).getTime();
  const elapsed = Math.max(now.getTime() - start, 1);
  const total = monthEnd(now).getTime() - start;
  return { projected: (mtdUsd * total) / elapsed, low: elapsed < 3 * 86_400_000, elapsedDays: elapsed / 86_400_000 };
}

// ---------------------------------------------------------------- queries (the org condition is always first)

function where(orgId: string, projectId: string | null, scope: "project" | "org", from: Date, to: Date): { w: string; p: Params } {
  const p: Params = { org: orgId, from: from.toISOString(), to: to.toISOString() };
  let w = "org_id = {org:UUID}";
  if (scope === "project" && projectId) {
    w += " AND project_id = {project:UUID}";
    p.project = projectId;
  }
  w += " AND hour >= parseDateTime64BestEffort({from:String}, 0, 'UTC') AND hour < parseDateTime64BestEffort({to:String}, 0, 'UTC')";
  return { w, p };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export type Summary = {
  requests: number; errors: number; cacheHits: number; failovers: number; semanticHits: number; savedTokens: number;
  promptTokens: number; completionTokens: number; cachedTokens: number;
  costUsd: string; savedCostUsd: string; // full-precision decimal strings
  latencyAvgMs: number | null; latencyP50: number | null; latencyP95: number | null; latencyP99: number | null;
  ttftCount: number; ttftP50: number | null; ttftP95: number | null;
};

export async function usageSummary(orgId: string, projectId: string | null, f: UsageFilters, now = new Date()): Promise<Summary> {
  const { from, to } = windowFor(f.range, now);
  const { w, p } = where(orgId, projectId, f.scope, from, to);
  const [r] = await chQuery<Record<string, unknown>>(
    `SELECT sum(requests) AS requests, sum(errors) AS errors, sum(cache_hits) AS cache_hits, sum(failovers) AS failovers,
            sum(semantic_hits) AS semantic_hits, sum(saved_tokens) AS saved_tokens,
            sum(prompt_tokens) AS prompt_tokens, sum(completion_tokens) AS completion_tokens, sum(cached_tokens) AS cached_tokens,
            toString(sum(cost_usd)) AS cost_usd, toString(sum(saved_cost_usd)) AS saved_cost_usd, sum(latency_ms_sum) AS latency_ms_sum,
            quantilesTDigestMerge(0.5, 0.95, 0.99)(latency_q) AS lat, sum(ttft_n) AS ttft_n, quantilesTDigestMerge(0.5, 0.95)(ttft_q) AS ttft
     FROM gateway.requests_hourly WHERE ${w}`, p);
  const lat = (r.lat as unknown[]) ?? [];
  const ttft = (r.ttft as unknown[]) ?? [];
  const requests = Number(r.requests ?? 0);
  return {
    requests, errors: Number(r.errors ?? 0), cacheHits: Number(r.cache_hits ?? 0), failovers: Number(r.failovers ?? 0),
    semanticHits: Number(r.semantic_hits ?? 0), savedTokens: Number(r.saved_tokens ?? 0),
    promptTokens: Number(r.prompt_tokens ?? 0), completionTokens: Number(r.completion_tokens ?? 0), cachedTokens: Number(r.cached_tokens ?? 0),
    costUsd: String(r.cost_usd ?? "0"), savedCostUsd: String(r.saved_cost_usd ?? "0"),
    latencyAvgMs: requests > 0 ? Number(r.latency_ms_sum ?? 0) / requests : null,
    latencyP50: num(lat[0]), latencyP95: num(lat[1]), latencyP99: num(lat[2]),
    ttftCount: Number(r.ttft_n ?? 0), ttftP50: num(ttft[0]), ttftP95: num(ttft[1]),
  };
}

export type DayRow = { day: string; requests: number; errors: number; promptTokens: number; completionTokens: number; costUsd: number };

export async function usageDaily(orgId: string, projectId: string | null, f: UsageFilters, now = new Date()): Promise<DayRow[]> {
  const { from, to } = windowFor(f.range, now);
  const { w, p } = where(orgId, projectId, f.scope, from, to);
  const rows = await chQuery<Record<string, unknown>>(
    `SELECT toString(toDate(hour, 'UTC')) AS day, sum(requests) AS requests, sum(errors) AS errors, sum(prompt_tokens) AS prompt_tokens,
            sum(completion_tokens) AS completion_tokens, toFloat64(sum(cost_usd)) AS cost_usd
     FROM gateway.requests_hourly WHERE ${w} GROUP BY day ORDER BY day`, p);
  return rows.map((r) => ({ day: String(r.day), requests: Number(r.requests), errors: Number(r.errors), promptTokens: Number(r.prompt_tokens), completionTokens: Number(r.completion_tokens), costUsd: Number(r.cost_usd) }));
}

export type ModelDay = { day: string; model: string; costUsd: number };
export async function usageDailyByModel(orgId: string, projectId: string | null, f: UsageFilters, now = new Date()): Promise<ModelDay[]> {
  const { from, to } = windowFor(f.range, now);
  const { w, p } = where(orgId, projectId, f.scope, from, to);
  const rows = await chQuery<Record<string, unknown>>(
    `SELECT toString(toDate(hour, 'UTC')) AS day, if(model = '', '(none)', model) AS model, toFloat64(sum(cost_usd)) AS cost_usd
     FROM gateway.requests_hourly WHERE ${w} GROUP BY day, model ORDER BY day`, p);
  return rows.map((r) => ({ day: String(r.day), model: String(r.model), costUsd: Number(r.cost_usd) }));
}

export type GroupRow = {
  name: string; requests: number; errors: number; failovers: number; promptTokens: number; completionTokens: number;
  costUsd: string; p50: number | null; p95: number | null; ttftP50: number | null;
};

async function grouped(dim: string, orgId: string, projectId: string | null, f: UsageFilters, now: Date, limit: number): Promise<GroupRow[]> {
  const { from, to } = windowFor(f.range, now);
  const { w, p } = where(orgId, projectId, f.scope, from, to);
  const rows = await chQuery<Record<string, unknown>>(
    `SELECT toString(${dim}) AS name, sum(requests) AS requests, sum(errors) AS errors, sum(failovers) AS failovers,
            sum(prompt_tokens) AS prompt_tokens, sum(completion_tokens) AS completion_tokens, toString(sum(cost_usd)) AS cost_usd,
            quantilesTDigestMerge(0.5, 0.95)(latency_q) AS lat, quantilesTDigestMerge(0.5, 0.95)(ttft_q) AS ttft
     FROM gateway.requests_hourly WHERE ${w} GROUP BY name ORDER BY sum(cost_usd) DESC, sum(requests) DESC LIMIT ${limit}`, p);
  return rows.map((r) => {
    const lat = (r.lat as unknown[]) ?? [];
    const ttft = (r.ttft as unknown[]) ?? [];
    return { name: String(r.name), requests: Number(r.requests), errors: Number(r.errors), failovers: Number(r.failovers), promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens), costUsd: String(r.cost_usd), p50: num(lat[0]), p95: num(lat[1]), ttftP50: num(ttft[0]) };
  });
}

export const usageByModel = (o: string, pr: string | null, f: UsageFilters, now = new Date()) => grouped("model", o, pr, f, now, 100);
export const usageByProvider = (o: string, pr: string | null, f: UsageFilters, now = new Date()) => grouped("provider", o, pr, f, now, 50);
export const usageByKey = (o: string, pr: string | null, f: UsageFilters, now = new Date()) => grouped("key_id", o, pr, f, now, 20);

export type UseCaseRow = { useCase: string; requests: number; errors: number; costUsd: string; avgDifficulty: number | null; p50: number | null; languages: string[] };

/**
 * Requests by what they were for (module 3.11b). Read from the raw log (the hourly roll-ups have no use-case dimension), over the same
 * window and scope as the rest of the page. "" = not labelled (failed, system-key traffic, too large, or classified before 3.11b).
 */
export async function usageByUseCase(orgId: string, projectId: string | null, f: UsageFilters, now = new Date()): Promise<UseCaseRow[]> {
  const { from, to } = windowFor(f.range, now);
  const p: Params = { org: orgId, from: from.toISOString(), to: to.toISOString() };
  let w = "org_id = {org:UUID} AND created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC') AND created_at < parseDateTime64BestEffort({to:String}, 3, 'UTC') AND source IN ('', 'app')";
  if (f.scope === "project" && projectId) { w += " AND project_id = {project:UUID}"; p.project = projectId; }
  const rows = await chQuery<Record<string, unknown>>(
    `SELECT use_case AS name, count() AS requests, countIf(status >= 400) AS errors, toString(sum(cost_usd)) AS cost_usd,
            avgIf(difficulty, difficulty > 0) AS avg_difficulty, quantileExact(0.5)(latency_ms) AS p50,
            topK(3)(language) AS langs
     FROM gateway.requests WHERE ${w} GROUP BY use_case ORDER BY requests DESC, use_case LIMIT 50`, p);
  return rows.map((r) => ({
    useCase: String(r.name), requests: Number(r.requests), errors: Number(r.errors), costUsd: String(r.cost_usd), avgDifficulty: num(r.avg_difficulty), p50: num(r.p50),
    languages: ((r.langs as unknown[]) ?? []).map(String).filter((l) => l !== ""),
  }));
}

export type TagRow = { value: string; requests: number; errors: number; promptTokens: number; completionTokens: number; costUsd: string };

export async function usageByTag(orgId: string, projectId: string | null, f: UsageFilters, now = new Date()): Promise<{ keys: string[]; rows: TagRow[] }> {
  const { from, to } = windowFor(f.range, now);
  const { w, p } = where(orgId, projectId, f.scope, from, to);
  const keys = await chQuery<{ k: string }>(`SELECT tag_key AS k FROM gateway.requests_hourly_by_tag WHERE ${w} GROUP BY k ORDER BY sum(cost_usd) DESC LIMIT 50`, p);
  const rows = await chQuery<Record<string, unknown>>(
    `SELECT tag_value AS value, sum(requests) AS requests, sum(errors) AS errors, sum(prompt_tokens) AS prompt_tokens, sum(completion_tokens) AS completion_tokens,
            toString(sum(cost_usd)) AS cost_usd
     FROM gateway.requests_hourly_by_tag WHERE ${w} AND tag_key = {tagkey:String} GROUP BY value ORDER BY sum(cost_usd) DESC, sum(requests) DESC LIMIT 20`, { ...p, tagkey: f.tagKey });
  return { keys: keys.map((k) => k.k), rows: rows.map((r) => ({ value: String(r.value), requests: Number(r.requests), errors: Number(r.errors), promptTokens: Number(r.prompt_tokens), completionTokens: Number(r.completion_tokens), costUsd: String(r.cost_usd) })) };
}

/** Month-to-date spend of the whole org (UTC month, like the gateway's budget counters). */
export async function monthToDateSpend(orgId: string, projectId: string | null, scope: "project" | "org", now = new Date()): Promise<string> {
  const { w, p } = where(orgId, projectId, scope, monthStart(now), new Date(now.getTime() + 3_600_000));
  const [r] = await chQuery<{ c: string }>(`SELECT toString(sum(cost_usd)) AS c FROM gateway.requests_hourly WHERE ${w}`, p);
  return r?.c ?? "0";
}

const arr = (xs: string[]) => "[" + xs.map((x) => "'" + x.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'").join(",") + "]";

/** This month's spend (org-wide, all projects) for each given tag budget: "key=value" -> USD string. */
export async function tagSpendThisMonth(orgId: string, tags: { key: string; value: string }[], now = new Date()): Promise<Record<string, string>> {
  if (tags.length === 0) return {};
  const p: Params = { org: orgId, from: monthStart(now).toISOString(), keys: arr([...new Set(tags.map((t) => t.key))]), vals: arr([...new Set(tags.map((t) => t.value))]) };
  const rows = await chQuery<{ k: string; v: string; c: string }>(
    `SELECT tag_key AS k, tag_value AS v, toString(sum(cost_usd)) AS c FROM gateway.requests_hourly_by_tag
     WHERE org_id = {org:UUID} AND hour >= parseDateTime64BestEffort({from:String}, 0, 'UTC') AND tag_key IN {keys:Array(String)} AND tag_value IN {vals:Array(String)} GROUP BY k, v`, p);
  const want = new Set(tags.map((t) => `${t.key}=${t.value}`));
  const out: Record<string, string> = {};
  for (const r of rows) if (want.has(`${r.k}=${r.v}`)) out[`${r.k}=${r.v}`] = r.c;
  return out;
}

// ---- caching (module 3.4c): how often each cache layer answered, and what it saved ----
export type CacheRow = { key: string; requests: number; exactHits: number; semanticHits: number; savedTokens: number; savedUsd: string };

async function cacheBy(group: "day" | "model", orgId: string, projectId: string | null, f: UsageFilters, now: Date): Promise<CacheRow[]> {
  const { from, to } = windowFor(f.range, now);
  const { w, p } = where(orgId, projectId, f.scope, from, to);
  const key = group === "day" ? "toString(toDate(hour, 'UTC'))" : "if(model = '', '(none)', model)";
  const rows = await chQuery<Record<string, unknown>>(
    `SELECT ${key} AS k, sum(requests) AS requests, sum(cache_hits) AS exact_hits, sum(semantic_hits) AS semantic_hits,
            sum(saved_tokens) AS saved_tokens, toString(sum(saved_cost_usd)) AS saved_usd
     FROM gateway.requests_hourly WHERE ${w} GROUP BY k
     ORDER BY ${group === "day" ? "k" : "sum(saved_cost_usd) DESC, sum(cache_hits) + sum(semantic_hits) DESC, k"}`, p);
  return rows.map((r) => ({
    key: String(r.k), requests: Number(r.requests ?? 0), exactHits: Number(r.exact_hits ?? 0), semanticHits: Number(r.semantic_hits ?? 0),
    savedTokens: Number(r.saved_tokens ?? 0), savedUsd: String(r.saved_usd ?? "0"),
  }));
}
export const cacheByDay = (orgId: string, projectId: string | null, f: UsageFilters, now = new Date()) => cacheBy("day", orgId, projectId, f, now);
export const cacheByModel = (orgId: string, projectId: string | null, f: UsageFilters, now = new Date()) => cacheBy("model", orgId, projectId, f, now);
